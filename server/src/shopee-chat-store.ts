/**
 * Atendimento (webchat próprio da Shopee) — armazenamento.
 *
 * Guarda todas as conversas e mensagens do chat da loja no banco da planilha, pra tela de
 * Atendimento listar, filtrar e buscar sem depender de chamada à Shopee a cada clique.
 * Quem escreve aqui: o webhook (mensagem do comprador, na hora) e a checagem periódica
 * (shopee-chat-sync.ts), que confere com a Shopee o que o webhook não manda — respostas da
 * loja, resposta automática, leitura feita no app da Shopee — e o que ele deixou de entregar.
 */
import { db, nowMs } from './db.js'
import { SHOPEE_WORKBOOK_ID } from './marketplace.js'
import {
  MP_COL_INTERNAL_STATUS,
  MP_COL_MARKETPLACE_STATUS,
  MP_COL_MODEL,
  MP_COL_ORDER_ID,
  MP_COL_PRODUCT,
  MP_COL_QTY,
  MP_COL_RECIPIENT,
  MP_COL_USERNAME,
} from './marketplace-columns.js'

db.exec(`
  CREATE TABLE IF NOT EXISTS shopee_chat_conversas (
    conversation_id TEXT PRIMARY KEY,
    to_id INTEGER NOT NULL DEFAULT 0,
    to_name TEXT NOT NULL DEFAULT '',
    to_avatar TEXT NOT NULL DEFAULT '',
    unread_count INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    last_read_message_id TEXT NOT NULL DEFAULT '',
    latest_message_id TEXT NOT NULL DEFAULT '',
    latest_message_type TEXT NOT NULL DEFAULT '',
    latest_message_text TEXT NOT NULL DEFAULT '',
    latest_from_buyer INTEGER NOT NULL DEFAULT 0,
    last_message_at INTEGER NOT NULL DEFAULT 0,
    resolvida_message_id TEXT NOT NULL DEFAULT '',
    precisa_sincronizar INTEGER NOT NULL DEFAULT 0,
    sincronizar_apos INTEGER NOT NULL DEFAULT 0,
    mensagens_sincronizadas_em INTEGER NOT NULL DEFAULT 0,
    historico_completo INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_shopee_chat_conversas_recente
    ON shopee_chat_conversas (last_message_at DESC, conversation_id DESC);
  CREATE INDEX IF NOT EXISTS idx_shopee_chat_conversas_nome
    ON shopee_chat_conversas (to_name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_shopee_chat_conversas_fila
    ON shopee_chat_conversas (precisa_sincronizar, sincronizar_apos);
  CREATE INDEX IF NOT EXISTS idx_shopee_chat_conversas_comprador
    ON shopee_chat_conversas (to_id);

  CREATE TABLE IF NOT EXISTS shopee_chat_mensagens (
    message_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    from_id INTEGER NOT NULL DEFAULT 0,
    to_id INTEGER NOT NULL DEFAULT 0,
    from_buyer INTEGER NOT NULL DEFAULT 0,
    message_type TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT '',
    content_json TEXT NOT NULL DEFAULT '{}',
    quoted_json TEXT,
    source_json TEXT,
    status TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    origem TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    saved_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_shopee_chat_mensagens_conversa
    ON shopee_chat_mensagens (conversation_id, created_at);

  -- Compradores que têm pedido na planilha Shopee (refeita a cada minuto): é o que separa
  -- "cliente" de "só perguntando" no filtro, sem ler o JSON de todos os pedidos por consulta.
  CREATE TABLE IF NOT EXISTS shopee_chat_clientes (
    username TEXT PRIMARY KEY,
    pedidos INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS shopee_chat_estado (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL DEFAULT ''
  );
`)

// Pedidos do comprador com solicitação de cancelamento (IN_CANCEL): a conversa vai pra "Urgentes".
try {
  db.exec('ALTER TABLE shopee_chat_clientes ADD COLUMN em_cancelamento INTEGER NOT NULL DEFAULT 0')
} catch {
  /* coluna já existe */
}

/* ===========================================================
   Utilidades
   =========================================================== */

/** Compara ids numéricos guardados como texto (int64 não cabe em Number). */
export function compararIds(a: string, b: string): number {
  const x = (a ?? '').replace(/^0+/, '')
  const y = (b ?? '').replace(/^0+/, '')
  if (x.length !== y.length) return x.length < y.length ? -1 : 1
  return x < y ? -1 : x > y ? 1 : 0
}

/** Carimbo da Shopee (segundos, milissegundos ou nanossegundos) em milissegundos. */
export function carimboParaMs(raw: unknown): number {
  if (raw == null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  if (n < 1e11) return Math.round(n * 1000)
  if (n < 1e14) return Math.round(n)
  if (n < 1e17) return Math.round(n / 1000)
  return Math.round(n / 1e6)
}

function objeto(valor: unknown): Record<string, unknown> {
  return valor && typeof valor === 'object' && !Array.isArray(valor) ? (valor as Record<string, unknown>) : {}
}

function texto(valor: unknown): string {
  return typeof valor === 'string' ? valor : valor == null ? '' : String(valor)
}

/** Texto curto de uma mensagem — prévia na lista e busca. */
export function textoDaMensagem(tipo: string, content: unknown): string {
  const c = objeto(content)
  const t = texto(c.text).trim()
  switch (tipo) {
    case 'text':
      return t
    case 'image':
      return '[foto]'
    case 'image_with_text':
      return t ? `[foto] ${t}` : '[foto]'
    case 'video':
      return '[vídeo]'
    case 'sticker':
      return '[figurinha]'
    case 'order':
      return `[pedido ${texto(c.order_sn)}]`.replace(' ]', ']')
    case 'item':
      return '[produto]'
    case 'variation_card': {
      const nome = texto(objeto(objeto(c.item_card_v2).name).text).trim()
      return nome ? `[produto] ${nome}` : '[produto]'
    }
    default:
      return t || `[${tipo || 'mensagem'}]`
  }
}

let versao = Date.now()

/** Muda a cada gravação: a tela pergunta a versão e só recarrega a lista quando ela andou. */
export function versaoDoChat(): number {
  return versao
}

function andarVersao(): void {
  versao = Math.max(versao + 1, Date.now())
}

export function lerEstado(chave: string): string {
  const row = db.prepare('SELECT valor FROM shopee_chat_estado WHERE chave = ?').get(chave) as
    | { valor: string }
    | undefined
  return row?.valor ?? ''
}

export function gravarEstado(chave: string, valor: string): void {
  db.prepare(
    'INSERT INTO shopee_chat_estado (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor',
  ).run(chave, valor)
}

/* ===========================================================
   Conversas
   =========================================================== */

export interface ConversaRow {
  conversation_id: string
  to_id: number
  to_name: string
  to_avatar: string
  unread_count: number
  pinned: number
  last_read_message_id: string
  latest_message_id: string
  latest_message_type: string
  latest_message_text: string
  latest_from_buyer: number
  last_message_at: number
  resolvida_message_id: string
  precisa_sincronizar: number
  sincronizar_apos: number
  mensagens_sincronizadas_em: number
  historico_completo: number
  updated_at: number
}

const selConversa = db.prepare('SELECT * FROM shopee_chat_conversas WHERE conversation_id = ?')
const selMensagemExiste = db.prepare('SELECT 1 FROM shopee_chat_mensagens WHERE message_id = ?')

export function lerConversa(conversationId: string): ConversaRow | undefined {
  return selConversa.get(conversationId) as ConversaRow | undefined
}

/** Id da conversa com um comprador (pelo id dele na Shopee); vazio se ainda não há conversa guardada. */
export function conversaDoComprador(compradorId: number): string {
  if (!compradorId) return ''
  const row = db
    .prepare('SELECT conversation_id FROM shopee_chat_conversas WHERE to_id = ? ORDER BY last_message_at DESC LIMIT 1')
    .get(compradorId) as { conversation_id: string } | undefined
  return row?.conversation_id ?? ''
}

/**
 * Quando o comprador já usou o assistente de perguntas da Shopee, cada resposta da loja
 * faz a Shopee soltar, segundos depois, uma mensagem `rich_text` em nome do comprador
 * (conferido em produção: 6 s depois do envio, conteúdo vazio na API). Ela não é o
 * comprador escrevendo; contar como dele deixava a conversa sempre em "Aguardando" e a
 * rotina mandava a mesma resposta de novo a cada rodada.
 */
const JANELA_AUTOMATICA_MS = 2 * 60 * 1000
const selUltimaDaLoja = db.prepare(
  `SELECT MAX(created_at) AS em FROM shopee_chat_mensagens
   WHERE conversation_id = ? AND from_buyer = 0 AND source != 'server'`,
)

export function ehAutomaticaDaShopee(conversationId: string, tipo: string, quandoMs: number): boolean {
  if (tipo !== 'rich_text' || !quandoMs) return false
  const ultima = (selUltimaDaLoja.get(conversationId) as { em: number | null } | undefined)?.em ?? 0
  return ultima > 0 && quandoMs >= ultima && quandoMs - ultima <= JANELA_AUTOMATICA_MS
}

/**
 * Cartões que a Shopee solta sozinha em nome da loja, sem ninguém da loja escrever.
 * Conferido em produção (04/12/2026): o comprador pergunta da entrega e no mesmo minuto
 * chega um `logistics_card` da loja. Contar isso como resposta tirava a conversa de
 * "Aguardando" e a pergunta ficava sem resposta. Esses cartões não mudam quem falou por último.
 */
const CARTOES_AUTOMATICOS_DA_LOJA = new Set(['logistics_card'])

export function ehCartaoAutomaticoDaLoja(tipo: string, doComprador: boolean): boolean {
  return !doComprador && CARTOES_AUTOMATICOS_DA_LOJA.has(tipo)
}

export type ResultadoConversa = 'nova' | 'mudou' | 'igual' | 'ignorada'

/**
 * Grava uma linha de get_conversation_list. A Shopee é a fonte do contador de não lidas e
 * do "fixada"; a última mensagem só é trocada se a da lista não for mais velha que a que o
 * webhook já gravou (a lista pode ter sido pedida um instante antes de o push chegar).
 */
export function gravarConversaDaLista(row: Record<string, unknown>): ResultadoConversa {
  const id = texto(row.conversation_id).trim()
  if (!/^\d+$/.test(id)) return 'ignorada'
  const toId = Number(row.to_id) || 0
  const toName = texto(row.to_name).trim()
  const avatar = texto(row.to_avatar).trim()
  const unread = Math.max(0, Number(row.unread_count) || 0)
  const pinned = row.pinned === true || row.pinned === 1 ? 1 : 0
  const lastRead = texto(row.last_read_message_id).trim()
  const latestId = texto(row.latest_message_id).trim()
  const latestType = texto(row.latest_message_type).trim()
  const latestText = textoDaMensagem(latestType, row.latest_message_content).slice(0, 300)
  const lastAt = carimboParaMs(row.last_message_timestamp)
  const latestDoComprador = toId > 0 && Number(row.latest_message_from_id) === toId
  const agora = nowMs()

  const atual = lerConversa(id)
  const cartaoAutomatico = ehCartaoAutomaticoDaLoja(latestType, latestDoComprador)
  const latestFromBuyer =
    cartaoAutomatico && atual
      ? atual.latest_from_buyer
      : latestDoComprador && !ehAutomaticaDaShopee(id, latestType, lastAt)
        ? 1
        : 0
  // Conversa marcada como resolvida continua resolvida quando só chega um cartão automático.
  const seguirResolvida = cartaoAutomatico && !!atual && atual.resolvida_message_id !== '' &&
    atual.resolvida_message_id === atual.latest_message_id
  const faltaMensagem = latestId !== '' && !selMensagemExiste.get(latestId)

  if (!atual) {
    db.prepare(
      `INSERT INTO shopee_chat_conversas
       (conversation_id, to_id, to_name, to_avatar, unread_count, pinned, last_read_message_id,
        latest_message_id, latest_message_type, latest_message_text, latest_from_buyer, last_message_at,
        precisa_sincronizar, sincronizar_apos, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(id, toId, toName, avatar, unread, pinned, lastRead, latestId, latestType, latestText, latestFromBuyer, lastAt, agora, agora)
    andarVersao()
    return 'nova'
  }

  const listaMaisVelha = atual.latest_message_id !== '' && compararIds(latestId, atual.latest_message_id) < 0
  if (listaMaisVelha) {
    if (atual.pinned !== pinned || (avatar && atual.to_avatar !== avatar)) {
      db.prepare('UPDATE shopee_chat_conversas SET pinned = ?, to_avatar = ?, updated_at = ? WHERE conversation_id = ?').run(
        pinned,
        avatar || atual.to_avatar,
        agora,
        id,
      )
      andarVersao()
      return 'mudou'
    }
    return 'igual'
  }

  const mudou =
    atual.latest_message_id !== latestId ||
    atual.unread_count !== unread ||
    atual.pinned !== pinned ||
    atual.latest_from_buyer !== latestFromBuyer ||
    (toName !== '' && atual.to_name !== toName) ||
    (avatar !== '' && atual.to_avatar !== avatar) ||
    atual.to_id !== toId
  const precisaBaixar = faltaMensagem || atual.mensagens_sincronizadas_em === 0
  if (!mudou && !(precisaBaixar && atual.precisa_sincronizar === 0)) return 'igual'

  db.prepare(
    `UPDATE shopee_chat_conversas SET
       to_id = ?, to_name = ?, to_avatar = ?, unread_count = ?, pinned = ?, last_read_message_id = ?,
       latest_message_id = ?, latest_message_type = ?, latest_message_text = ?, latest_from_buyer = ?,
       last_message_at = ?,
       resolvida_message_id = CASE WHEN ? THEN ? ELSE resolvida_message_id END,
       precisa_sincronizar = CASE WHEN ? THEN 1 ELSE precisa_sincronizar END,
       sincronizar_apos = CASE WHEN ? AND precisa_sincronizar = 0 THEN ? ELSE sincronizar_apos END,
       updated_at = ?
     WHERE conversation_id = ?`,
  ).run(
    toId || atual.to_id,
    toName || atual.to_name,
    avatar || atual.to_avatar,
    unread,
    pinned,
    lastRead || atual.last_read_message_id,
    latestId,
    latestType,
    latestText,
    latestFromBuyer,
    Math.max(lastAt, atual.last_message_at),
    seguirResolvida ? 1 : 0,
    latestId,
    precisaBaixar ? 1 : 0,
    precisaBaixar ? 1 : 0,
    agora,
    agora,
    id,
  )
  if (mudou) andarVersao()
  return mudou ? 'mudou' : 'igual'
}

/** Põe a conversa na fila pra baixar as mensagens mais novas dela daqui a `emMs`. */
export function marcarParaSincronizar(conversationId: string, emMs = 0): void {
  db.prepare(
    'UPDATE shopee_chat_conversas SET precisa_sincronizar = 1, sincronizar_apos = ? WHERE conversation_id = ?',
  ).run(nowMs() + emMs, conversationId)
}

export function conversasNaFila(limite: number): ConversaRow[] {
  return db
    .prepare(
      `SELECT * FROM shopee_chat_conversas
       WHERE precisa_sincronizar = 1 AND sincronizar_apos <= ?
       ORDER BY (unread_count > 0) DESC, last_message_at DESC
       LIMIT ?`,
    )
    .all(nowMs(), limite) as ConversaRow[]
}

export function tamanhoDaFila(): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM shopee_chat_conversas WHERE precisa_sincronizar = 1').get() as { n: number }
  ).n
}

/** Baixou as mensagens: sai da fila, a não ser que algo novo tenha chegado durante o download. */
export function concluirSincronizacao(conversationId: string, iniciadaEm: number, historicoCompleto: boolean): void {
  db.prepare(
    `UPDATE shopee_chat_conversas SET
       precisa_sincronizar = CASE WHEN sincronizar_apos > ? THEN 1 ELSE 0 END,
       mensagens_sincronizadas_em = ?,
       historico_completo = CASE WHEN ? THEN 1 ELSE historico_completo END
     WHERE conversation_id = ?`,
  ).run(iniciadaEm, nowMs(), historicoCompleto ? 1 : 0, conversationId)
}

/** Não há mensagem mais antiga pra buscar na Shopee: a conversa está inteira aqui. */
export function marcarHistoricoCompleto(conversationId: string): void {
  db.prepare('UPDATE shopee_chat_conversas SET historico_completo = 1 WHERE conversation_id = ?').run(conversationId)
}

/** A sincronização falhou: tenta de novo mais tarde, sem travar a fila nessa conversa. */
export function adiarSincronizacao(conversationId: string, emMs: number): void {
  db.prepare('UPDATE shopee_chat_conversas SET sincronizar_apos = ? WHERE conversation_id = ?').run(
    nowMs() + emMs,
    conversationId,
  )
}

/**
 * Acerta as não lidas com a lista que a Shopee devolveu (type=unread, completa): quem está
 * nela ganha o contador de lá; quem está não lido aqui e não veio na lista foi lido em
 * outro lugar (app da Shopee) e zera.
 */
export function reconciliarNaoLidas(idsNaoLidos: Set<string>, iniciadaEm: number): number {
  const locais = db
    .prepare('SELECT conversation_id FROM shopee_chat_conversas WHERE unread_count > 0 AND updated_at < ?')
    .all(iniciadaEm) as Array<{ conversation_id: string }>
  let zeradas = 0
  const zerar = db.prepare('UPDATE shopee_chat_conversas SET unread_count = 0, updated_at = ? WHERE conversation_id = ?')
  const agora = nowMs()
  for (const { conversation_id } of locais) {
    if (idsNaoLidos.has(conversation_id)) continue
    zerar.run(agora, conversation_id)
    zeradas++
  }
  if (zeradas > 0) andarVersao()
  return zeradas
}

/** Mesma ideia das não lidas, pras fixadas (type=pinned, completa). */
export function reconciliarFixadas(idsFixados: Set<string>): number {
  const locais = db.prepare('SELECT conversation_id FROM shopee_chat_conversas WHERE pinned = 1').all() as Array<{
    conversation_id: string
  }>
  let soltas = 0
  const soltar = db.prepare('UPDATE shopee_chat_conversas SET pinned = 0, updated_at = ? WHERE conversation_id = ?')
  const agora = nowMs()
  for (const { conversation_id } of locais) {
    if (idsFixados.has(conversation_id)) continue
    soltar.run(agora, conversation_id)
    soltas++
  }
  if (soltas > 0) andarVersao()
  return soltas
}

export function definirLida(conversationId: string, lastReadMessageId: string): void {
  db.prepare(
    'UPDATE shopee_chat_conversas SET unread_count = 0, last_read_message_id = ?, updated_at = ? WHERE conversation_id = ?',
  ).run(lastReadMessageId, nowMs(), conversationId)
  andarVersao()
}

export function definirNaoLida(conversationId: string): void {
  db.prepare(
    'UPDATE shopee_chat_conversas SET unread_count = MAX(unread_count, 1), updated_at = ? WHERE conversation_id = ?',
  ).run(nowMs(), conversationId)
  andarVersao()
}

export function definirFixada(conversationId: string, fixada: boolean): void {
  db.prepare('UPDATE shopee_chat_conversas SET pinned = ?, updated_at = ? WHERE conversation_id = ?').run(
    fixada ? 1 : 0,
    nowMs(),
    conversationId,
  )
  andarVersao()
}

/** "Resolvida" é só nosso: tira a conversa de "Aguardando" até o comprador escrever de novo. */
export function definirResolvida(conversationId: string, resolvida: boolean): void {
  db.prepare(
    `UPDATE shopee_chat_conversas SET resolvida_message_id = CASE WHEN ? THEN latest_message_id ELSE '' END, updated_at = ?
     WHERE conversation_id = ?`,
  ).run(resolvida ? 1 : 0, nowMs(), conversationId)
  andarVersao()
}

/* ===========================================================
   Mensagens
   =========================================================== */

export type OrigemMensagem = 'push' | 'sync' | 'envio'

export interface MensagemGravada {
  id: string
  conversationId: string
  nova: boolean
  fromBuyer: boolean
  fromId: number
  tipo: string
  texto: string
  createdAt: number
}

const insMensagem = db.prepare(
  `INSERT OR IGNORE INTO shopee_chat_mensagens
   (message_id, conversation_id, from_id, to_id, from_buyer, message_type, text, content_json,
    quoted_json, source_json, status, source, origem, created_at, saved_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
)
const updMensagem = db.prepare(
  `UPDATE shopee_chat_mensagens SET
     message_type = ?, text = ?, content_json = ?, quoted_json = COALESCE(?, quoted_json),
     source_json = COALESCE(?, source_json), status = ?, source = CASE WHEN ? != '' THEN ? ELSE source END,
     from_buyer = ?, from_id = ?, to_id = ?
   WHERE message_id = ?`,
)

function jsonOuNull(valor: unknown): string | null {
  if (valor == null) return null
  if (typeof valor !== 'object') return null
  const chaves = Object.keys(valor as Record<string, unknown>)
  if (chaves.length === 0) return null
  // quoted_msg do push vem só com message_id vazio quando não é resposta.
  if (chaves.length === 1 && chaves[0] === 'message_id' && !texto((valor as Record<string, unknown>).message_id)) return null
  return JSON.stringify(valor)
}

/**
 * Grava uma mensagem no formato da Shopee (o do push e o do get_message são o mesmo).
 * Mensagem da loja = from_shop_id é a nossa loja; o resto é do comprador.
 */
export function gravarMensagem(
  m: Record<string, unknown>,
  shopId: number,
  origem: OrigemMensagem,
): MensagemGravada | null {
  const id = texto(m.message_id).trim()
  const conversationId = texto(m.conversation_id).trim()
  if (!/^\d+$/.test(id) || !/^\d+$/.test(conversationId)) return null
  const fromId = Number(m.from_id) || 0
  const toId = Number(m.to_id) || 0
  const fromBuyer = Number(m.from_shop_id) !== shopId
  const tipo = texto(m.message_type).trim() || 'text'
  const textoMsg = textoDaMensagem(tipo, m.content)
  const contentJson = JSON.stringify(objeto(m.content))
  const quoted = jsonOuNull(m.quoted_msg)
  const source = jsonOuNull(m.source_content)
  const status = texto(m.status)
  const fonte = texto(m.source)
  const createdAt = carimboParaMs(m.created_timestamp)

  const r = insMensagem.run(
    id, conversationId, fromId, toId, fromBuyer ? 1 : 0, tipo, textoMsg, contentJson,
    quoted, source, status, fonte, origem, createdAt, nowMs(),
  )
  const nova = r.changes > 0
  if (!nova && origem === 'sync') {
    // O get_message é a versão completa (citação inteira, status final): passa por cima do push.
    updMensagem.run(tipo, textoMsg, contentJson, quoted, source, status, fonte, fonte, fromBuyer ? 1 : 0, fromId, toId, id)
  }
  return { id, conversationId, nova, fromBuyer, fromId, tipo, texto: textoMsg, createdAt }
}

/**
 * Leva a última mensagem pra linha da conversa, se ela for mais nova que a que está lá.
 * `contarNaoLida` só vale pro webhook: mensagem nova do comprador soma 1 até a próxima
 * conferência com a Shopee trazer o contador de verdade.
 */
export function aplicarMensagemNaConversa(
  msg: MensagemGravada,
  opts: { compradorId?: number; compradorNome?: string; contarNaoLida?: boolean } = {},
): void {
  const agora = nowMs()
  const atual = lerConversa(msg.conversationId)
  const previa = msg.texto.slice(0, 300)
  if (!atual) {
    db.prepare(
      `INSERT INTO shopee_chat_conversas
       (conversation_id, to_id, to_name, unread_count, latest_message_id, latest_message_type,
        latest_message_text, latest_from_buyer, last_message_at, precisa_sincronizar, sincronizar_apos, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      msg.conversationId,
      opts.compradorId ?? 0,
      opts.compradorNome ?? '',
      opts.contarNaoLida && msg.fromBuyer ? 1 : 0,
      msg.id,
      msg.tipo,
      previa,
      msg.fromBuyer ? 1 : 0,
      msg.createdAt,
      agora,
      agora,
    )
    andarVersao()
    return
  }
  if (atual.latest_message_id !== '' && compararIds(msg.id, atual.latest_message_id) <= 0) {
    // Não é a mais nova (mensagem antiga chegando pela sincronização): só completa o nome.
    if (!atual.to_name && opts.compradorNome) {
      db.prepare('UPDATE shopee_chat_conversas SET to_name = ?, to_id = ?, updated_at = ? WHERE conversation_id = ?').run(
        opts.compradorNome,
        opts.compradorId ?? atual.to_id,
        agora,
        msg.conversationId,
      )
      andarVersao()
    }
    return
  }
  const cartaoAutomatico = ehCartaoAutomaticoDaLoja(msg.tipo, msg.fromBuyer)
  const fromBuyer = cartaoAutomatico
    ? atual.latest_from_buyer
    : msg.fromBuyer && !ehAutomaticaDaShopee(msg.conversationId, msg.tipo, msg.createdAt)
      ? 1
      : 0
  const seguirResolvida =
    cartaoAutomatico && atual.resolvida_message_id !== '' && atual.resolvida_message_id === atual.latest_message_id
  db.prepare(
    `UPDATE shopee_chat_conversas SET
       to_id = CASE WHEN ? > 0 THEN ? ELSE to_id END,
       to_name = CASE WHEN ? != '' THEN ? ELSE to_name END,
       unread_count = unread_count + ?,
       latest_message_id = ?, latest_message_type = ?, latest_message_text = ?, latest_from_buyer = ?,
       resolvida_message_id = CASE WHEN ? THEN ? ELSE resolvida_message_id END,
       last_message_at = MAX(last_message_at, ?), updated_at = ?
     WHERE conversation_id = ?`,
  ).run(
    opts.compradorId ?? 0,
    opts.compradorId ?? 0,
    opts.compradorNome ?? '',
    opts.compradorNome ?? '',
    opts.contarNaoLida && msg.nova && msg.fromBuyer ? 1 : 0,
    msg.id,
    msg.tipo,
    previa,
    fromBuyer,
    seguirResolvida ? 1 : 0,
    msg.id,
    msg.createdAt,
    agora,
    msg.conversationId,
  )
  andarVersao()
}

export interface MensagemRow {
  message_id: string
  conversation_id: string
  from_id: number
  to_id: number
  from_buyer: number
  message_type: string
  text: string
  content_json: string
  quoted_json: string | null
  source_json: string | null
  status: string
  source: string
  origem: string
  created_at: number
  saved_at: number
}

/** Mensagens da conversa, da mais nova pra mais velha; `antesId` pagina pra trás. */
export function mensagensDaConversa(conversationId: string, opts: { antesId?: string; limite?: number } = {}): MensagemRow[] {
  const limite = Math.min(Math.max(opts.limite ?? 60, 1), 200)
  const antes = (opts.antesId ?? '').trim()
  if (antes && /^\d+$/.test(antes)) {
    return db
      .prepare(
        `SELECT * FROM shopee_chat_mensagens
         WHERE conversation_id = ?
           AND (LENGTH(message_id) < ? OR (LENGTH(message_id) = ? AND message_id < ?))
         ORDER BY LENGTH(message_id) DESC, message_id DESC LIMIT ?`,
      )
      .all(conversationId, antes.length, antes.length, antes, limite) as MensagemRow[]
  }
  return db
    .prepare(
      `SELECT * FROM shopee_chat_mensagens WHERE conversation_id = ?
       ORDER BY LENGTH(message_id) DESC, message_id DESC LIMIT ?`,
    )
    .all(conversationId, limite) as MensagemRow[]
}

export function mensagemMaisAntiga(conversationId: string): string {
  const row = db
    .prepare(
      `SELECT message_id FROM shopee_chat_mensagens WHERE conversation_id = ?
       ORDER BY LENGTH(message_id) ASC, message_id ASC LIMIT 1`,
    )
    .get(conversationId) as { message_id: string } | undefined
  return row?.message_id ?? ''
}

export function lerMensagem(messageId: string): MensagemRow | undefined {
  return db.prepare('SELECT * FROM shopee_chat_mensagens WHERE message_id = ?').get(messageId) as MensagemRow | undefined
}

/* ===========================================================
   Clientes (quem tem pedido) e pedidos do comprador
   =========================================================== */

let clientesAtualizadosEm = 0
const CLIENTES_VALIDADE_MS = 60 * 1000

/** Refaz a lista de compradores com pedido, no máximo uma vez por minuto. */
export function atualizarClientes(forcar = false): void {
  const agora = nowMs()
  if (!forcar && agora - clientesAtualizadosEm < CLIENTES_VALIDADE_MS) return
  clientesAtualizadosEm = agora
  const caminho = `$[${MP_COL_USERNAME}]`
  const caminhoCanal = `$[${MP_COL_MARKETPLACE_STATUS}]`
  db.transaction(() => {
    db.prepare('DELETE FROM shopee_chat_clientes').run()
    db.prepare(
      `INSERT INTO shopee_chat_clientes (username, pedidos, em_cancelamento)
       SELECT u, COUNT(*), SUM(canal = 'IN_CANCEL') FROM (
         SELECT LOWER(TRIM(json_extract(row_json, ?))) AS u, TRIM(json_extract(row_json, ?)) AS canal FROM orders
         WHERE workbook_id = ? AND parent_key IS NULL
       ) WHERE u IS NOT NULL AND u != '' GROUP BY u`,
    ).run(caminho, caminhoCanal, SHOPEE_WORKBOOK_ID)
    // Reserva: pedido citado na conversa com outro nome na coluna E (o comprador trocou o
    // nome na Shopee) conta para o nome novo. Passo separado: numa consulta só com a de
    // cima o SQLite levava 4 s; assim, ~0,1 s.
    db.prepare(
      `INSERT INTO shopee_chat_clientes (username, pedidos, em_cancelamento)
       SELECT u, COUNT(*), SUM(canal = 'IN_CANCEL') FROM (
         SELECT DISTINCT LOWER(TRIM(c.to_name)) AS u, o.id, TRIM(json_extract(o.row_json, ?)) AS canal
         FROM (${SQL_PEDIDOS_CITADOS}) m
         JOIN shopee_chat_conversas c ON c.conversation_id = m.conversation_id
         JOIN orders o ON o.workbook_id = ? AND o.parent_key IS NULL AND o.id = m.sn
         WHERE LOWER(TRIM(c.to_name)) != LOWER(TRIM(COALESCE(json_extract(o.row_json, ?), '')))
       ) WHERE u != '' GROUP BY u
       ON CONFLICT(username) DO UPDATE SET
         pedidos = pedidos + excluded.pedidos,
         em_cancelamento = em_cancelamento + excluded.em_cancelamento`,
    ).run(caminhoCanal, SHOPEE_WORKBOOK_ID, caminho)
  })()
}

/**
 * Número de pedido citado em cada conversa: o cartão do pedido (message_type 'order') e
 * a origem da mensagem (o comprador abriu o chat pela página do pedido). É a reserva
 * quando o comprador troca o nome na Shopee: a coluna E guarda o nome da compra e o chat
 * passa a vir com o novo (caso fer070778 / 9b7qk0qnaa, pedido 261208CJM1DTMD).
 */
export const SQL_PEDIDOS_CITADOS = `
  SELECT conversation_id, json_extract(content_json, '$.order_sn') AS sn FROM shopee_chat_mensagens
  WHERE message_type = 'order' AND json_valid(content_json)
  UNION
  SELECT conversation_id, json_extract(source_json, '$.order_sn') AS sn FROM shopee_chat_mensagens
  WHERE source_json LIKE '%order_sn%' AND json_valid(source_json)`

/** O mesmo, só para uma conversa (usa o índice por conversation_id). */
const SQL_PEDIDOS_CITADOS_NA_CONVERSA = `
  SELECT json_extract(content_json, '$.order_sn') FROM shopee_chat_mensagens
  WHERE conversation_id = ? AND message_type = 'order' AND json_valid(content_json)
  UNION
  SELECT json_extract(source_json, '$.order_sn') FROM shopee_chat_mensagens
  WHERE conversation_id = ? AND source_json LIKE '%order_sn%' AND json_valid(source_json)`

export interface PedidoDoComprador {
  orderKey: string
  orderId: string
  sku: string
  modelo: string
  quantidade: string
  status: string
  statusShopee: string
  destinatario: string
  dataEnvio: string
  fotoProduto: string
  atualizadoEm: number
}

/**
 * Todas as peças dos pedidos do comprador, uma linha por peça. Um pedido com várias
 * peças vira uma linha-mãe (parent_key nulo) e linhas-filhas; antes só a mãe vinha, e o
 * atendimento e a rotina achavam que o pedido tinha uma peça só. As peças de um mesmo
 * pedido ficam juntas, na ordem da planilha.
 *
 * Com `conversationId`, entram também os pedidos citados na conversa (cartão do pedido ou
 * chat aberto pela página do pedido), mesmo com outro nome na coluna E: o comprador que
 * troca o nome na Shopee não perde o vínculo com o pedido.
 */
export function pedidosDoComprador(username: string, conversationId = ''): PedidoDoComprador[] {
  const nome = username.trim().toLowerCase()
  const conversa = conversationId.trim()
  if (!nome && !conversa) return []
  const rows = db
    .prepare(
      `SELECT order_key, id, row_json, sheet_date, product_image_url, updated_at FROM (
         SELECT order_key, id, row_json, sheet_date, product_image_url, updated_at, position,
                MAX(updated_at) OVER (PARTITION BY id) AS pedido_atualizado
         FROM orders
         WHERE workbook_id = ? AND (
           (? != '' AND LOWER(TRIM(json_extract(row_json, ?))) = ?)
           OR (? != '' AND id IN (${SQL_PEDIDOS_CITADOS_NA_CONVERSA}))
         )
       )
       ORDER BY pedido_atualizado DESC, id, position, order_key LIMIT 80`,
    )
    .all(SHOPEE_WORKBOOK_ID, nome, `$[${MP_COL_USERNAME}]`, nome, conversa, conversa, conversa) as Array<{
    order_key: string
    id: string
    row_json: string
    sheet_date: string
    product_image_url: string
    updated_at: number
  }>
  return rows.map((r) => {
    let cells: unknown[] = []
    try {
      cells = JSON.parse(r.row_json) as unknown[]
    } catch {
      /* linha corrompida: devolve só o id */
    }
    const cel = (i: number) => texto(cells[i]).trim()
    return {
      orderKey: r.order_key,
      orderId: r.id || cel(MP_COL_ORDER_ID),
      sku: cel(MP_COL_PRODUCT),
      modelo: cel(MP_COL_MODEL),
      quantidade: cel(MP_COL_QTY),
      status: cel(MP_COL_INTERNAL_STATUS),
      statusShopee: cel(MP_COL_MARKETPLACE_STATUS),
      destinatario: cel(MP_COL_RECIPIENT),
      dataEnvio: r.sheet_date,
      fotoProduto: r.product_image_url,
      atualizadoEm: r.updated_at,
    }
  })
}

/* ===========================================================
   Lista e contagens
   =========================================================== */

export type FiltroEstado = 'todas' | 'nao_lidas' | 'aguardando' | 'fixadas' | 'urgentes'
export type FiltroQuem = 'todos' | 'clientes' | 'perguntando'
export type OrdemConversas = 'recentes' | 'antigas'

export interface FiltroConversas {
  estado: FiltroEstado
  quem: FiltroQuem
  busca: string
  ordem: OrdemConversas
  /** Cursor da página anterior: último last_message_at e conversation_id vistos. */
  cursorAt?: number
  cursorId?: string
  limite: number
}

export interface ConversaListada extends ConversaRow {
  pedidos: number
  em_cancelamento: number
}

/** "Aguardando": a última mensagem é do comprador e ninguém marcou como resolvida depois dela. */
const SQL_AGUARDANDO = "(c.latest_from_buyer = 1 AND c.latest_message_id != c.resolvida_message_id)"

/**
 * "Urgentes": o comprador tem pedido com solicitação de cancelamento (IN_CANCEL) e a
 * conversa não foi marcada como resolvida depois da última mensagem. Às vezes é cliente
 * que ficou sem resposta e ainda dá pra salvar o pedido. Sai quando o operador resolve
 * ou quando o pedido deixa de estar em cancelamento.
 */
const SQL_URGENTE = '(COALESCE(k.em_cancelamento, 0) > 0 AND c.latest_message_id != c.resolvida_message_id)'

function escaparLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function condicoes(f: Pick<FiltroConversas, 'estado' | 'quem' | 'busca'>): { where: string[]; params: unknown[] } {
  const where: string[] = []
  const params: unknown[] = []
  if (f.estado === 'nao_lidas') where.push('c.unread_count > 0')
  if (f.estado === 'aguardando') where.push(SQL_AGUARDANDO)
  if (f.estado === 'fixadas') where.push('c.pinned = 1')
  if (f.estado === 'urgentes') where.push(SQL_URGENTE)
  if (f.quem === 'clientes') where.push('k.username IS NOT NULL')
  if (f.quem === 'perguntando') where.push('k.username IS NULL')
  const q = f.busca.trim()
  if (q) {
    const like = `%${escaparLike(q)}%`
    const partes = ["c.to_name LIKE ? ESCAPE '\\'"]
    params.push(like)
    if (q.length >= 3) {
      // Número do pedido ou nome do destinatário (colunas A e G da planilha Shopee).
      partes.push(
        `LOWER(c.to_name) IN (
           SELECT LOWER(TRIM(json_extract(o.row_json, '$[${MP_COL_USERNAME}]'))) FROM orders o
           WHERE o.workbook_id = ? AND (o.id LIKE ? ESCAPE '\\' OR json_extract(o.row_json, '$[${MP_COL_RECIPIENT}]') LIKE ? ESCAPE '\\')
         )`,
      )
      params.push(SHOPEE_WORKBOOK_ID, like, like)
      // Texto de alguma mensagem da conversa.
      partes.push("c.conversation_id IN (SELECT m.conversation_id FROM shopee_chat_mensagens m WHERE m.text LIKE ? ESCAPE '\\')")
      params.push(like)
    }
    where.push(`(${partes.join(' OR ')})`)
  }
  return { where, params }
}

export function listarConversas(f: FiltroConversas): ConversaListada[] {
  atualizarClientes()
  const { where, params } = condicoes(f)
  const desc = f.ordem !== 'antigas'
  if (f.cursorAt != null && f.cursorId) {
    where.push(
      desc
        ? '(c.last_message_at < ? OR (c.last_message_at = ? AND c.conversation_id < ?))'
        : '(c.last_message_at > ? OR (c.last_message_at = ? AND c.conversation_id > ?))',
    )
    params.push(f.cursorAt, f.cursorAt, f.cursorId)
  }
  const limite = Math.min(Math.max(f.limite, 1), 100)
  const dir = desc ? 'DESC' : 'ASC'
  return db
    .prepare(
      `SELECT c.*, COALESCE(k.pedidos, 0) AS pedidos, COALESCE(k.em_cancelamento, 0) AS em_cancelamento
       FROM shopee_chat_conversas c
       LEFT JOIN shopee_chat_clientes k ON k.username = LOWER(c.to_name)
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY c.last_message_at ${dir}, c.conversation_id ${dir}
       LIMIT ?`,
    )
    .all(...params, limite) as ConversaListada[]
}

export interface ContagensChat {
  todas: number
  naoLidas: number
  aguardando: number
  fixadas: number
  urgentes: number
  clientes: number
  perguntando: number
}

/** Contagens dos filtros de estado, já recortadas pelo filtro de "quem" (e vice-versa). */
export function contarConversas(quem: FiltroQuem, estado: FiltroEstado): ContagensChat {
  atualizarClientes()
  const base = 'FROM shopee_chat_conversas c LEFT JOIN shopee_chat_clientes k ON k.username = LOWER(c.to_name)'
  const condQuem = quem === 'clientes' ? 'k.username IS NOT NULL' : quem === 'perguntando' ? 'k.username IS NULL' : '1=1'
  const condEstado =
    estado === 'nao_lidas'
      ? 'c.unread_count > 0'
      : estado === 'aguardando'
        ? SQL_AGUARDANDO
        : estado === 'fixadas'
          ? 'c.pinned = 1'
          : estado === 'urgentes'
            ? SQL_URGENTE
            : '1=1'
  const porEstado = db
    .prepare(
      `SELECT COUNT(*) AS todas,
              COALESCE(SUM(c.unread_count > 0), 0) AS naoLidas,
              COALESCE(SUM(${SQL_AGUARDANDO}), 0) AS aguardando,
              COALESCE(SUM(c.pinned = 1), 0) AS fixadas,
              COALESCE(SUM(${SQL_URGENTE}), 0) AS urgentes
       ${base} WHERE ${condQuem}`,
    )
    .get() as { todas: number; naoLidas: number; aguardando: number; fixadas: number; urgentes: number }
  const porQuem = db
    .prepare(
      `SELECT COALESCE(SUM(k.username IS NOT NULL), 0) AS clientes,
              COALESCE(SUM(k.username IS NULL), 0) AS perguntando
       ${base} WHERE ${condEstado}`,
    )
    .get() as { clientes: number; perguntando: number }
  return { ...porEstado, ...porQuem }
}

export function resumoDoArmazenamento(): { conversas: number; mensagens: number; maisAntiga: number; fila: number } {
  const c = db.prepare('SELECT COUNT(*) AS n, COALESCE(MIN(NULLIF(last_message_at, 0)), 0) AS antiga FROM shopee_chat_conversas').get() as {
    n: number
    antiga: number
  }
  const m = db.prepare('SELECT COUNT(*) AS n FROM shopee_chat_mensagens').get() as { n: number }
  return { conversas: c.n, mensagens: m.n, maisAntiga: c.antiga, fila: tamanhoDaFila() }
}
