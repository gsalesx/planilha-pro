/**
 * Peças por pedido — Fase 2 da migração SKU→peça (ver server/src/sku-rules.ts e memória
 * `planilha-pro-migracao-sku-pecas-2026-07-08` no repo Criador de artes). Usado pelo picker
 * dentro do chat Shopee (src/shopee-chat-panel.ts): auto-deriva peças pelo SKU/Modelo do
 * pedido na 1ª abertura, depois persiste — override manual e emoji/cor ficam salvos entre
 * sessões (não recalcula de novo uma vez que existe linha em order_pieces).
 */

import { db, nowMs } from './db.js'
import { MAX_FOTOS_PADRAO, maxFotosDoWorkbook } from './fotos-limite.js'
import {
  buildMolde,
  parseOrderPieces,
  recordParseIssueIfNeeded,
  type Genero,
  type PecaTipo,
  type Tamanho,
} from './sku-rules.js'
import { SHOPEE_COL_MODEL, SHOPEE_COL_PRODUCT, SHOPEE_COL_QTY } from './shopee-columns.js'

export interface OrderPieceRow {
  id: number
  workbook_id: string
  order_key: string
  seq: number
  tipo: PecaTipo
  genero: Genero | null
  tamanho: Tamanho
  molde: string
  emoji1: string
  emoji2: string
  cor: string
  nota: string
  source: 'auto' | 'manual'
  updated_at: number
}

/** 'sem' = a foto escolhida entra inteira na arte, sem coração/recorte/rosto. */
export type PhotoCrop = 'rosto' | 'coracao' | 'face' | 'sem'

/** Valor por número da foto (1, 2, … até `maxFotos`). Sempre traz pelo menos as
 *  chaves 1 e 2; nos pedidos manuais traz também as fotos 3+ que já existirem. */
export type PorSlot<T> = Record<number, T>

export interface PieceWithPhotos extends OrderPieceRow {
  /** Quantas fotos esta peça aceita: 2 nos marketplaces, 8 nos manuais (ver fotos-limite.ts). */
  maxFotos: number
  photos: PorSlot<boolean>
  /** Tipo de composição por foto — 'rosto' (recorte/cápsula) | 'coracao' | 'face'
   * (face cutout PicWish, sem moldura) | 'sem' (foto inteira, sem ajuste).
   * null = sem foto nesse slot ainda. */
  crops: PorSlot<PhotoCrop | null>
  /** URL do CDN Shopee pra foto escolhida mas AINDA NÃO baixada (hotlink direto —
   * ver piece_pending_photos). null = já confirmada/baixada, ou sem foto. */
  pendingUrls: PorSlot<string | null>
  /** Slot já ajustado no picker web → timestamp da composta (serve de
   *  cache-buster na miniatura). null = ainda não ajustado. */
  compostas: PorSlot<number | null>
  /** updated_at de piece_images por slot — cache-buster da FOTO CRUA na miniatura.
   *  Sem isso, trocar a foto (upload manual) não muda a URL e o navegador continua
   *  mostrando a versão antiga em cache (24h, ver rota GET /photo/:slot). null = sem foto. */
  fotosUpdatedAt: PorSlot<number | null>
}

function attachPhotos(piece: OrderPieceRow): PieceWithPhotos {
  const confirmed = db
    .prepare('SELECT slot, crop, composta_path, updated_at FROM piece_images WHERE piece_id = ?')
    .all(piece.id) as Array<{
      slot: number
      crop: string
      composta_path: string
      updated_at: number
    }>
  const pending = db
    .prepare('SELECT slot, url, crop FROM piece_pending_photos WHERE piece_id = ?')
    .all(piece.id) as Array<{ slot: number; url: string; crop: string }>
  const confirmedBySlot = new Map(confirmed.map((r) => [r.slot, r.crop as PhotoCrop]))
  const pendingBySlot = new Map(pending.map((r) => [r.slot, r]))
  // Slot já ajustado no picker web: a miniatura passa a mostrar o RESULTADO
  // (composta 900×900), não a foto crua — senão parecia que salvar não fez nada.
  const ajustadoBySlot = new Map(
    confirmed.filter((r) => r.composta_path).map((r) => [r.slot, r.updated_at]),
  )
  const updatedAtBySlot = new Map(confirmed.map((r) => [r.slot, r.updated_at]))

  const maxFotos = maxFotosDoWorkbook(piece.workbook_id)
  // Chaves 1 e 2 sempre (a tela conta com elas); 3+ só nos manuais e só até o maior
  // número que já tem foto — a tela decide quantos espaços vazios mostra.
  const maiorComFoto = Math.max(0, ...confirmed.map((r) => r.slot), ...pending.map((r) => r.slot))
  const ultimo = Math.min(maxFotos, Math.max(MAX_FOTOS_PADRAO, maiorComFoto))
  const photos: PorSlot<boolean> = {}
  const crops: PorSlot<PhotoCrop | null> = {}
  const pendingUrls: PorSlot<string | null> = {}
  const compostas: PorSlot<number | null> = {}
  const fotosUpdatedAt: PorSlot<number | null> = {}
  for (let slot = 1; slot <= ultimo; slot++) {
    const pend = pendingBySlot.get(slot)
    photos[slot] = confirmedBySlot.has(slot) || Boolean(pend)
    crops[slot] = (pend?.crop as PhotoCrop | undefined) ?? confirmedBySlot.get(slot) ?? null
    pendingUrls[slot] = pend?.url ?? null
    // Pendência = foto nova ainda não baixada: não mostrar composta antiga como
    // "já ajustada" (bug: upload manual + escolher do chat depois).
    compostas[slot] = pend ? null : (ajustadoBySlot.get(slot) ?? null)
    fotosUpdatedAt[slot] = updatedAtBySlot.get(slot) ?? null
  }
  return { ...piece, maxFotos, photos, crops, pendingUrls, compostas, fotosUpdatedAt }
}

export function listPieces(workbookId: string, orderKey: string): PieceWithPhotos[] {
  const rows = db
    .prepare('SELECT * FROM order_pieces WHERE workbook_id = ? AND order_key = ? ORDER BY seq ASC')
    .all(workbookId, orderKey) as OrderPieceRow[]
  return rows.map(attachPhotos)
}

function nextSeq(workbookId: string, orderKey: string): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM order_pieces WHERE workbook_id = ? AND order_key = ?')
    .get(workbookId, orderKey) as { m: number }
  return row.m + 1
}

/** Peça nova já nasce com CORAÇÃO nos 2 emojis — é o pedido mais comum de longe, evita
 * o operador ter que clicar toda vez pro caso padrão (ver src/shopee-chat-panel.ts,
 * favoritos fixos do picker). */
const DEFAULT_EMOJI_NAME = 'CORAÇÃO'

function insertPiece(
  workbookId: string,
  orderKey: string,
  seq: number,
  tipo: PecaTipo,
  genero: Genero | null,
  tamanho: Tamanho,
  molde: string,
  source: 'auto' | 'manual',
): OrderPieceRow {
  const now = nowMs()
  const info = db
    .prepare(
      `INSERT INTO order_pieces (workbook_id, order_key, seq, tipo, genero, tamanho, molde, emoji1, emoji2, cor, nota, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '#000000', '', ?, ?)`,
    )
    .run(workbookId, orderKey, seq, tipo, genero, tamanho, molde, DEFAULT_EMOJI_NAME, DEFAULT_EMOJI_NAME, source, now)
  return {
    id: Number(info.lastInsertRowid),
    workbook_id: workbookId,
    order_key: orderKey,
    seq,
    tipo,
    genero,
    tamanho,
    molde,
    emoji1: DEFAULT_EMOJI_NAME,
    emoji2: DEFAULT_EMOJI_NAME,
    cor: '#000000',
    nota: '',
    source,
    updated_at: now,
  }
}

/**
 * 1ª chamada por pedido: deriva peças do SKU/Modelo × quantidade (col D) e persiste.
 * Qnt=2 com camisola+short → camisola, short, camisola, short (conjunto na sequência).
 * Chamadas seguintes retornam o salvo (edição manual não é sobrescrita). Se o parser falhar,
 * registra pendência em parse_issues e retorna lista vazia + motivo.
 *
 * Exceção: se todas as peças ainda são `auto`, sem foto e a Qnt. indica mais unidades
 * do que o que foi gravado (bug antigo), re-deriva e sobrescreve.
 */
export function ensurePieces(
  workbookId: string,
  orderKey: string,
): { pieces: PieceWithPhotos[]; autoFailed?: string } {
  const orderRow = db
    .prepare('SELECT id, row_json FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(workbookId, orderKey) as { id: string; row_json: string } | undefined
  if (!orderRow) return { pieces: [] }

  let cells: string[]
  try {
    cells = JSON.parse(orderRow.row_json) as string[]
  } catch {
    return { pieces: [] }
  }

  const sku = (cells[SHOPEE_COL_PRODUCT] || '').trim()
  const modelName = (cells[SHOPEE_COL_MODEL] || '').trim()
  const qty = parseOrderQty(cells[SHOPEE_COL_QTY])
  const parsed = parseOrderPieces(sku, modelName)

  const existing = listPieces(workbookId, orderKey)
  if (existing.length > 0) {
    if (!shouldRebuildForQty(existing, parsed, qty)) {
      return { pieces: existing }
    }
    for (const p of existing) deletePiece(p.id)
  }

  if (!parsed.ok) {
    recordParseIssueIfNeeded(workbookId, orderKey, orderRow.id, sku, modelName)
    return { pieces: [], autoFailed: parsed.reason }
  }

  const expanded = expandPiecesByQty(parsed.pieces, qty)
  const created = expanded.map((p, i) =>
    insertPiece(workbookId, orderKey, i + 1, p.tipo, p.genero ?? null, p.tamanho, p.molde, 'auto'),
  )
  return { pieces: created.map(attachPhotos) }
}

/** Quantidade da col D — vazio/ inválido = 1; teto 20 pra não explodir a UI. */
function parseOrderQty(raw: unknown): number {
  const n = Number(String(raw ?? '').trim().replace(',', '.'))
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(Math.floor(n), 20)
}

/** Repete o conjunto derivado N vezes na sequência (1ª unidade completa, depois a 2ª…). */
function expandPiecesByQty<T>(unitPieces: T[], qty: number): T[] {
  if (qty <= 1) return unitPieces
  const out: T[] = []
  for (let u = 0; u < qty; u++) {
    for (const p of unitPieces) out.push(p)
  }
  return out
}

function shouldRebuildForQty(
  existing: PieceWithPhotos[],
  parsed: ReturnType<typeof parseOrderPieces>,
  qty: number,
): boolean {
  if (qty <= 1) return false
  if (!parsed.ok) return false
  if (!existing.every((p) => p.source === 'auto')) return false
  // Só bloqueia se já baixou foto de verdade (Confirmar pedido). Foto pendente
  // do chat ainda pode re-derivar — o operador não fechou a separação.
  const hasConfirmed = existing.some(
    (p) =>
      (Boolean(p.photos[1]) && !p.pendingUrls[1]) || (Boolean(p.photos[2]) && !p.pendingUrls[2]),
  )
  if (hasConfirmed) return false
  const expected = parsed.pieces.length * qty
  return existing.length < expected
}

/** Peça extra criada na mão (pedido sem SKU reconhecido, ou peça a mais que o parser não previu). */
export function addManualPiece(workbookId: string, orderKey: string): PieceWithPhotos {
  const seq = nextSeq(workbookId, orderKey)
  const tipo: PecaTipo = 'SHORT'
  const genero: Genero = 'MASCULINO'
  const tamanho: Tamanho = 'M'
  const molde = buildMolde(tipo, genero, tamanho)
  return attachPhotos(insertPiece(workbookId, orderKey, seq, tipo, genero, tamanho, molde, 'manual'))
}

export interface PiecePatch {
  tipo?: PecaTipo
  genero?: Genero | null
  tamanho?: Tamanho
  emoji1?: string
  emoji2?: string
  cor?: string
}

export function updatePiece(pieceId: number, patch: PiecePatch): PieceWithPhotos | null {
  const existing = db.prepare('SELECT * FROM order_pieces WHERE id = ?').get(pieceId) as
    | OrderPieceRow
    | undefined
  if (!existing) return null

  const tipo = patch.tipo ?? existing.tipo
  const genero = patch.genero !== undefined ? patch.genero : existing.genero
  const tamanho = patch.tamanho ?? existing.tamanho
  const emoji1 = patch.emoji1 ?? existing.emoji1
  const emoji2 = patch.emoji2 ?? existing.emoji2
  const cor = patch.cor ?? existing.cor
  const nota = existing.nota
  const molde = buildMolde(tipo, genero, tamanho)
  const now = nowMs()

  db.prepare(
    `UPDATE order_pieces
     SET tipo = ?, genero = ?, tamanho = ?, molde = ?, emoji1 = ?, emoji2 = ?, cor = ?, nota = ?, source = 'manual', updated_at = ?
     WHERE id = ?`,
  ).run(tipo, genero, tamanho, molde, emoji1, emoji2, cor, nota, now, pieceId)

  return attachPhotos({
    ...existing,
    tipo,
    genero,
    tamanho,
    molde,
    emoji1,
    emoji2,
    cor,
    nota,
    source: 'manual',
    updated_at: now,
  })
}

/** Cascateia pra piece_images via FK (foreign_keys=ON no db.ts). */
export function deletePiece(pieceId: number): boolean {
  const result = db.prepare('DELETE FROM order_pieces WHERE id = ?').run(pieceId)
  return result.changes > 0
}

export function pieceExists(pieceId: number): boolean {
  return Boolean(db.prepare('SELECT id FROM order_pieces WHERE id = ?').get(pieceId))
}
