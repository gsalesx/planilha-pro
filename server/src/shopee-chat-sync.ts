/**
 * Atendimento — sincronização do chat da Shopee com o banco (shopee-chat-store.ts).
 *
 * Mesmo desenho dos pedidos: o webhook grava na hora e uma checagem periódica confere com
 * a Shopee o que ficou de fora.
 *
 *  - Webhook (code 10): só traz mensagem do COMPRADOR (conferido em produção: nenhuma da
 *    loja em 7 dias). Grava a mensagem e agenda a conversa pra uma conferência em seguida.
 *  - Passada rápida (1 min): lista as conversas da mais nova pra mais velha e para na
 *    primeira página sem novidade. Pega resposta da loja, resposta automática e push perdido.
 *  - Fila de mensagens (10 s): baixa as mensagens das conversas marcadas, até a página que
 *    não traz nada novo.
 *  - Passada funda (10 min): lista inteira das não lidas e das fixadas, pra acertar o que foi
 *    lido ou fixado direto no app da Shopee (isso não muda a ordem da lista).
 *  - Histórico: na primeira subida, volta HISTORICO_DIAS dias de conversas. Mais antigo que
 *    isso entra sob demanda (botão na tela).
 */
import { newRunId, recordAudit } from './audit.js'
import { nowMs } from './db.js'
import { env } from './env.js'
import { assertShopeeOk, getConversationList, getMessageList, type ShopeeApiResponse } from './shopee-api.js'
import {
  adiarSincronizacao,
  aplicarMensagemNaConversa,
  carimboParaMs,
  compararIds,
  concluirSincronizacao,
  conversasNaFila,
  gravarConversaDaLista,
  gravarEstado,
  gravarMensagem,
  lerConversa,
  lerEstado,
  marcarHistoricoCompleto,
  marcarParaSincronizar,
  mensagemMaisAntiga,
  reconciliarFixadas,
  reconciliarNaoLidas,
  tamanhoDaFila,
  type MensagemGravada,
} from './shopee-chat-store.js'
import { loadShopeeAuth } from './shopee-store.js'

/** Quantos dias de conversas a primeira carga traz. */
export const HISTORICO_DIAS = 30

const PAUSA_ENTRE_CHAMADAS_MS = 150
const DIA_MS = 24 * 60 * 60 * 1000

const pausa = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function objeto(valor: unknown): Record<string, unknown> {
  return valor && typeof valor === 'object' && !Array.isArray(valor) ? (valor as Record<string, unknown>) : {}
}

function shopeePronta(): boolean {
  return Boolean(env.shopeePartnerKey && loadShopeeAuth())
}

function idDaLoja(): number {
  return loadShopeeAuth()?.shopId ?? 0
}

function mensagemDeErro(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A Shopee pediu pra ir mais devagar: a rodada para e volta no próximo ciclo. */
function ehLimiteDeChamadas(msg: string): boolean {
  return /rate|limit|frequent|too many/i.test(msg)
}

/* ===========================================================
   Estado pra tela
   =========================================================== */

interface EstadoSync {
  ultimaRapidaEm: number
  ultimaFundaEm: number
  ultimoErro: string
  ultimoErroEm: number
  historicoConcluido: boolean
  historicoAteMs: number
}

const estado: EstadoSync = {
  ultimaRapidaEm: 0,
  ultimaFundaEm: 0,
  ultimoErro: '',
  ultimoErroEm: 0,
  historicoConcluido: lerEstado('historico_concluido') === '1',
  historicoAteMs: Number(lerEstado('historico_ate_ms')) || 0,
}

export function estadoDaSincronizacao(): EstadoSync & { fila: number; pronta: boolean } {
  return { ...estado, fila: tamanhoDaFila(), pronta: shopeePronta() }
}

function anotarErro(onde: string, error: unknown): void {
  const msg = mensagemDeErro(error)
  estado.ultimoErro = `${onde}: ${msg}`
  estado.ultimoErroEm = nowMs()
  console.warn(`[chat-sync] ${onde}:`, msg)
}

/* ===========================================================
   Lista de conversas
   =========================================================== */

interface PaginaDeConversas {
  linhas: Array<Record<string, unknown>>
  proximo: string | null
  mais: boolean
}

/** Uma página de get_conversation_list; `direction=older` começa na conversa mais nova. */
async function paginaDeConversas(tipo: 'all' | 'unread' | 'pinned', cursor?: string | null): Promise<PaginaDeConversas> {
  const data = await getConversationList({
    direction: 'older',
    type: tipo,
    pageSize: 50,
    nextTimestampNano: cursor || undefined,
  })
  const body = assertShopeeOk(data as ShopeeApiResponse<Record<string, unknown>>, 'get_conversation_list')
  const linhas = Array.isArray(body.conversations) ? (body.conversations as Array<Record<string, unknown>>) : []
  const pagina = objeto(body.page_result)
  const proximo = String(objeto(pagina.next_cursor).next_message_time_nano ?? '').trim()
  return { linhas, proximo: /^\d+$/.test(proximo) && proximo !== '0' ? proximo : null, mais: pagina.more === true }
}

export interface ResumoLista {
  paginas: number
  novas: number
  mudaram: number
  completa: boolean
}

/**
 * Passada pela lista geral, da mais nova pra mais velha. Com `pararSemNovidade`, para na
 * primeira página em que nada mudou: toda conversa com mensagem nova sobe pro topo, então
 * abaixo de uma página intacta não há novidade.
 */
export async function sincronizarRecentes(opts: { maxPaginas: number; pararSemNovidade: boolean }): Promise<ResumoLista> {
  const resumo: ResumoLista = { paginas: 0, novas: 0, mudaram: 0, completa: false }
  let cursor: string | null = null
  while (resumo.paginas < opts.maxPaginas) {
    const p = await paginaDeConversas('all', cursor)
    resumo.paginas++
    let alteradas = 0
    for (const linha of p.linhas) {
      const r = gravarConversaDaLista(linha)
      if (r === 'nova') {
        resumo.novas++
        alteradas++
      } else if (r === 'mudou') {
        resumo.mudaram++
        alteradas++
      }
    }
    if (p.linhas.length === 0 || !p.mais || !p.proximo) {
      resumo.completa = true
      break
    }
    if (opts.pararSemNovidade && alteradas === 0) {
      resumo.completa = true
      break
    }
    cursor = p.proximo
    await pausa(PAUSA_ENTRE_CHAMADAS_MS)
  }
  return resumo
}

/** Lista inteira de um tipo (não lidas ou fixadas). `completa=false` se bateu no teto de páginas. */
async function listarTipoInteiro(tipo: 'unread' | 'pinned', maxPaginas: number): Promise<{ ids: Set<string>; paginas: number; completa: boolean }> {
  const ids = new Set<string>()
  let cursor: string | null = null
  let paginas = 0
  let completa = false
  while (paginas < maxPaginas) {
    const p = await paginaDeConversas(tipo, cursor)
    paginas++
    let novosNaPagina = 0
    for (const linha of p.linhas) {
      const id = String(linha.conversation_id ?? '').trim()
      if (!id || ids.has(id)) continue
      ids.add(id)
      novosNaPagina++
      gravarConversaDaLista(linha)
    }
    if (p.linhas.length === 0 || !p.mais || !p.proximo || novosNaPagina === 0) {
      completa = true
      break
    }
    cursor = p.proximo
    await pausa(PAUSA_ENTRE_CHAMADAS_MS)
  }
  return { ids, paginas, completa }
}

/**
 * Acerta não lidas e fixadas com a Shopee. Só zera o que sumiu da lista quando a lista veio
 * inteira — com lista cortada, zerar marcaria como lida conversa que ninguém leu.
 */
export async function sincronizarEstados(): Promise<{ naoLidas: number; zeradas: number; fixadas: number; soltas: number }> {
  const iniciadaEm = nowMs()
  const naoLidas = await listarTipoInteiro('unread', 60)
  const zeradas = naoLidas.completa ? reconciliarNaoLidas(naoLidas.ids, iniciadaEm) : 0
  const fixadas = await listarTipoInteiro('pinned', 10)
  const soltas = fixadas.completa ? reconciliarFixadas(fixadas.ids) : 0
  return { naoLidas: naoLidas.ids.size, zeradas, fixadas: fixadas.ids.size, soltas }
}

/* ===========================================================
   Mensagens de uma conversa
   =========================================================== */

export interface ResumoMensagens {
  paginas: number
  novas: number
  chegouAoFim: boolean
}

/**
 * Baixa mensagens de uma conversa, da mais nova pra mais velha (ou a partir de `aPartirDe`,
 * pra carregar histórico antigo). Sem `ateOFim`, para na primeira página sem mensagem nova:
 * dali pra trás já está guardado.
 */
export async function baixarMensagens(
  conversationId: string,
  opts: { maxPaginas: number; ateOFim?: boolean; aPartirDe?: string } = { maxPaginas: 6 },
): Promise<ResumoMensagens> {
  const iniciadaEm = nowMs()
  const shopId = idDaLoja()
  const resumo: ResumoMensagens = { paginas: 0, novas: 0, chegouAoFim: false }
  // Na primeira vez a conversa é baixada mesmo que as mensagens do topo já tenham chegado
  // pelo webhook: o que está guardado ali é só o que o comprador escreveu.
  const jaBaixadaAntes = (lerConversa(conversationId)?.mensagens_sincronizadas_em ?? 0) > 0
  let offset = opts.aPartirDe ?? ''
  let maisNova: MensagemGravada | null = null
  while (resumo.paginas < opts.maxPaginas) {
    const data = await getMessageList({ conversationId, pageSize: 50, offset })
    const body = assertShopeeOk(data as ShopeeApiResponse<Record<string, unknown>>, 'get_message')
    const lista = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
    resumo.paginas++
    let novasNaPagina = 0
    // A página vem da mais nova pra mais velha: a última linha é a mais antiga dela.
    let maisAntigaJaGuardada = false
    for (const m of lista) {
      const g = gravarMensagem({ ...m, conversation_id: m.conversation_id ?? conversationId }, shopId, 'sync')
      if (!g) continue
      if (g.nova) novasNaPagina++
      maisAntigaJaGuardada = !g.nova
      if (!maisNova || compararIds(g.id, maisNova.id) > 0) maisNova = g
    }
    resumo.novas += novasNaPagina
    const proximo = String(objeto(body.page_result).next_offset ?? '').trim()
    if (lista.length === 0 || !proximo || proximo === '0') {
      resumo.chegouAoFim = true
      break
    }
    // Chegou numa mensagem que já estava guardada: os buracos desta página foram
    // preenchidos e, dali pra trás, a conversa já foi baixada antes.
    if (!opts.ateOFim && jaBaixadaAntes && maisAntigaJaGuardada) break
    offset = proximo
    await pausa(PAUSA_ENTRE_CHAMADAS_MS)
  }
  if (opts.aPartirDe) {
    // Carga de histórico antigo: não mexe na fila, que é sobre as mensagens novas.
    if (resumo.chegouAoFim) marcarHistoricoCompleto(conversationId)
  } else {
    if (maisNova) aplicarMensagemNaConversa(maisNova)
    concluirSincronizacao(conversationId, iniciadaEm, resumo.chegouAoFim)
  }
  return resumo
}

/** Histórico mais antigo que o que já está guardado (o operador rolou a conversa pra cima). */
export async function carregarMensagensAntigas(conversationId: string): Promise<ResumoMensagens> {
  const maisAntiga = mensagemMaisAntiga(conversationId)
  if (!maisAntiga) return baixarMensagens(conversationId, { maxPaginas: 4, ateOFim: true })
  return baixarMensagens(conversationId, { maxPaginas: 4, ateOFim: true, aPartirDe: maisAntiga })
}

let filaOcupada = false

/** Baixa as mensagens das conversas marcadas (não lidas primeiro, depois as mais recentes). */
export async function processarFila(max: number): Promise<number> {
  if (filaOcupada || !shopeePronta()) return 0
  filaOcupada = true
  let feitas = 0
  try {
    for (const conv of conversasNaFila(max)) {
      try {
        await baixarMensagens(conv.conversation_id, { maxPaginas: 6 })
        feitas++
      } catch (error) {
        const msg = mensagemDeErro(error)
        adiarSincronizacao(conv.conversation_id, 5 * 60 * 1000)
        anotarErro(`mensagens da conversa ${conv.conversation_id}`, error)
        if (ehLimiteDeChamadas(msg)) break
      }
      await pausa(PAUSA_ENTRE_CHAMADAS_MS)
    }
  } finally {
    filaOcupada = false
  }
  return feitas
}

/* ===========================================================
   Webhook
   =========================================================== */

/**
 * Push code 10 (webchat). `type=message`: mensagem nova do comprador — grava e agenda a
 * conferência da conversa pra daqui a pouco (pega a resposta automática e o que vier junto).
 * `type=notification` (mark_as_replied): algo mudou na conversa do lado da loja — confere logo.
 */
export function receberPushWebchat(data: unknown): 'mensagem' | 'notificacao' | 'ignorado' {
  const envelope = objeto(data)
  const tipo = String(envelope.type ?? '')
  const conteudo = objeto(envelope.content)
  if (tipo === 'message') {
    const shopId = idDaLoja() || Number(conteudo.shop_id) || 0
    const gravada = gravarMensagem(conteudo, shopId, 'push')
    if (!gravada) return 'ignorado'
    const compradorId = gravada.fromBuyer ? Number(conteudo.from_id) || 0 : Number(conteudo.to_id) || 0
    const compradorNome = String((gravada.fromBuyer ? conteudo.from_user_name : conteudo.to_user_name) ?? '').trim()
    aplicarMensagemNaConversa(gravada, { compradorId, compradorNome, contarNaoLida: true })
    marcarParaSincronizar(gravada.conversationId, 45 * 1000)
    return 'mensagem'
  }
  if (tipo === 'notification') {
    const conversationId = String(conteudo.conversation_id ?? '').trim()
    if (!/^\d+$/.test(conversationId) || !lerConversa(conversationId)) return 'ignorado'
    marcarParaSincronizar(conversationId, 5 * 1000)
    return 'notificacao'
  }
  return 'ignorado'
}

/* ===========================================================
   Histórico (primeira carga e "buscar mais antigas")
   =========================================================== */

/**
 * Anda `paginas` páginas pra trás a partir de onde a carga parou. Devolve o carimbo da
 * conversa mais velha alcançada e se a lista da Shopee acabou.
 */
export async function avancarHistorico(paginas: number): Promise<{ paginas: number; novas: number; ateMs: number; acabou: boolean }> {
  let cursor: string | null = lerEstado('historico_cursor') || null
  let feitas = 0
  let novas = 0
  let ateMs = estado.historicoAteMs
  let acabou = false
  while (feitas < paginas) {
    const p = await paginaDeConversas('all', cursor)
    feitas++
    for (const linha of p.linhas) {
      if (gravarConversaDaLista(linha) === 'nova') novas++
      const quando = carimboParaMs(linha.last_message_timestamp)
      if (quando > 0 && (ateMs === 0 || quando < ateMs)) ateMs = quando
    }
    if (p.linhas.length === 0 || !p.mais || !p.proximo) {
      acabou = true
      break
    }
    cursor = p.proximo
    gravarEstado('historico_cursor', cursor)
    await pausa(PAUSA_ENTRE_CHAMADAS_MS)
  }
  estado.historicoAteMs = ateMs
  gravarEstado('historico_ate_ms', String(ateMs))
  return { paginas: feitas, novas, ateMs, acabou }
}

async function tickHistorico(): Promise<void> {
  if (estado.historicoConcluido || !shopeePronta()) return
  const r = await avancarHistorico(10)
  const alvo = nowMs() - HISTORICO_DIAS * DIA_MS
  if (r.acabou || (r.ateMs > 0 && r.ateMs <= alvo)) {
    estado.historicoConcluido = true
    gravarEstado('historico_concluido', '1')
    recordAudit({
      source: 'poll',
      event: 'chat.historico_concluido',
      detail: { dias: HISTORICO_DIAS, ate: new Date(r.ateMs || nowMs()).toISOString(), listaAcabou: r.acabou },
    })
    console.log('[chat-sync] carga inicial de conversas concluída', { ate: new Date(r.ateMs || nowMs()).toISOString() })
  }
}

/* ===========================================================
   Agenda
   =========================================================== */

const RAPIDA_MS = 60 * 1000
const FILA_MS = 10 * 1000
const FUNDA_MS = 10 * 60 * 1000
const HISTORICO_MS = 20 * 1000
const FILA_POR_RODADA = 12

let rapidaOcupada = false
let fundaOcupada = false
let historicoOcupado = false

async function tickRapido(): Promise<void> {
  if (rapidaOcupada || !shopeePronta()) return
  rapidaOcupada = true
  try {
    await sincronizarRecentes({ maxPaginas: 10, pararSemNovidade: true })
    estado.ultimaRapidaEm = nowMs()
  } catch (error) {
    anotarErro('passada rápida', error)
  } finally {
    rapidaOcupada = false
  }
}

async function tickFundo(): Promise<void> {
  if (fundaOcupada || !shopeePronta()) return
  fundaOcupada = true
  const runId = newRunId('chat')
  const t0 = nowMs()
  try {
    const estados = await sincronizarEstados()
    estado.ultimaFundaEm = nowMs()
    // Sempre registra, como o poll de pedidos: silêncio não pode ser "o cron parou".
    recordAudit({
      source: 'poll',
      runId,
      event: 'chat.conferencia',
      detail: { ...estados, fila: tamanhoDaFila(), duracaoMs: nowMs() - t0 },
    })
  } catch (error) {
    anotarErro('passada funda', error)
    recordAudit({
      source: 'poll',
      runId,
      event: 'chat.conferencia_falhou',
      level: 'error',
      detail: { erro: mensagemDeErro(error), duracaoMs: nowMs() - t0 },
    })
  } finally {
    fundaOcupada = false
  }
}

/** Conferência pedida pela tela (botão "Atualizar agora"). */
export async function sincronizarAgora(): Promise<{ lista: ResumoLista; estados: Awaited<ReturnType<typeof sincronizarEstados>> }> {
  const lista = await sincronizarRecentes({ maxPaginas: 10, pararSemNovidade: true })
  estado.ultimaRapidaEm = nowMs()
  const estados = await sincronizarEstados()
  estado.ultimaFundaEm = nowMs()
  return { lista, estados }
}

let iniciada = false

/** Liga os ciclos. Chamar uma vez na subida do servidor. */
export function iniciarSincronizacaoChat(): void {
  if (iniciada) return
  iniciada = true
  setInterval(() => void tickRapido(), RAPIDA_MS)
  setInterval(() => void processarFila(FILA_POR_RODADA).catch((e) => anotarErro('fila', e)), FILA_MS)
  setInterval(() => void tickFundo(), FUNDA_MS)
  setInterval(() => {
    if (historicoOcupado) return
    historicoOcupado = true
    void tickHistorico()
      .catch((e) => anotarErro('histórico', e))
      .finally(() => {
        historicoOcupado = false
      })
  }, HISTORICO_MS)
  // Primeira rodada logo depois da subida, sem esperar o intervalo.
  setTimeout(() => void tickRapido(), 20 * 1000)
  setTimeout(() => void tickFundo(), 60 * 1000)
}
