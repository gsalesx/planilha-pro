import crypto from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { Router } from 'express'
import multer from 'multer'

import { requireAuth } from '../auth.js'
import { db, nowMs } from '../db.js'
import { env } from '../env.js'
import {
  addManualPiece,
  deletePiece,
  ensurePieces,
  pieceExists,
  updatePiece,
  type PiecePatch,
} from '../pieces.js'
import { fetchMlAttachment } from '../mercadolivre-api.js'
import { normalizeGenero, normalizeTamanho, type PecaTipo } from '../sku-rules.js'

const router = Router()
const imagesDir = path.join(env.dataDir, 'images')
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } })

/** Mesma regra do content.js da extensão: tira @resize/@crop/@quality pra pegar a foto original. */
function shopeeCdnOriginalUrl(url: string): string {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return url
  }
  if (!host.includes('shopee')) return url
  const at = url.indexOf('@')
  if (at === -1) return url
  const tail = url.slice(at)
  if (!/@resize|@crop|@quality|@format|!/i.test(tail)) return url
  return url.slice(0, at)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Download do CDN Shopee com retry — 429/503 e falha de rede são comuns quando
 * o "Confirmar pedido" baixa várias originais em sequência. Respeita Retry-After
 * quando a Shopee manda; senão backoff 0.8s → 2s → 5s.
 *
 * ⚠️ `fetch()` sem `signal` não tinha NENHUM teto de tempo — se a Shopee travasse a
 * conexão (sem responder, sem fechar), o Node ficava esperando indefinidamente ANTES
 * de sequer tentar de novo. Isso acontece dentro de `garantirFoto`, chamada de forma
 * síncrona logo ao ABRIR o editor (GET .../ajuste) — travava o picker inteiro pra
 * qualquer foto ainda pendente. `AbortSignal.timeout` limita cada tentativa a 10s;
 * pior caso agora é ~4×10s + backoff, nunca mais um hang sem fim (2026-07-29).
 */
const CDN_TIMEOUT_MS = 5_000

function mlAttachmentIdFromPendingUrl(url: string): string | null {
  const pathOnly = /^https?:\/\//i.test(url)
    ? (() => {
        try {
          return new URL(url).pathname
        } catch {
          return url
        }
      })()
    : url
  const m = pathOnly.match(/\/api\/mercadolivre\/attachments\/([^/?#]+)/i)
  return m ? decodeURIComponent(m[1]) : null
}

export async function fetchShopeeCdn(url: string): Promise<Response> {
  const mlId = mlAttachmentIdFromPendingUrl(url)
  if (mlId) {
    const file = await fetchMlAttachment(mlId)
    return new Response(new Uint8Array(file.body), {
      headers: { 'content-type': file.contentType },
    })
  }
  const delaysMs = [0, 800, 2000, 5000]
  let lastError: Error | null = null
  for (let i = 0; i < delaysMs.length; i++) {
    if (delaysMs[i] > 0) await sleep(delaysMs[i])
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
      })
      if (response.status === 429 || response.status === 503) {
        lastError = new Error(`HTTP ${response.status}`)
        const retryAfter = Number(response.headers.get('retry-after'))
        if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 30) {
          await sleep(retryAfter * 1000)
        }
        continue
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      // 4xx (exceto 429 já tratado) não vale insistir
      if (lastError.message.startsWith('HTTP 4') && !lastError.message.includes('429')) {
        throw lastError
      }
    }
  }
  throw lastError ?? new Error('falha ao baixar do CDN')
}

function parsePiecePatch(body: unknown): PiecePatch {
  const b = (body ?? {}) as Record<string, unknown>
  const patch: PiecePatch = {}
  if (typeof b.tipo === 'string' && ['CAMISOLA', 'SHORT', 'CONJ'].includes(b.tipo)) {
    patch.tipo = b.tipo as PecaTipo
  }
  if (b.genero === null) patch.genero = null
  else if (typeof b.genero === 'string') {
    const g = normalizeGenero(b.genero)
    if (g) patch.genero = g
  }
  if (typeof b.tamanho === 'string') {
    const t = normalizeTamanho(b.tamanho)
    if (t) patch.tamanho = t
  }
  if (typeof b.emoji1 === 'string') patch.emoji1 = b.emoji1.trim()
  if (typeof b.emoji2 === 'string') patch.emoji2 = b.emoji2.trim()
  if (typeof b.cor === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.cor.trim())) patch.cor = b.cor.trim().toLowerCase()
  return patch
}

/**
 * Linhas que compõem o pedido da key dada, na ordem da planilha: a linha do pedido
 * primeiro, depois as filhas. Abrir o painel numa filha sobe pro pai — o operador enxerga
 * o pedido inteiro, não o pedaço em que clicou.
 */
function linhasDoPedido(wb: string, orderKey: string): string[] {
  const linha = db
    .prepare('SELECT order_key, parent_key FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(wb, orderKey) as { order_key: string; parent_key: string | null } | undefined
  if (!linha) return [orderKey]
  const chavePai = linha.parent_key ?? linha.order_key
  const filhas = db
    .prepare('SELECT order_key FROM orders WHERE workbook_id = ? AND parent_key = ? ORDER BY position')
    .all(wb, chavePai) as Array<{ order_key: string }>
  return [chavePai, ...filhas.map((f) => f.order_key)]
}

/**
 * GET /api/workbooks/:wb/pieces/:orderKey — auto-deriva (1ª vez) ou retorna peças salvas.
 *
 * Devolve as peças do PEDIDO INTEIRO (linha do pedido + filhas), numeradas "Peça 1, 2, 3…".
 * Um pedido de 5 unidades iguais aparece como 5 peças ajustáveis separadamente, e a prévia
 * de cada uma é gravada na SUA linha — por isso cada peça carrega o `orderKey` de origem.
 */
router.get('/workbooks/:wb/pieces/:orderKey', requireAuth, (req, res) => {
  const { wb, orderKey } = req.params
  const chaves = linhasDoPedido(wb, orderKey)

  const primeiro = ensurePieces(wb, chaves[0])
  const pieces = primeiro.pieces.map((p) => ({ ...p, orderKey: chaves[0] }))
  for (const chave of chaves.slice(1)) {
    for (const p of ensurePieces(wb, chave).pieces) {
      pieces.push({ ...p, orderKey: chave })
    }
  }
  const numeradas = pieces.map((p, i) => ({ ...p, rotulo: `Peça ${i + 1} de ${pieces.length}` }))

  res.json({ ...primeiro, ok: true, pieces: numeradas, chavesDoPedido: chaves })
})

/** POST /api/workbooks/:wb/pieces/:orderKey — adiciona 1 peça manual (tipo SHORT M por padrão). */
router.post('/workbooks/:wb/pieces/:orderKey', requireAuth, (req, res) => {
  const { wb, orderKey } = req.params
  const orderRow = db
    .prepare('SELECT 1 FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(wb, orderKey)
  if (!orderRow) {
    res.status(404).json({ error: 'Pedido não encontrado' })
    return
  }
  const piece = addManualPiece(wb, orderKey)
  res.json({ ok: true, piece })
})

/** PATCH /api/pieces/:id — override manual de tipo/genero/tamanho/emoji1/emoji2/cor. */
router.patch('/pieces/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: 'id inválido' })
    return
  }
  const patch = parsePiecePatch(req.body)
  const updated = updatePiece(id, patch)
  if (!updated) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }
  res.json({ ok: true, piece: updated })
})

/**
 * PATCH /api/pieces/:id/mover — muda a peça de linha (order_key), preservando a foto e o
 * ajuste (piece_images referencia piece_id, não order_key — não precisa tocar nela).
 *
 * Existe pra corrigir o caso em que a linha já tinha peças adicionadas na mão ANTES de
 * `/audit/explodir-quantidade` rodar: a explosão cria linhas novas vazias, mas não sabe
 * mover peça já ajustada — sem isso, a peça com foto real fica presa na linha-pai e a
 * linha nova nasce com uma peça vazia duplicada (caso adrielegiyuri, 2026-07-29).
 */
router.patch('/pieces/:id/mover', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: 'id inválido' })
    return
  }
  const destino = typeof (req.body as { orderKey?: unknown }).orderKey === 'string'
    ? (req.body as { orderKey: string }).orderKey
    : ''
  if (!destino) {
    res.status(400).json({ error: 'orderKey (destino) obrigatório' })
    return
  }
  const peca = db.prepare('SELECT workbook_id, order_key FROM order_pieces WHERE id = ?').get(id) as
    | { workbook_id: string; order_key: string }
    | undefined
  if (!peca) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }
  const linhaDestino = db
    .prepare('SELECT 1 FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(peca.workbook_id, destino)
  if (!linhaDestino) {
    res.status(404).json({ error: `Linha destino "${destino}" não existe` })
    return
  }
  const proximoSeq = (
    db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM order_pieces WHERE workbook_id = ? AND order_key = ?')
      .get(peca.workbook_id, destino) as { m: number }
  ).m + 1
  db.prepare('UPDATE order_pieces SET order_key = ?, seq = ?, updated_at = ? WHERE id = ?')
    .run(destino, proximoSeq, nowMs(), id)
  res.json({ ok: true, de: peca.order_key, para: destino, seq: proximoSeq })
})

/** DELETE /api/pieces/:id */
router.delete('/pieces/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  const removed = deletePiece(id)
  if (!removed) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }
  res.json({ ok: true })
})

type ImagemPeca = {
  slot: number
  mime: string
  storage_path: string
  crop: string
  sem_fundo_path: string
  composta_path: string
  ajuste_json: string
  u_width: number | null
  origem_url: string
}

function apagarArquivos(caminhos: Array<string | null | undefined>): void {
  for (const antigo of caminhos) {
    if (!antigo) continue
    try {
      unlinkSync(antigo)
    } catch {
      // ignore
    }
  }
}

/**
 * Copia UMA foto (slot de origem → slot de destino, podem ser diferentes) de uma peça pra
 * outra, levando junto o que já foi feito nela: formato (crop), ajuste de enquadramento
 * (ajuste_json/u_width), sem-fundo (PicWish, pago) e a composta pronta pro carimbo.
 * Cada arquivo em disco ganha a SUA cópia: um DELETE futuro numa das peças não pode
 * apagar o arquivo que a outra ainda usa. Retorna false se a origem não tem foto no slot.
 *
 * Confirmada (já baixada/ajustada) tem PRIORIDADE sobre pendente: uma foto pode ter sido
 * ajustada no picker e ainda sobrar linha ÓRFÃ em piece_pending_photos de antes disso
 * (bug: palomapancieri2910 — copiar trazia a foto crua sem o ajuste).
 */
function copiarFotoDaPeca(
  sourceId: number,
  slotOrigem: number,
  targetId: number,
  slotDestino: number,
  now: number,
): boolean {
  const img = db
    .prepare(
      'SELECT slot, mime, storage_path, crop, sem_fundo_path, composta_path, ajuste_json, u_width, origem_url FROM piece_images WHERE piece_id = ? AND slot = ?',
    )
    .get(sourceId, slotOrigem) as ImagemPeca | undefined
  const confirmada = img && existsSync(img.storage_path) ? img : null
  const pendente = confirmada
    ? undefined
    : (db
        .prepare('SELECT url, crop FROM piece_pending_photos WHERE piece_id = ? AND slot = ?')
        .get(sourceId, slotOrigem) as { url: string; crop: string } | undefined)
  if (!confirmada && !pendente) return false

  const existente = db
    .prepare('SELECT storage_path, sem_fundo_path, composta_path FROM piece_images WHERE piece_id = ? AND slot = ?')
    .get(targetId, slotDestino) as { storage_path: string; sem_fundo_path: string; composta_path: string } | undefined
  // A pendência do destino prevaleceria sobre a foto copiada na miniatura e no confirm.
  db.prepare('DELETE FROM piece_pending_photos WHERE piece_id = ? AND slot = ?').run(targetId, slotDestino)

  if (pendente) {
    // Origem ainda sem download: copia só a referência da URL (o confirm baixa depois).
    // Tira a foto confirmada antiga do destino — senão o "Ajustar" abria a foto velha.
    if (existente) {
      apagarArquivos([existente.storage_path, existente.sem_fundo_path, existente.composta_path])
      db.prepare('DELETE FROM piece_images WHERE piece_id = ? AND slot = ?').run(targetId, slotDestino)
    }
    db.prepare(
      `INSERT INTO piece_pending_photos (piece_id, slot, url, crop, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(targetId, slotDestino, pendente.url, pendente.crop, now)
    return true
  }

  const origem = confirmada!
  const copiarArquivo = (caminho: string, sufixo: string): string => {
    if (!caminho || !existsSync(caminho)) return ''
    const ext = path.extname(caminho) || '.png'
    const destino = path.join(imagesDir, `${sufixo}_${targetId}_${crypto.randomBytes(4).toString('hex')}${ext}`)
    copyFileSync(caminho, destino)
    return destino
  }
  const newPath = copiarArquivo(origem.storage_path, `piece_${slotDestino}`)
  const newSemFundo = copiarArquivo(origem.sem_fundo_path, `semfundo_${slotDestino}`)
  const newComposta = copiarArquivo(origem.composta_path, `composta_${slotDestino}`)
  if (existente) apagarArquivos([existente.storage_path, existente.sem_fundo_path, existente.composta_path])
  db.prepare(
    `INSERT INTO piece_images
       (piece_id, slot, file_name, mime, storage_path, crop, sem_fundo_path, composta_path, ajuste_json, u_width, origem_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(piece_id, slot) DO UPDATE SET
       file_name = excluded.file_name, mime = excluded.mime, storage_path = excluded.storage_path,
       crop = excluded.crop, sem_fundo_path = excluded.sem_fundo_path, composta_path = excluded.composta_path,
       ajuste_json = excluded.ajuste_json, u_width = excluded.u_width, origem_url = excluded.origem_url,
       updated_at = excluded.updated_at`,
  ).run(
    targetId, slotDestino, path.basename(origem.storage_path), origem.mime, newPath, origem.crop,
    newSemFundo, newComposta, origem.ajuste_json, origem.u_width, origem.origem_url, now,
  )
  return true
}

/**
 * POST /api/pieces/:id/copy-from/:sourceId — copia de outra peça pra esta.
 * - Sem body: peça INTEIRA — fotos (slots 1/2, com ajustes) + emoji1/emoji2 + cor. Usado
 *   quando o pedido tem N peças com as MESMAS fotos/emojis ("copiar da 1ª" / "copiar de…").
 * - Body { slotOrigem, slotDestino }: só UMA foto com o ajuste dela, sem mexer em
 *   emojis/cor (ex.: a foto 1 da camisola vira a foto 2 do short).
 * Nunca mexe em tipo/gênero/tamanho (cada peça mantém o seu).
 */
router.post('/pieces/:id/copy-from/:sourceId', requireAuth, (req, res) => {
  const targetId = Number(req.params.id)
  const sourceId = Number(req.params.sourceId)
  if (!Number.isFinite(targetId) || !Number.isFinite(sourceId)) {
    res.status(400).json({ error: 'ids inválidos' })
    return
  }
  const source = db
    .prepare('SELECT emoji1, emoji2, cor FROM order_pieces WHERE id = ?')
    .get(sourceId) as { emoji1: string; emoji2: string; cor: string } | undefined
  if (!source || !pieceExists(targetId)) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }

  const slotOrigem = Number(req.body?.slotOrigem)
  const slotDestino = Number(req.body?.slotDestino)
  const soUmaFoto = req.body?.slotOrigem != null || req.body?.slotDestino != null
  if (soUmaFoto) {
    if (![1, 2].includes(slotOrigem) || ![1, 2].includes(slotDestino)) {
      res.status(400).json({ error: 'slot inválido' })
      return
    }
    if (sourceId === targetId && slotOrigem === slotDestino) {
      res.status(400).json({ error: 'Origem e destino são a mesma foto' })
      return
    }
    let copiou = false
    db.transaction(() => {
      copiou = copiarFotoDaPeca(sourceId, slotOrigem, targetId, slotDestino, nowMs())
    })()
    if (!copiou) {
      res.status(404).json({ error: 'Essa peça não tem foto nesse lugar' })
      return
    }
    res.json({ ok: true })
    return
  }

  if (sourceId === targetId) {
    res.status(400).json({ error: 'ids inválidos' })
    return
  }
  const now = nowMs()
  db.transaction(() => {
    db.prepare(
      `UPDATE order_pieces SET emoji1 = ?, emoji2 = ?, cor = ?, source = 'manual', updated_at = ? WHERE id = ?`,
    ).run(source.emoji1, source.emoji2, source.cor, now, targetId)
    for (const slot of [1, 2]) copiarFotoDaPeca(sourceId, slot, targetId, slot, now)
  })()

  res.json({ ok: true })
})

/** POST /api/pieces/:id/photo/:slot — { url } de uma foto do chat Shopee. NÃO baixa nada
 * ainda — só guarda a referência (piece_pending_photos) e o preview usa o hotlink direto
 * do CDN da Shopee. O download de verdade só acontece em POST .../confirm (ou sob demanda
 * no picker). Substitui qualquer foto já confirmada do mesmo slot (upload manual /
 * download anterior) — senão o "Ajustar" continuava abrindo a foto velha. */
router.post('/pieces/:id/photo/:slot', requireAuth, (req, res) => {
  const pieceId = Number(req.params.id)
  const slot = Number(req.params.slot)
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : ''
  if (!Number.isFinite(pieceId) || pieceId <= 0 || (slot !== 1 && slot !== 2) || !url) {
    res.status(400).json({ error: 'id, slot (1|2) e url obrigatórios' })
    return
  }
  if (!pieceExists(pieceId)) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }
  const fullUrl = shopeeCdnOriginalUrl(url)
  const now = nowMs()
  const txn = db.transaction(() => {
    const existing = db
      .prepare(
        'SELECT storage_path, sem_fundo_path, composta_path FROM piece_images WHERE piece_id = ? AND slot = ?',
      )
      .get(pieceId, slot) as {
      storage_path: string
      sem_fundo_path: string | null
      composta_path: string | null
    } | undefined
    for (const p of [existing?.storage_path, existing?.sem_fundo_path, existing?.composta_path]) {
      if (!p) continue
      try {
        unlinkSync(p)
      } catch {
        // ignore
      }
    }
    if (existing) {
      db.prepare('DELETE FROM piece_images WHERE piece_id = ? AND slot = ?').run(pieceId, slot)
    }
    db.prepare(
      `INSERT INTO piece_pending_photos (piece_id, slot, url, crop, updated_at)
       VALUES (?, ?, ?, 'rosto', ?)
       ON CONFLICT(piece_id, slot) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`,
    ).run(pieceId, slot, fullUrl, now)
  })
  txn()
  res.json({ ok: true, url: fullUrl, pending: true, updatedAt: now })
})

/** POST /api/pieces/:id/photo/:slot/upload — multipart "image", pro caso do cliente
 * mandar um link (Drive etc.) que o operador baixa na mão e sobe aqui, em vez de vir
 * do chat Shopee. Diferente da rota de URL acima: aqui NÃO fica pendente — já grava
 * direto em piece_images (o operador já baixou o arquivo de propósito, não faz sentido
 * adiar). Substitui qualquer pendência/confirmada anterior do mesmo slot. */
router.post('/pieces/:id/photo/:slot/upload', requireAuth, upload.single('image'), (req, res) => {
  const pieceId = Number(req.params.id)
  const slot = Number(req.params.slot)
  if (!Number.isFinite(pieceId) || pieceId <= 0 || (slot !== 1 && slot !== 2)) {
    res.status(400).json({ error: 'id/slot inválidos' })
    return
  }
  if (!req.file) {
    res.status(400).json({ error: 'Envie multipart "image"' })
    return
  }
  if (!req.file.mimetype.startsWith('image/')) {
    res.status(400).json({ error: 'Arquivo precisa ser imagem' })
    return
  }
  if (!pieceExists(pieceId)) {
    res.status(404).json({ error: 'Peça não encontrada' })
    return
  }
  const extension =
    req.file.mimetype === 'image/png' ? '.png' : req.file.mimetype === 'image/webp' ? '.webp' : '.jpg'
  const fileName = `piece_${pieceId}_s${slot}_${crypto.randomBytes(4).toString('hex')}${extension}`
  const storagePath = path.join(imagesDir, fileName)
  writeFileSync(storagePath, req.file.buffer)

  const now = nowMs()
  const txn = db.transaction(() => {
    const existing = db
      .prepare('SELECT storage_path, sem_fundo_path, composta_path FROM piece_images WHERE piece_id = ? AND slot = ?')
      .get(pieceId, slot) as { storage_path: string; sem_fundo_path: string | null; composta_path: string | null } | undefined
    // Foto NOVA — qualquer coisa derivada da foto ANTIGA (fundo removido, composta,
    // ajuste de enquadramento) fica órfã e inválida. Sem isso, "Remover fundo" via
    // cache (`l.sem_fundo_path já existe`) reaproveita o recorte da foto trocada,
    // e a miniatura/editor mostram a composta antiga em vez da nova.
    for (const p of [existing?.storage_path, existing?.sem_fundo_path, existing?.composta_path]) {
      if (!p) continue
      try {
        unlinkSync(p)
      } catch {
        // ignore
      }
    }
    db.prepare(
      `INSERT INTO piece_images (piece_id, slot, file_name, mime, storage_path, crop, updated_at)
       VALUES (?, ?, ?, ?, ?, 'rosto', ?)
       ON CONFLICT(piece_id, slot) DO UPDATE SET
         file_name = excluded.file_name, mime = excluded.mime,
         storage_path = excluded.storage_path, origem_url = '',
         sem_fundo_path = '', composta_path = '', ajuste_json = '', u_width = NULL,
         updated_at = excluded.updated_at`,
    ).run(pieceId, slot, fileName, req.file!.mimetype, storagePath, now)
    db.prepare('DELETE FROM piece_pending_photos WHERE piece_id = ? AND slot = ?').run(pieceId, slot)
  })
  txn()

  res.json({ ok: true, updatedAt: now })
})

/**
 * POST /api/workbooks/:workbookId/pieces/:orderKey/confirm — baixa e salva de verdade
 * TODAS as fotos pendentes das peças do pedido (piece_pending_photos → piece_images).
 * Chamado pelo botão "Confirmar pedido" ANTES de marcar status "Pronto" — até esse
 * clique, as fotos eram só hotlink do CDN da Shopee, nada gravado no nosso disco.
 */
router.post('/workbooks/:workbookId/pieces/:orderKey/confirm', requireAuth, async (req, res) => {
  const { workbookId, orderKey } = req.params
  const pieces = db
    .prepare('SELECT id FROM order_pieces WHERE workbook_id = ? AND order_key = ?')
    .all(workbookId, orderKey) as Array<{ id: number }>
  const errors: string[] = []

  let downloadIndex = 0
  for (const { id: pieceId } of pieces) {
    const pending = db
      .prepare('SELECT slot, url, crop FROM piece_pending_photos WHERE piece_id = ?')
      .all(pieceId) as Array<{ slot: number; url: string; crop: string }>
    for (const p of pending) {
      // Espaça downloads pra não estourar rate-limit do CDN (várias originais de uma vez).
      if (downloadIndex > 0) await sleep(250)
      downloadIndex++
      try {
        const response = await fetchShopeeCdn(p.url)
        const buffer = Buffer.from(await response.arrayBuffer())
        const mime = response.headers.get('content-type') || 'image/jpeg'
        const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg'
        const fileName = `piece_${pieceId}_s${p.slot}_${crypto.randomBytes(4).toString('hex')}${ext}`
        const storagePath = path.join(imagesDir, fileName)
        writeFileSync(storagePath, buffer)

        const now = nowMs()
        const txn = db.transaction(() => {
          const existing = db
            .prepare(
              'SELECT storage_path, sem_fundo_path, composta_path FROM piece_images WHERE piece_id = ? AND slot = ?',
            )
            .get(pieceId, p.slot) as {
            storage_path: string
            sem_fundo_path: string | null
            composta_path: string | null
          } | undefined
          for (const pathOld of [existing?.storage_path, existing?.sem_fundo_path, existing?.composta_path]) {
            if (!pathOld) continue
            try {
              unlinkSync(pathOld)
            } catch {
              // ignore
            }
          }
          db.prepare(
            `INSERT INTO piece_images (piece_id, slot, file_name, mime, storage_path, crop, origem_url, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(piece_id, slot) DO UPDATE SET
               file_name = excluded.file_name, mime = excluded.mime, storage_path = excluded.storage_path,
               crop = excluded.crop, updated_at = excluded.updated_at, origem_url = excluded.origem_url,
               sem_fundo_path = '', composta_path = '', ajuste_json = '', u_width = NULL`,
          ).run(pieceId, p.slot, fileName, mime, storagePath, p.crop, p.url, now)
          db.prepare('DELETE FROM piece_pending_photos WHERE piece_id = ? AND slot = ?').run(pieceId, p.slot)
        })
        txn()
      } catch (error) {
        errors.push(`peça ${pieceId} slot ${p.slot}: ${error instanceof Error ? error.message : 'erro'}`)
      }
    }
  }

  if (errors.length) {
    res.status(502).json({ ok: false, error: errors.join('; ') })
    return
  }
  res.json({ ok: true })
})

/** PATCH /api/pieces/:id/photo/:slot — { crop: 'rosto'|'coracao'|'face'|'sem' }. Troca só o TIPO de
 * composição da foto já escolhida (recorte/cápsula vs coração vs rosto vs sem ajuste), sem reenviar a imagem. */
router.patch('/pieces/:id/photo/:slot', requireAuth, (req, res) => {
  const pieceId = Number(req.params.id)
  const slot = Number(req.params.slot)
  const crop = req.body?.crop
  if (!Number.isFinite(pieceId) || pieceId <= 0 || (slot !== 1 && slot !== 2)) {
    res.status(400).json({ error: 'id/slot inválidos' })
    return
  }
  if (crop !== 'rosto' && crop !== 'coracao' && crop !== 'face' && crop !== 'sem') {
    res.status(400).json({ error: "crop precisa ser 'rosto', 'coracao', 'face' ou 'sem'" })
    return
  }
  const now = nowMs()
  const pendingResult = db
    .prepare('UPDATE piece_pending_photos SET crop = ?, updated_at = ? WHERE piece_id = ? AND slot = ?')
    .run(crop, now, pieceId, slot)
  const confirmedResult = db
    .prepare('UPDATE piece_images SET crop = ?, updated_at = ? WHERE piece_id = ? AND slot = ?')
    .run(crop, now, pieceId, slot)
  if (pendingResult.changes === 0 && confirmedResult.changes === 0) {
    res.status(404).json({ error: 'Foto não encontrada nesse slot' })
    return
  }
  res.json({ ok: true, crop })
})

/** DELETE /api/pieces/:id/photo/:slot — limpa tanto a pendente quanto a confirmada. */
router.delete('/pieces/:id/photo/:slot', requireAuth, (req, res) => {
  const pieceId = Number(req.params.id)
  const slot = Number(req.params.slot)
  const existing = db
    .prepare('SELECT storage_path FROM piece_images WHERE piece_id = ? AND slot = ?')
    .get(pieceId, slot) as { storage_path: string } | undefined
  const hadPending = db
    .prepare('SELECT 1 FROM piece_pending_photos WHERE piece_id = ? AND slot = ?')
    .get(pieceId, slot)
  if (!existing && !hadPending) {
    res.status(404).json({ error: 'Foto não encontrada' })
    return
  }
  if (existing) {
    const full = db
      .prepare('SELECT storage_path, sem_fundo_path, composta_path FROM piece_images WHERE piece_id = ? AND slot = ?')
      .get(pieceId, slot) as {
      storage_path: string
      sem_fundo_path: string | null
      composta_path: string | null
    }
    for (const p of [full.storage_path, full.sem_fundo_path, full.composta_path]) {
      if (!p) continue
      try {
        unlinkSync(p)
      } catch {
        // ignore
      }
    }
    db.prepare('DELETE FROM piece_images WHERE piece_id = ? AND slot = ?').run(pieceId, slot)
  }
  db.prepare('DELETE FROM piece_pending_photos WHERE piece_id = ? AND slot = ?').run(pieceId, slot)
  res.json({ ok: true })
})

/** GET /api/pieces/:id/photo/:slot — serve o binário salvo. */
router.get('/pieces/:id/photo/:slot', requireAuth, (req, res) => {
  const pieceId = Number(req.params.id)
  const slot = Number(req.params.slot)
  const row = db
    .prepare('SELECT storage_path, mime FROM piece_images WHERE piece_id = ? AND slot = ?')
    .get(pieceId, slot) as { storage_path: string; mime: string } | undefined
  if (!row || !existsSync(row.storage_path)) {
    res.status(404).end()
    return
  }
  res.setHeader('content-type', row.mime)
  res.setHeader('cache-control', 'private, max-age=86400')
  createReadStream(row.storage_path).pipe(res)
})

export default router
