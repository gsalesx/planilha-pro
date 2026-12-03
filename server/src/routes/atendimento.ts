/**
 * Atendimento — rotas da tela de webchat (atendimento.html).
 *
 * Ler lista e mensagens sai do banco (shopee-chat-store.ts); só o que muda algo na Shopee
 * (enviar, marcar como lida, fixar) ou pede conferência chama a API dela.
 * O login de avaliação não alcança nada daqui (review-access.ts, isChatPath).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Router, type Response } from 'express'
import multer from 'multer'

import { recordAudit } from '../audit.js'
import { requestSessionRole, requireAuth } from '../auth.js'
import { db } from '../db.js'
import { env } from '../env.js'
import { MP_COL_INTERNAL_STATUS } from '../marketplace-columns.js'
import { SHOPEE_WORKBOOK_ID } from '../marketplace.js'
import {
  pinConversation,
  readConversation,
  sendChatImageRaw,
  sendChatMessage,
  unreadConversation,
  uploadChatImage,
  type ShopeeApiResponse,
} from '../shopee-api.js'
import {
  andamentoDaChecagem,
  checarPedidosRecentes,
  enviarMensagemDoPedidoManual,
  lerConfigDaMensagem,
  lerRegistroDoPedido,
  listarRegistroDeEnvios,
  resumoDoDia,
  retomarMensagemDoPedido,
  salvarConfigDaMensagem,
  TEXTO_PADRAO_DA_MENSAGEM,
} from '../shopee-mensagem-pedido.js'
import {
  aplicarMensagemNaConversa,
  contarConversas,
  conversaDoComprador,
  gravarMensagem,
  definirFixada,
  definirLida,
  definirNaoLida,
  definirResolvida,
  lerConversa,
  lerMensagem,
  listarConversas,
  mensagensDaConversa,
  pedidosDoComprador,
  resumoDoArmazenamento,
  versaoDoChat,
  type ConversaListada,
  type ConversaRow,
  type FiltroEstado,
  type FiltroQuem,
  type MensagemRow,
  type OrdemConversas,
} from '../shopee-chat-store.js'
import {
  avancarHistorico,
  baixarMensagens,
  carregarMensagensAntigas,
  estadoDaSincronizacao,
  sincronizarAgora,
} from '../shopee-chat-sync.js'
import { loadShopeeAuth } from '../shopee-store.js'

const router = Router()

const uploadFoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
})

function shopeeConfigurada(res: Response): boolean {
  if (env.shopeePartnerKey && loadShopeeAuth()) return true
  res.status(400).json({ error: 'Shopee não configurada ou loja não autorizada' })
  return false
}

function erroDaShopee(data: ShopeeApiResponse): string | null {
  if (!data.error) return null
  return `${data.error}${data.message ? ` — ${data.message}` : ''}`
}

function mensagemDeErro(error: unknown): string {
  return error instanceof Error ? error.message : 'Erro na Shopee'
}

function objeto(valor: unknown): Record<string, unknown> {
  return valor && typeof valor === 'object' && !Array.isArray(valor) ? (valor as Record<string, unknown>) : {}
}

function json(texto: string | null): Record<string, unknown> {
  if (!texto) return {}
  try {
    return objeto(JSON.parse(texto))
  } catch {
    return {}
  }
}

function url(valor: unknown): string | null {
  return typeof valor === 'string' && /^https?:\/\//i.test(valor.trim()) ? valor.trim() : null
}

/* ===========================================================
   Formato que a tela recebe
   =========================================================== */

function conversaParaTela(c: ConversaRow, pedidos: number, emCancelamento: number) {
  const resolvida = c.resolvida_message_id !== '' && c.resolvida_message_id === c.latest_message_id
  return {
    id: c.conversation_id,
    compradorId: c.to_id,
    nome: c.to_name,
    avatar: c.to_avatar,
    naoLidas: c.unread_count,
    fixada: c.pinned === 1,
    aguardando: c.latest_from_buyer === 1 && c.latest_message_id !== c.resolvida_message_id,
    resolvida,
    /** Comprador com pedido em solicitação de cancelamento e conversa ainda não resolvida. */
    urgente: emCancelamento > 0 && !resolvida,
    pedidos,
    ultima: {
      id: c.latest_message_id,
      tipo: c.latest_message_type,
      texto: c.latest_message_text,
      doComprador: c.latest_from_buyer === 1,
      em: c.last_message_at,
    },
    sincronizada: c.mensagens_sincronizadas_em > 0,
    historicoCompleto: c.historico_completo === 1,
  }
}

interface Citada {
  id: string
  texto: string
  imagem: string | null
  doComprador: boolean
}

function imagemDoConteudo(tipo: string, c: Record<string, unknown>): string | null {
  if (tipo === 'image') return url(c.url) ?? url(c.image_url)
  if (tipo === 'image_with_text') return url(c.image_url) ?? url(c.url)
  return null
}

function citadaDaMensagem(m: MensagemRow, compradorId: number): Citada | null {
  const q = json(m.quoted_json)
  const id = String(q.message_id ?? '').trim()
  if (!id) return null
  // O get_message traz a mensagem citada inteira; o push, só o id — aí vale a que está guardada.
  if (q.message_type || q.content) {
    const tipo = String(q.message_type ?? 'text')
    const c = objeto(q.content)
    const guardada = lerMensagem(id)
    return {
      id,
      texto: guardada?.text ?? (typeof c.text === 'string' ? c.text : `[${tipo}]`),
      imagem: imagemDoConteudo(tipo, c),
      doComprador: Number(q.from_id) === compradorId,
    }
  }
  const guardada = lerMensagem(id)
  if (!guardada) return { id, texto: '', imagem: null, doComprador: false }
  return {
    id,
    texto: guardada.text,
    imagem: imagemDoConteudo(guardada.message_type, json(guardada.content_json)),
    doComprador: guardada.from_buyer === 1,
  }
}

function mensagemParaTela(m: MensagemRow, compradorId: number) {
  const c = json(m.content_json)
  const origemPedido = String(json(m.source_json).order_sn ?? '').trim()
  const cartao = objeto(c.item_card_v2)
  return {
    id: m.message_id,
    doComprador: m.from_buyer === 1,
    tipo: m.message_type,
    texto: m.message_type === 'text' || m.message_type === 'image_with_text' ? String(c.text ?? '') : m.text,
    em: m.created_at,
    status: m.status,
    automatica: m.status === 'auto_reply',
    imagem: imagemDoConteudo(m.message_type, c),
    video: m.message_type === 'video' ? url(c.video_url) : null,
    pedido: m.message_type === 'order' ? String(c.order_sn ?? '').trim() : '',
    /** Pedido de onde o comprador abriu o chat (vem junto de qualquer tipo de mensagem). */
    origemPedido,
    produto:
      m.message_type === 'item' || m.message_type === 'variation_card'
        ? {
            itemId: String(c.item_id ?? c.product_id ?? cartao.item_id ?? ''),
            shopId: String(c.shop_id ?? cartao.shop_id ?? ''),
            nome: String(objeto(cartao.name).text ?? ''),
            thumb: typeof cartao.thumb_url === 'string' ? cartao.thumb_url : '',
          }
        : null,
    citada: citadaDaMensagem(m, compradorId),
  }
}

/* ===========================================================
   Leitura
   =========================================================== */

function filtroEstado(v: unknown): FiltroEstado {
  return v === 'nao_lidas' || v === 'aguardando' || v === 'fixadas' || v === 'urgentes' ? v : 'todas'
}

function filtroQuem(v: unknown): FiltroQuem {
  return v === 'clientes' || v === 'perguntando' ? v : 'todos'
}

function ordem(v: unknown): OrdemConversas {
  return v === 'antigas' ? 'antigas' : 'recentes'
}

/** GET /api/atendimento/conversas — lista filtrada (50 por página, cursor pra próxima). */
router.get('/atendimento/conversas', requireAuth, (req, res) => {
  const estado = filtroEstado(req.query.estado)
  const quem = filtroQuem(req.query.quem)
  const busca = typeof req.query.busca === 'string' ? req.query.busca.slice(0, 100) : ''
  const cursorAt = Number(req.query.cursorAt)
  const cursorId = typeof req.query.cursorId === 'string' ? req.query.cursorId : ''
  const limite = Math.min(Math.max(Number(req.query.limite) || 50, 1), 100)
  const linhas = listarConversas({
    estado,
    quem,
    busca,
    ordem: ordem(req.query.ordem),
    cursorAt: Number.isFinite(cursorAt) && cursorId ? cursorAt : undefined,
    cursorId: cursorId || undefined,
    limite: limite + 1,
  })
  const temMais = linhas.length > limite
  const pagina: ConversaListada[] = temMais ? linhas.slice(0, limite) : linhas
  const ultima = pagina[pagina.length - 1]
  res.json({
    ok: true,
    versao: versaoDoChat(),
    conversas: pagina.map((c) => conversaParaTela(c, c.pedidos, c.em_cancelamento)),
    proximo: temMais && ultima ? { cursorAt: ultima.last_message_at, cursorId: ultima.conversation_id } : null,
    contagens: contarConversas(quem, estado),
  })
})

/** GET /api/atendimento/pulso — barato, chamado a cada poucos segundos: diz se algo mudou. */
router.get('/atendimento/pulso', requireAuth, (req, res) => {
  res.json({
    ok: true,
    versao: versaoDoChat(),
    /** Relógio do servidor: a tela mede "conferido há X" por ele, não pelo do computador. */
    agora: Date.now(),
    contagens: contarConversas(filtroQuem(req.query.quem), filtroEstado(req.query.estado)),
    sync: estadoDaSincronizacao(),
    armazenado: resumoDoArmazenamento(),
    mensagemPedido: resumoDaMensagemDoPedido(),
  })
})

/** O que o botão "Mensagem do pedido" mostra no cabeçalho: ligada, pausada e quantas saíram hoje. */
function resumoDaMensagemDoPedido() {
  const config = lerConfigDaMensagem()
  const hoje = resumoDoDia()
  return { ligado: config.ligado, pausado: config.pausado, enviadosHoje: hoje.enviados, limite: hoje.limite }
}

/** GET /api/atendimento/conversas/:id — a conversa e os pedidos do comprador na planilha. */
router.get('/atendimento/conversas/:id', requireAuth, (req, res) => {
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  const pedidos = pedidosDoComprador(conv.to_name)
  const emCancelamento = pedidos.filter((p) => p.statusShopee === 'IN_CANCEL').length
  res.json({ ok: true, conversa: conversaParaTela(conv, pedidos.length, emCancelamento), pedidos })
})

/** GET /api/atendimento/conversas/:id/mensagens?antesId= — do banco, em ordem de leitura. */
router.get('/atendimento/conversas/:id/mensagens', requireAuth, (req, res) => {
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  const limite = Math.min(Math.max(Number(req.query.limite) || 60, 1), 200)
  const antesId = typeof req.query.antesId === 'string' ? req.query.antesId : ''
  const linhas = mensagensDaConversa(conv.conversation_id, { antesId, limite: limite + 1 })
  const temMaisAqui = linhas.length > limite
  const pagina = (temMaisAqui ? linhas.slice(0, limite) : linhas).reverse()
  res.json({
    ok: true,
    versao: versaoDoChat(),
    mensagens: pagina.map((m) => mensagemParaTela(m, conv.to_id)),
    /** Há mensagens mais antigas guardadas aqui (basta pedir a página anterior). */
    temMaisAqui,
    /** Não há mais no banco, mas a Shopee pode ter (POST …/carregar-antigas). */
    temMaisNaShopee: !temMaisAqui && conv.historico_completo !== 1,
    sincronizada: conv.mensagens_sincronizadas_em > 0,
  })
})

/* ===========================================================
   Conferência com a Shopee
   =========================================================== */

/** POST /api/atendimento/conversas/:id/atualizar — baixa as mensagens mais novas da conversa. */
router.post('/atendimento/conversas/:id/atualizar', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  try {
    const r = await baixarMensagens(conv.conversation_id, { maxPaginas: conv.mensagens_sincronizadas_em > 0 ? 2 : 4 })
    res.json({ ok: true, ...r })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/** POST /api/atendimento/conversas/:id/carregar-antigas — histórico anterior ao guardado. */
router.post('/atendimento/conversas/:id/carregar-antigas', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  try {
    const r = await carregarMensagensAntigas(conv.conversation_id)
    res.json({ ok: true, ...r })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

let sincronizandoAgora = false

/** POST /api/atendimento/sincronizar — conferência manual (botão "Atualizar agora"). */
router.post('/atendimento/sincronizar', requireAuth, async (_req, res) => {
  if (!shopeeConfigurada(res)) return
  if (sincronizandoAgora) {
    res.json({ ok: true, emAndamento: true })
    return
  }
  sincronizandoAgora = true
  try {
    const r = await sincronizarAgora()
    res.json({ ok: true, ...r })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  } finally {
    sincronizandoAgora = false
  }
})

let buscandoAntigas = false

/** POST /api/atendimento/buscar-antigas — traz conversas mais antigas que as já guardadas. */
router.post('/atendimento/buscar-antigas', requireAuth, async (_req, res) => {
  if (!shopeeConfigurada(res)) return
  if (buscandoAntigas) {
    res.json({ ok: true, emAndamento: true })
    return
  }
  buscandoAntigas = true
  try {
    const r = await avancarHistorico(10)
    res.json({ ok: true, ...r })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  } finally {
    buscandoAntigas = false
  }
})

/* ===========================================================
   Ações na conversa
   =========================================================== */

/**
 * Depois de enviar, baixa a página mais nova da conversa: a mensagem entra no banco com o
 * id e o carimbo da Shopee (o id vem como número de 19 dígitos na resposta do envio e
 * perderia precisão se fosse lido dali).
 */
/**
 * Guarda na hora a mensagem que a loja acabou de enviar, com o id e o carimbo que a
 * Shopee devolveu no envio. Em conversa em que o comprador usou o assistente de perguntas
 * da Shopee, o get_message não devolve as mensagens novas, e sem isto a resposta da loja
 * nunca entrava no banco: a conversa ficava em "Aguardando" e a rotina respondia de novo.
 */
function guardarEnviada(conv: ConversaRow, data: ShopeeApiResponse, tipo: string, content: Record<string, unknown>): void {
  try {
    const shopId = loadShopeeAuth()?.shopId ?? 0
    const r = (data.response && typeof data.response === 'object' ? data.response : {}) as Record<string, unknown>
    const messageId = String(r.message_id ?? '').trim()
    if (!shopId || !/^\d+$/.test(messageId)) return
    const g = gravarMensagem(
      {
        message_id: messageId,
        conversation_id: conv.conversation_id,
        from_id: shopId,
        from_shop_id: shopId,
        to_id: conv.to_id,
        message_type: String(r.message_type ?? '') || tipo,
        content: r.content && typeof r.content === 'object' ? r.content : content,
        created_timestamp: r.created_timestamp ?? Date.now(),
        source: 'openapi',
      },
      shopId,
      'envio',
    )
    if (g) aplicarMensagemNaConversa(g)
  } catch (error) {
    console.warn('[atendimento] não guardei a mensagem enviada:', mensagemDeErro(error))
  }
}

async function conferirDepoisDoEnvio(conversationId: string): Promise<void> {
  try {
    await baixarMensagens(conversationId, { maxPaginas: 1 })
  } catch (error) {
    console.warn('[atendimento] envio feito, conferência falhou:', mensagemDeErro(error))
  }
}

/** POST /api/atendimento/conversas/:id/mensagens { texto } — responde o comprador. */
router.post('/atendimento/conversas/:id/mensagens', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim() : ''
  if (!texto) {
    res.status(400).json({ error: 'Escreva a mensagem' })
    return
  }
  if (!conv.to_id) {
    res.status(409).json({ error: 'Conversa ainda sem o id do comprador — atualize e tente de novo' })
    return
  }
  try {
    const data = await sendChatMessage({ toId: conv.to_id, text: texto })
    const erro = erroDaShopee(data)
    if (erro) {
      res.status(502).json({ ok: false, error: erro })
      return
    }
    recordAudit({
      source: 'manual',
      event: 'chat.enviada',
      // "quem": owner = pessoa na tela ou chave de API; ia = rotina da IA (login `ia`).
      detail: {
        conversationId: conv.conversation_id,
        comprador: conv.to_name,
        tipo: 'texto',
        tamanho: texto.length,
        quem: requestSessionRole(req) ?? 'owner',
      },
    })
    guardarEnviada(conv, data, 'text', { text: texto })
    await conferirDepoisDoEnvio(conv.conversation_id)
    res.json({ ok: true })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/** POST /api/atendimento/conversas/:id/foto — multipart "foto": envia uma imagem. */
router.post('/atendimento/conversas/:id/foto', requireAuth, uploadFoto.single('foto'), async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  if (!req.file || !req.file.mimetype.startsWith('image/')) {
    res.status(400).json({ error: 'Envie uma imagem no campo "foto"' })
    return
  }
  if (!conv.to_id) {
    res.status(409).json({ error: 'Conversa ainda sem o id do comprador — atualize e tente de novo' })
    return
  }
  const pasta = mkdtempSync(path.join(os.tmpdir(), 'atendimento-'))
  const arquivo = path.join(pasta, 'foto.jpg')
  try {
    writeFileSync(arquivo, req.file.buffer)
    const imageUrl = await uploadChatImage(arquivo)
    const data = await sendChatImageRaw({ toId: conv.to_id, imageUrl })
    const erro = erroDaShopee(data)
    if (erro) {
      res.status(502).json({ ok: false, error: erro })
      return
    }
    recordAudit({
      source: 'manual',
      event: 'chat.enviada',
      detail: { conversationId: conv.conversation_id, comprador: conv.to_name, tipo: 'foto' },
    })
    guardarEnviada(conv, data, 'image', { url: imageUrl })
    await conferirDepoisDoEnvio(conv.conversation_id)
    res.json({ ok: true })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})

/** POST /api/atendimento/conversas/:id/ler — marca como lida aqui e na Shopee. */
router.post('/atendimento/conversas/:id/ler', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  if (!conv.latest_message_id) {
    res.json({ ok: true })
    return
  }
  try {
    const erro = erroDaShopee(await readConversation(conv.conversation_id, conv.latest_message_id))
    if (erro) {
      res.status(502).json({ ok: false, error: erro })
      return
    }
    definirLida(conv.conversation_id, conv.latest_message_id)
    res.json({ ok: true })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/** POST /api/atendimento/conversas/:id/nao-lida — volta pra não lida aqui e na Shopee. */
router.post('/atendimento/conversas/:id/nao-lida', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  try {
    const erro = erroDaShopee(await unreadConversation(conv.conversation_id))
    if (erro) {
      res.status(502).json({ ok: false, error: erro })
      return
    }
    definirNaoLida(conv.conversation_id)
    res.json({ ok: true })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/** POST /api/atendimento/conversas/:id/fixar { fixar } — fixa ou solta, aqui e na Shopee. */
router.post('/atendimento/conversas/:id/fixar', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  const fixar = req.body?.fixar !== false
  try {
    const erro = erroDaShopee(await pinConversation(conv.conversation_id, fixar))
    if (erro) {
      res.status(502).json({ ok: false, error: erro })
      return
    }
    definirFixada(conv.conversation_id, fixar)
    res.json({ ok: true })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/**
 * POST /api/atendimento/conversas/:id/resolver { resolvida } — só nosso, não vai pra Shopee:
 * tira a conversa de "Aguardando resposta" até o comprador escrever de novo.
 */
router.post('/atendimento/conversas/:id/resolver', requireAuth, (req, res) => {
  const conv = lerConversa(req.params.id)
  if (!conv) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return
  }
  definirResolvida(conv.conversation_id, req.body?.resolvida !== false)
  res.json({ ok: true })
})

/**
 * Status que o atendimento muda sozinho, e de onde pode vir (regra do dono, 03/12/2026):
 * - "Pré-aprovado": o cliente aprovou a prévia no chat; o operador confere e passa para Aprovado.
 * - "Editar": o cliente pediu uma troca que a loja aceitou antes da produção.
 * Qualquer outro caminho (produção, pronto, cancelado...) fica com a equipe.
 */
const STATUS_DO_ATENDIMENTO: Record<string, ReadonlySet<string>> = {
  'Pré-aprovado': new Set(['Prévia']),
  Editar: new Set(['Prévia', 'Aprovado', 'Pré-aprovado']),
}

/**
 * POST /api/atendimento/pedidos/:orderKey/status { status, motivo } — usado pela rotina do
 * atendimento (login `ia`). Só os caminhos de STATUS_DO_ATENDIMENTO; muda todas as linhas
 * do pedido, como o PATCH da planilha, e grava no audit_log quem pediu e por quê.
 */
router.post('/atendimento/pedidos/:orderKey/status', requireAuth, (req, res) => {
  const para = typeof req.body?.status === 'string' ? req.body.status.trim() : ''
  const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo.slice(0, 300) : ''
  const origens = STATUS_DO_ATENDIMENTO[para]
  if (!origens) {
    res.status(400).json({ error: 'status deve ser "Pré-aprovado" ou "Editar"' })
    return
  }
  const pedido = db
    .prepare('SELECT id, row_json FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(SHOPEE_WORKBOOK_ID, req.params.orderKey) as { id: string; row_json: string } | undefined
  if (!pedido) {
    res.status(404).json({ error: 'Pedido não encontrado' })
    return
  }
  const statusDe = (linha: string) => {
    try {
      return String((JSON.parse(linha) as unknown[])[MP_COL_INTERNAL_STATUS] ?? '').trim()
    } catch {
      return ''
    }
  }
  const de = statusDe(pedido.row_json)
  if (de === para) {
    res.json({ ok: true, de, para, mudou: false })
    return
  }
  if (!origens.has(de)) {
    res.status(409).json({ error: `O pedido está como "${de || 'vazio'}"; daí só a equipe muda.`, de })
    return
  }
  const linhas = pedido.id
    ? (db.prepare('SELECT order_key, row_json FROM orders WHERE workbook_id = ? AND id = ?').all(SHOPEE_WORKBOOK_ID, pedido.id) as Array<{ order_key: string; row_json: string }>)
    : [{ order_key: req.params.orderKey, row_json: pedido.row_json }]
  const agora = Date.now()
  const quem = requestSessionRole(req) ?? 'api'
  db.transaction(() => {
    for (const l of linhas) {
      if (statusDe(l.row_json) !== de) continue
      const row = JSON.parse(l.row_json) as unknown[]
      while (row.length <= MP_COL_INTERNAL_STATUS) row.push(null)
      row[MP_COL_INTERNAL_STATUS] = para
      db.prepare('UPDATE orders SET row_json = ?, updated_at = ? WHERE workbook_id = ? AND order_key = ?').run(
        JSON.stringify(row),
        agora,
        SHOPEE_WORKBOOK_ID,
        l.order_key,
      )
      recordAudit({
        source: 'api',
        event: 'status.alterado',
        workbookId: SHOPEE_WORKBOOK_ID,
        orderKey: l.order_key,
        orderSn: pedido.id,
        detail: { de, para, motivo, quem, origem: 'atendimento' },
      })
    }
    db.prepare('UPDATE workbooks SET updated_at = ? WHERE id = ?').run(agora, SHOPEE_WORKBOOK_ID)
  })()
  res.json({ ok: true, de, para, mudou: true })
})

/* ===========================================================
   Mensagem do pedido (cartão + instruções, uma vez por pedido pago)
   Lógica em shopee-mensagem-pedido.ts.
   =========================================================== */

function estadoDaMensagemDoPedido(filtro?: unknown) {
  return {
    ok: true,
    agora: Date.now(),
    config: lerConfigDaMensagem(),
    textoPadrao: TEXTO_PADRAO_DA_MENSAGEM,
    hoje: resumoDoDia(),
    checagem: andamentoDaChecagem(),
    shopeeConectada: Boolean(env.shopeePartnerKey && loadShopeeAuth()),
    registro: listarRegistroDeEnvios({ estado: typeof filtro === 'string' ? filtro : '', limite: 100 }).map((r) => ({
      ...r,
      /** Para a tela abrir a conversa do comprador, quando ela já está guardada. */
      conversaId: conversaDoComprador(r.compradorId),
    })),
  }
}

/** GET /api/atendimento/mensagem-pedido?estado= — chave, texto, números do dia e registro por pedido. */
router.get('/atendimento/mensagem-pedido', requireAuth, (req, res) => {
  res.json(estadoDaMensagemDoPedido(req.query.estado))
})

/**
 * POST /api/atendimento/mensagem-pedido/config { ligado?, texto?, limiteDiario?, falhasParaPausar?, idadeMaxHoras? }
 * Ligar marca o instante: só recebe a mensagem o pedido pago dali em diante.
 */
router.post('/atendimento/mensagem-pedido/config', requireAuth, (req, res) => {
  salvarConfigDaMensagem(objeto(req.body))
  res.json(estadoDaMensagemDoPedido(req.query.estado))
})

/** POST /api/atendimento/mensagem-pedido/retomar — sai da pausa automática por falhas seguidas. */
router.post('/atendimento/mensagem-pedido/retomar', requireAuth, (req, res) => {
  retomarMensagemDoPedido()
  res.json(estadoDaMensagemDoPedido(req.query.estado))
})

/** POST /api/atendimento/mensagem-pedido/checar — roda agora a checagem dos pedidos pagos recentes. */
router.post('/atendimento/mensagem-pedido/checar', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  try {
    const resumo = await checarPedidosRecentes()
    res.json({ ...estadoDaMensagemDoPedido(req.query.estado), resumo })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

/**
 * POST /api/atendimento/mensagem-pedido/:orderSn/enviar — envio pedido por uma pessoa para um
 * pedido do registro que falhou ou foi pulado. Não repete para pedido que já recebeu.
 */
router.post('/atendimento/mensagem-pedido/:orderSn/enviar', requireAuth, async (req, res) => {
  if (!shopeeConfigurada(res)) return
  const orderSn = String(req.params.orderSn ?? '').trim()
  const atual = lerRegistroDoPedido(orderSn)
  if (!atual) {
    res.status(404).json({ error: 'Pedido sem registro de envio' })
    return
  }
  if (atual.estado !== 'falhou' && atual.estado !== 'pulado') {
    res.status(409).json({ error: atual.estado === 'enviado' ? 'Esse pedido já recebeu a mensagem' : 'Esse pedido está sendo enviado agora' })
    return
  }
  try {
    const r = await enviarMensagemDoPedidoManual(orderSn)
    res.json({ ...estadoDaMensagemDoPedido(req.query.estado), resultado: r.resultado, pedido: r.registro })
  } catch (error) {
    res.status(502).json({ ok: false, error: mensagemDeErro(error) })
  }
})

export default router
