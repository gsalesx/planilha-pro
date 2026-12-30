/**
 * Mensagem do pedido — abre o chat com quem comprou.
 *
 * Para cada pedido pago da Shopee, manda o cartão do pedido e, em seguida, o texto com as
 * instruções de envio das fotos. UMA vez por pedido (trava por order_sn no banco), só para
 * pedido novo, só para produto personalizado e nunca para pedido cancelado.
 *
 * Dois gatilhos, como nos pedidos e no chat:
 *   - o push de status READY_TO_SHIP (na hora) — ver shopee-push-process.ts;
 *   - uma checagem periódica que lista na Shopee os pedidos pagos recentes e trata os que
 *     ficaram sem registro (push que não chegou, servidor fora do ar, falha passageira).
 *
 * Travas de segurança, por causa do risco de a Shopee limitar ou bloquear o envio em volume:
 * chave liga/desliga (nasce DESLIGADA), limite diário, pausa automática depois de falhas
 * seguidas e um envio de cada vez.
 *
 * O disparo único de teste (shopee-auto-greet.ts) continua existindo e só age com esta chave
 * desligada.
 */
import { recordAudit, type AuditSource } from './audit.js'
import { db, nowMs } from './db.js'
import { env } from './env.js'
import {
  fetchOrderListPage,
  getOrderDetail,
  sendChatMessage,
  sendChatOrderCard,
  type ShopeeApiResponse,
} from './shopee-api.js'
import { loadShopeeAuth } from './shopee-store.js'
import { resolveFamily } from './sku-rules.js'

/** Texto aprovado pelo dono em 03/12/2026. Editável pela tela; este é o padrão. */
export const TEXTO_PADRAO_DA_MENSAGEM = [
  'Olá! 🥰 Recebemos seu pedido.',
  'Para montarmos sua arte, envie aqui no chat:',
  '',
  '📷 Até 2 fotos por peça. Pode mandar a foto original, nós fazemos o recorte.',
  '',
  '🖼️ Informe se deseja o rosto recortado ou dentro do coração.',
  '',
  '💖 Escolha até 2 emojis (ou nenhum). SE NÃO ESCOLHER, USAMOS CORAÇÃO.',
  '',
  '⚫ Escolha a cor do tecido. SE NÃO ESCOLHER, USAMOS PRETO.',
  '',
  '⚠️ Evite fotos de baixa qualidade ou com o rosto cortado.',
  '',
  '📦 Enviamos a prévia aqui no chat para você aprovar. Prazo de produção: até 10 dias úteis.',
].join('\n')

/** 0 = sem limite por dia (decisão do usuário em 03/12/2026). Dá para pôr um teto na tela. */
const LIMITE_DIARIO_PADRAO = 0
const FALHAS_PARA_PAUSAR_PADRAO = 3
const IDADE_MAX_HORAS_PADRAO = 12
const TEXTO_MAX = 2000

const HORA_MS = 60 * 60 * 1000
const DIA_MS = 24 * HORA_MS
/** Fuso da loja: America/Sao_Paulo, UTC-3 fixo (sem horário de verão). */
const FUSO_MS = 3 * HORA_MS

/** Uma chamada à Shopee que não responde nesse tempo conta como "sem resposta". */
const PRAZO_DA_CHAMADA_MS = 60 * 1000
/** Esperas entre tentativas de um mesmo pedido (só quando é certo que nada saiu em dobro). */
const ESPERAS_MS = [5 * 60 * 1000, 30 * 60 * 1000, 2 * HORA_MS]
const MAX_TENTATIVAS = ESPERAS_MS.length + 1

const CHECAGEM_MS = 3 * 60 * 1000
const POR_RODADA = 5
const PAUSA_ENTRE_ENVIOS_MS = 2500
/** Folga na janela da listagem, para relógio diferente entre a Shopee e o servidor. */
const FOLGA_DA_JANELA_MS = 10 * 60 * 1000

db.exec(`
  CREATE TABLE IF NOT EXISTS shopee_msg_pedido_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ligado INTEGER NOT NULL DEFAULT 0,
    ligado_em INTEGER NOT NULL DEFAULT 0,
    texto TEXT NOT NULL DEFAULT '',
    limite_diario INTEGER NOT NULL DEFAULT ${LIMITE_DIARIO_PADRAO},
    falhas_para_pausar INTEGER NOT NULL DEFAULT ${FALHAS_PARA_PAUSAR_PADRAO},
    idade_max_horas INTEGER NOT NULL DEFAULT ${IDADE_MAX_HORAS_PADRAO},
    falhas_seguidas INTEGER NOT NULL DEFAULT 0,
    pausado INTEGER NOT NULL DEFAULT 0,
    pausado_em INTEGER NOT NULL DEFAULT 0,
    pausado_motivo TEXT NOT NULL DEFAULT '',
    atualizado_em INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO shopee_msg_pedido_config (id) VALUES (1);

  -- Uma linha por pedido: é a trava (order_sn único) e o registro ao mesmo tempo.
  CREATE TABLE IF NOT EXISTS shopee_msg_pedido (
    order_sn TEXT PRIMARY KEY,
    estado TEXT NOT NULL,
    motivo TEXT NOT NULL DEFAULT '',
    detalhe TEXT NOT NULL DEFAULT '',
    origem TEXT NOT NULL DEFAULT '',
    buyer_user_id INTEGER NOT NULL DEFAULT 0,
    buyer_username TEXT NOT NULL DEFAULT '',
    skus TEXT NOT NULL DEFAULT '',
    pago_em INTEGER NOT NULL DEFAULT 0,
    cartao_enviado INTEGER NOT NULL DEFAULT 0,
    tentativas INTEGER NOT NULL DEFAULT 0,
    proxima_tentativa_em INTEGER NOT NULL DEFAULT 0,
    criado_em INTEGER NOT NULL,
    atualizado_em INTEGER NOT NULL,
    enviado_em INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_shopee_msg_pedido_estado ON shopee_msg_pedido (estado, atualizado_em);
  CREATE INDEX IF NOT EXISTS idx_shopee_msg_pedido_recente ON shopee_msg_pedido (atualizado_em);
`)

/* ===========================================================
   Configuração
   =========================================================== */

interface ConfigRow {
  ligado: number
  ligado_em: number
  texto: string
  limite_diario: number
  falhas_para_pausar: number
  idade_max_horas: number
  falhas_seguidas: number
  pausado: number
  pausado_em: number
  pausado_motivo: string
  atualizado_em: number
}

export interface ConfigDaMensagem {
  ligado: boolean
  ligadoEm: number
  texto: string
  textoEhPadrao: boolean
  limiteDiario: number
  falhasParaPausar: number
  idadeMaxHoras: number
  falhasSeguidas: number
  pausado: boolean
  pausadoEm: number
  pausadoMotivo: string
  atualizadoEm: number
}

function lerConfigRow(): ConfigRow {
  return db.prepare('SELECT * FROM shopee_msg_pedido_config WHERE id = 1').get() as ConfigRow
}

function textoEmUso(row: ConfigRow): string {
  return row.texto.trim() || TEXTO_PADRAO_DA_MENSAGEM
}

export function lerConfigDaMensagem(): ConfigDaMensagem {
  const r = lerConfigRow()
  return {
    ligado: r.ligado === 1,
    ligadoEm: r.ligado_em,
    texto: textoEmUso(r),
    textoEhPadrao: !r.texto.trim(),
    limiteDiario: r.limite_diario,
    falhasParaPausar: r.falhas_para_pausar,
    idadeMaxHoras: r.idade_max_horas,
    falhasSeguidas: r.falhas_seguidas,
    pausado: r.pausado === 1,
    pausadoEm: r.pausado_em,
    pausadoMotivo: r.pausado_motivo,
    atualizadoEm: r.atualizado_em,
  }
}

function inteiro(valor: unknown, min: number, max: number): number | null {
  const n = Math.round(Number(valor))
  if (!Number.isFinite(n)) return null
  return Math.min(Math.max(n, min), max)
}

export interface AjusteDaConfig {
  ligado?: unknown
  texto?: unknown
  limiteDiario?: unknown
  falhasParaPausar?: unknown
  idadeMaxHoras?: unknown
}

/** Grava o que veio da tela. Ligar marca o instante: só vale pedido pago a partir dali. */
export function salvarConfigDaMensagem(ajuste: AjusteDaConfig): ConfigDaMensagem {
  const antes = lerConfigRow()
  const agora = nowMs()
  const mudou: Record<string, unknown> = {}

  if (typeof ajuste.ligado === 'boolean' && ajuste.ligado !== (antes.ligado === 1)) {
    if (ajuste.ligado) {
      // Ligar é sempre um começo limpo: sem pausa e sem falhas contadas de antes.
      db.prepare(
        `UPDATE shopee_msg_pedido_config
         SET ligado = 1, ligado_em = ?, pausado = 0, pausado_em = 0, pausado_motivo = '', falhas_seguidas = 0
         WHERE id = 1`,
      ).run(agora)
    } else {
      db.prepare('UPDATE shopee_msg_pedido_config SET ligado = 0 WHERE id = 1').run()
    }
    mudou.ligado = ajuste.ligado
  }

  if (typeof ajuste.texto === 'string') {
    const texto = ajuste.texto.replace(/\r\n?/g, '\n').trim().slice(0, TEXTO_MAX)
    // Igual ao padrão (ou vazio) não fica gravado: assim o padrão pode evoluir no código.
    const guardar = texto === TEXTO_PADRAO_DA_MENSAGEM ? '' : texto
    if (guardar !== antes.texto) {
      db.prepare('UPDATE shopee_msg_pedido_config SET texto = ? WHERE id = 1').run(guardar)
      mudou.texto = guardar ? `personalizado (${guardar.length} caracteres)` : 'padrão'
    }
  }

  const numeros: Array<[keyof AjusteDaConfig, keyof ConfigRow, number, number]> = [
    ['limiteDiario', 'limite_diario', 0, 2000],
    ['falhasParaPausar', 'falhas_para_pausar', 1, 20],
    ['idadeMaxHoras', 'idade_max_horas', 1, 72],
  ]
  for (const [campo, coluna, min, max] of numeros) {
    if (ajuste[campo] == null) continue
    const n = inteiro(ajuste[campo], min, max)
    if (n == null || n === antes[coluna]) continue
    db.prepare(`UPDATE shopee_msg_pedido_config SET ${coluna} = ? WHERE id = 1`).run(n)
    mudou[campo] = n
  }

  if (Object.keys(mudou).length > 0) {
    db.prepare('UPDATE shopee_msg_pedido_config SET atualizado_em = ? WHERE id = 1').run(agora)
    recordAudit({ source: 'manual', event: 'msg_pedido.config', detail: mudou })
    console.log('[msg-pedido] configuração alterada', mudou)
  }
  return lerConfigDaMensagem()
}

/** Tira da pausa automática e zera a contagem de falhas seguidas. */
export function retomarMensagemDoPedido(): ConfigDaMensagem {
  db.prepare(
    `UPDATE shopee_msg_pedido_config
     SET pausado = 0, pausado_em = 0, pausado_motivo = '', falhas_seguidas = 0, atualizado_em = ?
     WHERE id = 1`,
  ).run(nowMs())
  recordAudit({ source: 'manual', event: 'msg_pedido.retomada' })
  return lerConfigDaMensagem()
}

/* ===========================================================
   Registro por pedido
   =========================================================== */

export type EstadoDoEnvio = 'processando' | 'enviado' | 'falhou' | 'pulado'
type Origem = 'push' | 'checagem' | 'manual'

interface LinhaRow {
  order_sn: string
  estado: string
  motivo: string
  detalhe: string
  origem: string
  buyer_user_id: number
  buyer_username: string
  skus: string
  pago_em: number
  cartao_enviado: number
  tentativas: number
  proxima_tentativa_em: number
  criado_em: number
  atualizado_em: number
  enviado_em: number
}

export interface RegistroDoEnvio {
  orderSn: string
  estado: EstadoDoEnvio
  motivo: string
  detalhe: string
  origem: string
  compradorId: number
  comprador: string
  skus: string
  pagoEm: number
  cartaoEnviado: boolean
  tentativas: number
  proximaTentativaEm: number
  criadoEm: number
  atualizadoEm: number
  enviadoEm: number
}

function paraRegistro(r: LinhaRow): RegistroDoEnvio {
  return {
    orderSn: r.order_sn,
    estado: (['processando', 'enviado', 'falhou', 'pulado'].includes(r.estado) ? r.estado : 'falhou') as EstadoDoEnvio,
    motivo: r.motivo,
    detalhe: r.detalhe,
    origem: r.origem,
    compradorId: r.buyer_user_id,
    comprador: r.buyer_username,
    skus: r.skus,
    pagoEm: r.pago_em,
    cartaoEnviado: r.cartao_enviado === 1,
    tentativas: r.tentativas,
    proximaTentativaEm: r.proxima_tentativa_em,
    criadoEm: r.criado_em,
    atualizadoEm: r.atualizado_em,
    enviadoEm: r.enviado_em,
  }
}

function lerLinha(orderSn: string): LinhaRow | undefined {
  return db.prepare('SELECT * FROM shopee_msg_pedido WHERE order_sn = ?').get(orderSn) as LinhaRow | undefined
}

export function lerRegistroDoPedido(orderSn: string): RegistroDoEnvio | null {
  const r = lerLinha(orderSn.trim())
  return r ? paraRegistro(r) : null
}

export function listarRegistroDeEnvios(opts: { estado?: string; limite?: number } = {}): RegistroDoEnvio[] {
  const limite = Math.min(Math.max(opts.limite ?? 100, 1), 500)
  const estado = opts.estado === 'enviado' || opts.estado === 'falhou' || opts.estado === 'pulado' ? opts.estado : ''
  const rows = (
    estado
      ? db
          .prepare('SELECT * FROM shopee_msg_pedido WHERE estado = ? ORDER BY atualizado_em DESC LIMIT ?')
          .all(estado, limite)
      : db.prepare('SELECT * FROM shopee_msg_pedido ORDER BY atualizado_em DESC LIMIT ?').all(limite)
  ) as LinhaRow[]
  return rows.map(paraRegistro)
}

type CamposDaLinha = Partial<Omit<LinhaRow, 'order_sn' | 'criado_em'>>

/** Atualiza a linha do pedido. As chaves vêm só do código (nunca de fora). */
function gravar(orderSn: string, campos: CamposDaLinha): void {
  const dados: CamposDaLinha = { ...campos, atualizado_em: nowMs() }
  const colunas = Object.keys(dados) as Array<keyof CamposDaLinha>
  const sql = `UPDATE shopee_msg_pedido SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE order_sn = ?`
  db.prepare(sql).run(...colunas.map((c) => dados[c] as string | number), orderSn)
}

function inicioDoDia(agora: number): number {
  return Math.floor((agora - FUSO_MS) / DIA_MS) * DIA_MS + FUSO_MS
}

function enviadosHoje(agora: number): number {
  const r = db
    .prepare("SELECT COUNT(*) AS n FROM shopee_msg_pedido WHERE estado = 'enviado' AND enviado_em >= ?")
    .get(inicioDoDia(agora)) as { n: number }
  return r.n
}

export interface ResumoDoDia {
  enviados: number
  falhas: number
  pulados: number
  limite: number
}

export function resumoDoDia(): ResumoDoDia {
  const agora = nowMs()
  const desde = inicioDoDia(agora)
  const linhas = db
    .prepare(
      "SELECT estado, COUNT(*) AS n FROM shopee_msg_pedido WHERE atualizado_em >= ? AND estado IN ('falhou', 'pulado') GROUP BY estado",
    )
    .all(desde) as Array<{ estado: string; n: number }>
  const por = (estado: string) => linhas.find((l) => l.estado === estado)?.n ?? 0
  return {
    enviados: enviadosHoje(agora),
    falhas: por('falhou'),
    pulados: por('pulado'),
    limite: lerConfigRow().limite_diario,
  }
}

/* ===========================================================
   Um pedido: confere, trava e envia
   =========================================================== */

function shopeePronta(): boolean {
  return Boolean(env.shopeePartnerKey && loadShopeeAuth())
}

function mensagemDeErro(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function erroDaShopee(data: ShopeeApiResponse): string | null {
  if (!data.error) return null
  return `${data.error}${data.message ? ` — ${data.message}` : ''}`
}

function comPrazo<T>(promessa: Promise<T>, etapa: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const prazo = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`sem resposta da Shopee em ${PRAZO_DA_CHAMADA_MS / 1000} s (${etapa})`)),
      PRAZO_DA_CHAMADA_MS,
    )
  })
  return Promise.race([promessa, prazo]).finally(() => clearTimeout(timer))
}

function esperar(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fonteDaAuditoria(origem: Origem): AuditSource {
  return origem === 'push' ? 'push' : origem === 'manual' ? 'manual' : 'poll'
}

interface PedidoDaShopee {
  status: string
  compradorId: number
  comprador: string
  /** Quando foi pago (ms). Sem pay_time na resposta, vale a criação do pedido. */
  pagoEm: number
  skus: string[]
  /** Pelo menos um item é de uma família de produto personalizado. */
  personalizado: boolean
}

const CAMPOS_DO_PEDIDO = 'buyer_user_id,buyer_username,item_list,order_status,create_time,pay_time'

async function buscarPedido(orderSn: string): Promise<PedidoDaShopee> {
  const data = await getOrderDetail([orderSn], CAMPOS_DO_PEDIDO)
  const erro = erroDaShopee(data)
  if (erro) throw new Error(`get_order_detail: ${erro}`)
  const corpo = (data.response != null && typeof data.response === 'object' ? data.response : data) as Record<string, unknown>
  const lista = Array.isArray(corpo.order_list) ? (corpo.order_list as Array<Record<string, unknown>>) : []
  const pedido = lista.find((o) => o.order_sn === orderSn)
  if (!pedido) throw new Error('get_order_detail: o pedido não veio na resposta')

  const itens = Array.isArray(pedido.item_list) ? (pedido.item_list as Array<Record<string, unknown>>) : []
  const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const skus: string[] = []
  let personalizado = false
  for (const item of itens) {
    const doModelo = texto(item.model_sku)
    const doItem = texto(item.item_sku)
    const sku = doModelo || doItem
    if (sku && !skus.includes(sku)) skus.push(sku)
    if (resolveFamily(doModelo) || resolveFamily(doItem)) personalizado = true
  }
  const segundos = Number(pedido.pay_time) || Number(pedido.create_time) || 0
  return {
    status: texto(pedido.order_status).toUpperCase(),
    compradorId: Number(pedido.buyer_user_id) || 0,
    comprador: texto(pedido.buyer_username),
    pagoEm: segundos * 1000,
    skus,
    personalizado,
  }
}

type Resultado = 'enviado' | 'pulado' | 'falhou' | 'ja_tratado' | 'parado'

function pular(orderSn: string, origem: Origem, motivo: string, detalhe: string, campos: CamposDaLinha): Resultado {
  gravar(orderSn, { ...campos, estado: 'pulado', motivo, detalhe: detalhe.slice(0, 500), proxima_tentativa_em: 0 })
  recordAudit({ source: fonteDaAuditoria(origem), orderSn, event: 'msg_pedido.pulada', detail: { motivo, detalhe } })
  return 'pulado'
}

/** Conta uma falha de envio; ao chegar no limite de falhas seguidas, pausa tudo. */
function contarFalhaSeguida(orderSn: string, erro: string): void {
  db.prepare('UPDATE shopee_msg_pedido_config SET falhas_seguidas = falhas_seguidas + 1 WHERE id = 1').run()
  const cfg = lerConfigRow()
  if (cfg.pausado === 1 || cfg.falhas_seguidas < cfg.falhas_para_pausar) return
  const motivo = `${cfg.falhas_seguidas} falhas seguidas. Última: ${erro}`.slice(0, 400)
  db.prepare('UPDATE shopee_msg_pedido_config SET pausado = 1, pausado_em = ?, pausado_motivo = ? WHERE id = 1').run(
    nowMs(),
    motivo,
  )
  recordAudit({ source: 'poll', orderSn, event: 'msg_pedido.pausada', level: 'error', detail: { motivo } })
  console.error('[msg-pedido] envio automático PAUSADO —', motivo)
}

function falhar(
  orderSn: string,
  origem: Origem,
  p: {
    etapa: 'consulta' | 'cartao' | 'texto'
    erro: string
    tentativas: number
    /** Só quando é certo que repetir não manda nada em dobro. */
    tentarDeNovo: boolean
    contaParaPausa: boolean
    campos: CamposDaLinha
  },
): Resultado {
  const outraVez = p.tentarDeNovo && origem !== 'manual' && p.tentativas < MAX_TENTATIVAS
  const proxima = outraVez ? nowMs() + ESPERAS_MS[Math.min(p.tentativas - 1, ESPERAS_MS.length - 1)] : 0
  gravar(orderSn, {
    ...p.campos,
    estado: 'falhou',
    motivo: p.etapa,
    detalhe: p.erro.slice(0, 500),
    proxima_tentativa_em: proxima,
  })
  recordAudit({
    source: fonteDaAuditoria(origem),
    orderSn,
    event: 'msg_pedido.falhou',
    level: 'error',
    detail: { etapa: p.etapa, erro: p.erro, tentativas: p.tentativas, tentaDeNovo: outraVez },
  })
  console.error('[msg-pedido] falha', { orderSn, etapa: p.etapa, erro: p.erro })
  if (p.contaParaPausa && origem !== 'manual') contarFalhaSeguida(orderSn, p.erro)
  return 'falhou'
}

/**
 * Trata um pedido do começo ao fim. Nunca lança. `manual` é o clique de "enviar" no registro:
 * dispensa a chave, a janela de pedido novo, a família do SKU e o limite do dia (é uma decisão
 * de quem clicou), mas continua recusando pedido cancelado.
 */
async function tratarPedido(orderSnBruto: string, origem: Origem): Promise<Resultado> {
  const orderSn = orderSnBruto.trim().split('#')[0]
  if (!orderSn) return 'parado'
  const manual = origem === 'manual'
  const cfg = lerConfigRow()
  if (!shopeePronta()) return 'parado'
  if (!manual && (cfg.ligado !== 1 || cfg.pausado === 1)) return 'parado'

  // Trava: quem insere (ou retoma) a linha é o único que segue. Aguenta push repetido,
  // dois pushes juntos e reinício — a linha fica no banco.
  const agora = nowMs()
  const anterior = lerLinha(orderSn)
  if (!anterior) {
    if (manual) return 'parado'
    const r = db
      .prepare(
        "INSERT OR IGNORE INTO shopee_msg_pedido (order_sn, estado, origem, criado_em, atualizado_em) VALUES (?, 'processando', ?, ?, ?)",
      )
      .run(orderSn, origem, agora, agora)
    if (r.changes !== 1) return 'ja_tratado'
  } else {
    const retomavel = manual
      ? anterior.estado === 'falhou' || anterior.estado === 'pulado'
      : anterior.estado === 'falhou' && anterior.proxima_tentativa_em > 0 && anterior.proxima_tentativa_em <= agora
    if (!retomavel) return 'ja_tratado'
    const r = db
      .prepare(
        "UPDATE shopee_msg_pedido SET estado = 'processando', origem = ?, atualizado_em = ? WHERE order_sn = ? AND estado = ?",
      )
      .run(origem, agora, orderSn, anterior.estado)
    if (r.changes !== 1) return 'ja_tratado'
  }
  const tentativas = (anterior?.tentativas ?? 0) + 1
  let cartaoEnviado = anterior?.cartao_enviado === 1

  try {
    let pedido: PedidoDaShopee
    try {
      pedido = await comPrazo(buscarPedido(orderSn), 'consulta do pedido')
    } catch (error) {
      // Nada foi enviado ainda: pode tentar de novo, e não é sinal de bloqueio do chat.
      return falhar(orderSn, origem, {
        etapa: 'consulta',
        erro: mensagemDeErro(error),
        tentativas,
        tentarDeNovo: true,
        contaParaPausa: false,
        campos: { tentativas },
      })
    }
    const campos: CamposDaLinha = {
      tentativas,
      buyer_user_id: pedido.compradorId,
      buyer_username: pedido.comprador,
      skus: pedido.skus.join(' | '),
      pago_em: pedido.pagoEm,
    }

    if (pedido.status === 'CANCELLED' || pedido.status === 'IN_CANCEL') {
      return pular(orderSn, origem, 'cancelado', `Status na Shopee: ${pedido.status}`, campos)
    }
    if (pedido.status !== 'READY_TO_SHIP' && pedido.status !== 'PROCESSED') {
      return pular(orderSn, origem, 'status', `Status na Shopee: ${pedido.status || 'desconhecido'}`, campos)
    }
    if (!manual) {
      if (!pedido.pagoEm || pedido.pagoEm < cfg.ligado_em) {
        return pular(orderSn, origem, 'antigo', 'Pago antes de a chave ser ligada', campos)
      }
      if (agora - pedido.pagoEm > cfg.idade_max_horas * HORA_MS) {
        return pular(orderSn, origem, 'antigo', `Pago há mais de ${cfg.idade_max_horas} h`, campos)
      }
      if (!pedido.personalizado) {
        return pular(orderSn, origem, 'sem_familia', pedido.skus.join(' | ') || 'Pedido sem SKU', campos)
      }
      if (cfg.limite_diario > 0 && enviadosHoje(agora) >= cfg.limite_diario) {
        return pular(orderSn, origem, 'limite', `Limite de ${cfg.limite_diario} por dia atingido`, campos)
      }
    }
    if (!pedido.compradorId) {
      return falhar(orderSn, origem, {
        etapa: 'consulta',
        erro: 'A Shopee não informou o comprador do pedido',
        tentativas,
        tentarDeNovo: false,
        contaParaPausa: false,
        campos,
      })
    }

    // Cartão do pedido primeiro: sem ele a Shopee recusa a 1ª mensagem pela API
    // (first_chat_without_order_info). Numa nova tentativa, o cartão que já saiu não repete.
    if (!cartaoEnviado) {
      let resposta: ShopeeApiResponse
      try {
        resposta = await comPrazo(sendChatOrderCard({ toId: pedido.compradorId, orderSn }), 'cartão do pedido')
      } catch (error) {
        // Sem resposta clara. Repetir o cartão, no pior caso, mostra o mesmo cartão duas vezes.
        return falhar(orderSn, origem, {
          etapa: 'cartao',
          erro: mensagemDeErro(error),
          tentativas,
          tentarDeNovo: true,
          contaParaPausa: true,
          campos,
        })
      }
      const erro = erroDaShopee(resposta)
      if (erro) {
        return falhar(orderSn, origem, { etapa: 'cartao', erro, tentativas, tentarDeNovo: true, contaParaPausa: true, campos })
      }
      cartaoEnviado = true
      gravar(orderSn, { ...campos, cartao_enviado: 1 })
    }

    let resposta: ShopeeApiResponse
    try {
      resposta = await comPrazo(sendChatMessage({ toId: pedido.compradorId, text: textoEmUso(cfg) }), 'texto')
    } catch (error) {
      // Sem resposta clara: o texto pode ter saído. Não repete sozinho, para não mandar em dobro.
      return falhar(orderSn, origem, {
        etapa: 'texto',
        erro: `${mensagemDeErro(error)} — confira a conversa antes de enviar de novo`,
        tentativas,
        tentarDeNovo: false,
        contaParaPausa: true,
        campos,
      })
    }
    const erro = erroDaShopee(resposta)
    if (erro) {
      return falhar(orderSn, origem, { etapa: 'texto', erro, tentativas, tentarDeNovo: true, contaParaPausa: true, campos })
    }

    const enviadoEm = nowMs()
    gravar(orderSn, {
      ...campos,
      estado: 'enviado',
      motivo: '',
      detalhe: '',
      cartao_enviado: 1,
      proxima_tentativa_em: 0,
      enviado_em: enviadoEm,
    })
    db.prepare('UPDATE shopee_msg_pedido_config SET falhas_seguidas = 0 WHERE id = 1').run()
    recordAudit({
      source: fonteDaAuditoria(origem),
      orderSn,
      event: 'msg_pedido.enviada',
      detail: { comprador: pedido.comprador, origem, tentativas },
    })
    console.log('[msg-pedido] enviada', { orderSn, comprador: pedido.comprador, origem })
    return 'enviado'
  } catch (error) {
    // Erro que não era esperado (banco, bug): a linha não pode ficar presa em "processando".
    return falhar(orderSn, origem, {
      etapa: cartaoEnviado ? 'texto' : 'consulta',
      erro: `erro interno: ${mensagemDeErro(error)}`,
      tentativas,
      tentarDeNovo: false,
      contaParaPausa: false,
      campos: { tentativas },
    })
  }
}

/** Um envio de cada vez: o limite do dia e a pausa valem sem corrida, e a Shopee não leva rajada. */
let fila: Promise<unknown> = Promise.resolve()

function naFila(orderSn: string, origem: Origem): Promise<Resultado> {
  const vez = fila.then(() => tratarPedido(orderSn, origem))
  fila = vez.catch(() => undefined)
  return vez
}

/* ===========================================================
   Gatilhos
   =========================================================== */

/**
 * Gatilho do push de status. Devolve true quando a chave está ligada — aí o disparo único de
 * teste (shopee-auto-greet.ts) não age. Não espera o envio: o push segue o caminho dele.
 */
export function mensagemDoPedidoNoPush(orderSn: string, status: string): boolean {
  const cfg = lerConfigRow()
  if (cfg.ligado !== 1) return false
  if (status.trim().toUpperCase() === 'READY_TO_SHIP' && orderSn.trim()) {
    void naFila(orderSn, 'push').catch((e) => console.error('[msg-pedido] push', mensagemDeErro(e)))
  }
  return true
}

/** Envio pedido por uma pessoa, a partir de uma linha do registro que falhou ou foi pulada. */
export async function enviarMensagemDoPedidoManual(orderSn: string): Promise<{ resultado: Resultado; registro: RegistroDoEnvio | null }> {
  const resultado = await naFila(orderSn, 'manual')
  return { resultado, registro: lerRegistroDoPedido(orderSn.trim().split('#')[0]) }
}

async function listarPagosRecentes(desdeMs: number, ateMs: number): Promise<string[]> {
  const sns = new Set<string>()
  let cursor = ''
  for (let pagina = 0; pagina < 5; pagina++) {
    const p = await fetchOrderListPage({
      timeFrom: Math.floor(desdeMs / 1000),
      timeTo: Math.floor(ateMs / 1000),
      orderStatus: 'READY_TO_SHIP',
      pageSize: 100,
      cursor: cursor || undefined,
      // Por atualização, não por criação: pega o pedido criado antes e pago dentro da janela.
      timeRangeField: 'update_time',
    })
    for (const sn of p.orderSnList) sns.add(sn)
    if (!p.more || !p.nextCursor) break
    cursor = p.nextCursor
  }
  return [...sns]
}

export interface ResumoDaChecagem {
  listados: number
  semRegistro: number
  enviados: number
  pulados: number
  falhas: number
  parado?: string
  emAndamento?: boolean
}

const andamento = { ultimaChecagemEm: 0, ultimoErro: '', ultimoErroEm: 0 }
let checando = false

/**
 * Checagem periódica: pedidos pagos recentes sem registro de envio, mais as falhas com nova
 * tentativa marcada. Poucos por rodada, com pausa entre um e outro.
 */
export async function checarPedidosRecentes(): Promise<ResumoDaChecagem> {
  const resumo: ResumoDaChecagem = { listados: 0, semRegistro: 0, enviados: 0, pulados: 0, falhas: 0 }
  if (checando) return { ...resumo, emAndamento: true }
  const cfg = lerConfigRow()
  if (cfg.ligado !== 1) return { ...resumo, parado: 'chave desligada' }
  if (cfg.pausado === 1) return { ...resumo, parado: 'em pausa' }
  if (!shopeePronta()) return { ...resumo, parado: 'Shopee não conectada' }

  checando = true
  try {
    const agora = nowMs()
    const desde = Math.max(cfg.ligado_em, agora - cfg.idade_max_horas * HORA_MS) - FOLGA_DA_JANELA_MS
    const pagos = await listarPagosRecentes(desde, agora)
    const semRegistro = pagos.filter((sn) => !lerLinha(sn))
    const retentar = (
      db
        .prepare(
          "SELECT order_sn FROM shopee_msg_pedido WHERE estado = 'falhou' AND proxima_tentativa_em > 0 AND proxima_tentativa_em <= ? ORDER BY proxima_tentativa_em LIMIT ?",
        )
        .all(agora, POR_RODADA) as Array<{ order_sn: string }>
    ).map((r) => r.order_sn)
    resumo.listados = pagos.length
    resumo.semRegistro = semRegistro.length

    const rodada = [...new Set([...retentar, ...semRegistro])].slice(0, POR_RODADA)
    for (const [i, sn] of rodada.entries()) {
      if (i > 0) await esperar(PAUSA_ENTRE_ENVIOS_MS)
      const r = await naFila(sn, 'checagem')
      if (r === 'parado') break // desligaram ou pausou no meio da rodada
      if (r === 'enviado') resumo.enviados++
      else if (r === 'pulado') resumo.pulados++
      else if (r === 'falhou') resumo.falhas++
    }
    andamento.ultimaChecagemEm = nowMs()
    andamento.ultimoErro = ''
    if (rodada.length > 0) {
      recordAudit({ source: 'poll', event: 'msg_pedido.checagem', detail: resumo })
    }
    return resumo
  } catch (error) {
    andamento.ultimoErro = mensagemDeErro(error)
    andamento.ultimoErroEm = nowMs()
    recordAudit({ source: 'poll', event: 'msg_pedido.checagem_falhou', level: 'warn', detail: { erro: andamento.ultimoErro } })
    throw error
  } finally {
    checando = false
  }
}

export function andamentoDaChecagem(): { ultimaChecagemEm: number; ultimoErro: string; ultimoErroEm: number; intervaloMs: number } {
  return { ...andamento, intervaloMs: CHECAGEM_MS }
}

let iniciada = false

/** Liga a checagem periódica. Chamar uma vez na subida do servidor. */
export function iniciarMensagemDoPedido(): void {
  if (iniciada) return
  iniciada = true
  // Linha em "processando" na subida é de um envio cortado pelo reinício: não dá pra saber o
  // que chegou a sair, então não repete sozinho — fica como falha para alguém conferir.
  const sobras = db
    .prepare(
      `UPDATE shopee_msg_pedido
       SET estado = 'falhou', motivo = 'interrompido', proxima_tentativa_em = 0, atualizado_em = ?,
           detalhe = 'O servidor reiniciou no meio do envio. Confira a conversa antes de enviar de novo.'
       WHERE estado = 'processando'`,
    )
    .run(nowMs())
  if (sobras.changes > 0) {
    recordAudit({ source: 'boot', event: 'msg_pedido.interrompidas', level: 'warn', detail: { pedidos: sobras.changes } })
  }
  const rodar = () => void checarPedidosRecentes().catch((e) => console.warn('[msg-pedido] checagem falhou —', mensagemDeErro(e)))
  setInterval(rodar, CHECAGEM_MS)
  setTimeout(rodar, 45 * 1000)
}
