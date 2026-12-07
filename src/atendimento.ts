/**
 * Atendimento — webchat próprio do chat da Shopee (atendimento.html).
 *
 * Três colunas: lista de conversas (com filtros), a conversa aberta e os pedidos do
 * comprador na planilha. Tudo que aparece vem do banco da planilha (rotas /api/atendimento);
 * o servidor é quem conversa com a Shopee (webhook + conferência periódica). A tela pergunta
 * de 5 em 5 s se algo mudou ("pulso") e só então recarrega.
 */
import './style.css'
import './atendimento.css'

import { AuthRequiredError, checkAuth, isIaSession, isReviewSession, login } from './api'
import { api, esc, post } from './atendimento-base'
import {
  abrirMensagemDoPedido,
  seloDaMensagemDoPedido,
  type ResumoDaMensagemDoPedido,
} from './atendimento-mensagem-pedido'
import { openImageLightbox } from './lightbox'
import { acompanharTecladoVirtual } from './viewport-movel'

acompanharTecladoVirtual()

/* ===========================================================
   Tipos (espelham conversaParaTela / mensagemParaTela do servidor)
   =========================================================== */

type FiltroEstado = 'todas' | 'nao_lidas' | 'aguardando' | 'fixadas' | 'urgentes'
type FiltroQuem = 'todos' | 'clientes' | 'perguntando'
type Ordem = 'recentes' | 'antigas'

interface Conversa {
  id: string
  compradorId: number
  nome: string
  avatar: string
  naoLidas: number
  fixada: boolean
  aguardando: boolean
  resolvida: boolean
  /** Comprador com pedido em solicitação de cancelamento e conversa não resolvida. */
  urgente: boolean
  pedidos: number
  ultima: { id: string; tipo: string; texto: string; doComprador: boolean; em: number }
  sincronizada: boolean
  historicoCompleto: boolean
}

interface Citada {
  id: string
  texto: string
  imagem: string | null
  doComprador: boolean
}

interface Mensagem {
  id: string
  doComprador: boolean
  tipo: string
  texto: string
  em: number
  status: string
  automatica: boolean
  imagem: string | null
  video: string | null
  pedido: string
  origemPedido: string
  produto: { itemId: string; shopId: string; nome: string; thumb: string } | null
  citada: Citada | null
}

interface Pedido {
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

interface Contagens {
  todas: number
  naoLidas: number
  aguardando: number
  fixadas: number
  urgentes: number
  clientes: number
  perguntando: number
}

interface Cursor {
  cursorAt: number
  cursorId: string
}

interface RespostaLista {
  versao: number
  conversas: Conversa[]
  proximo: Cursor | null
  contagens: Contagens
}

interface RespostaPulso {
  versao: number
  agora: number
  contagens: Contagens
  sync: {
    ultimaRapidaEm: number
    ultimaFundaEm: number
    ultimoErro: string
    ultimoErroEm: number
    historicoConcluido: boolean
    historicoAteMs: number
    fila: number
    pronta: boolean
  }
  armazenado: { conversas: number; mensagens: number; maisAntiga: number; fila: number }
  mensagemPedido?: ResumoDaMensagemDoPedido
}

interface RespostaMensagens {
  versao: number
  mensagens: Mensagem[]
  temMaisAqui: boolean
  temMaisNaShopee: boolean
  sincronizada: boolean
}

interface RespostaDetalhe {
  conversa: Conversa
  pedidos: Pedido[]
}

/* ===========================================================
   Utilidades
   =========================================================== */

function pegar<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

const DIA_MS = 24 * 60 * 60 * 1000
const fmtHora = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' })
const fmtDiaMes = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' })
const fmtDiaMesAno = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })
const fmtDiaLongo = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const fmtNumero = new Intl.NumberFormat('pt-BR')

function inicioDoDia(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Hora na lista: hoje mostra a hora; antes disso, "ontem" ou a data. */
function horaCurta(ms: number): string {
  if (!ms) return ''
  const hoje = inicioDoDia(Date.now())
  if (ms >= hoje) return fmtHora.format(ms)
  if (ms >= hoje - DIA_MS) return 'ontem'
  if (new Date(ms).getFullYear() === new Date().getFullYear()) return fmtDiaMes.format(ms)
  return fmtDiaMesAno.format(ms)
}

function rotuloDoDia(ms: number): string {
  if (!ms) return 'Sem data'
  const hoje = inicioDoDia(Date.now())
  if (ms >= hoje) return 'Hoje'
  if (ms >= hoje - DIA_MS) return 'Ontem'
  return fmtDiaLongo.format(ms)
}

function chaveDoDia(ms: number): string {
  return ms ? String(inicioDoDia(ms)) : 'sem-data'
}

/** "há 5 min", "há 3 h", "há 2 d" — quanto tempo a pessoa está esperando. */
function haQuanto(ms: number, agora = Date.now()): string {
  const s = Math.max(0, Math.round((agora - ms) / 1000))
  if (s < 60) return 'agora'
  if (s < 3600) return `há ${Math.floor(s / 60)} min`
  if (s < 86400) return `há ${Math.floor(s / 3600)} h`
  return `há ${Math.floor(s / 86400)} d`
}

/** Ids da Shopee são números de 19 dígitos guardados como texto: compara sem converter. */
function compararIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  return a < b ? -1 : a > b ? 1 : 0
}

const STATUS_SHOPEE: Record<string, { rotulo: string; tom: 'neutro' | 'alerta' | 'ruim' | 'bom' }> = {
  UNPAID: { rotulo: 'Não pago', tom: 'neutro' },
  READY_TO_SHIP: { rotulo: 'A enviar', tom: 'alerta' },
  PROCESSED: { rotulo: 'Enviado', tom: 'neutro' },
  RETRY_SHIP: { rotulo: 'Reenvio', tom: 'alerta' },
  SHIPPED: { rotulo: 'Em transporte', tom: 'neutro' },
  TO_CONFIRM_RECEIVE: { rotulo: 'Aguardando confirmação', tom: 'neutro' },
  IN_CANCEL: { rotulo: 'Cancelamento pedido', tom: 'ruim' },
  CANCELLED: { rotulo: 'Cancelado', tom: 'ruim' },
  TO_RETURN: { rotulo: 'Retornando', tom: 'ruim' },
  COMPLETED: { rotulo: 'Completo', tom: 'bom' },
  INVOICE_PENDING: { rotulo: 'Aguardando nota fiscal', tom: 'alerta' },
}

function statusShopee(valor: string): { rotulo: string; tom: string } {
  const chave = valor.trim().toUpperCase()
  return STATUS_SHOPEE[chave] ?? { rotulo: valor.trim(), tom: 'neutro' }
}

/* ===========================================================
   Estado
   =========================================================== */

const CHAVE_FILTROS = 'atd-filtros'
const CHAVE_RASCUNHO = 'atd-rascunho:'

const estado = {
  filtro: 'todas' as FiltroEstado,
  quem: 'todos' as FiltroQuem,
  ordem: 'recentes' as Ordem,
  busca: '',
  conversas: [] as Conversa[],
  proximo: null as Cursor | null,
  contagens: null as Contagens | null,
  carregandoMais: false,
  /** Assinatura da lista que está na tela — evita redesenhar quando nada mudou. */
  assinaturaLista: '',
  /** Última versão do servidor que o pulso já tratou. */
  versaoVista: 0,
  pulso: null as RespostaPulso | null,
  pulsando: false,

  abertaId: '',
  aberta: null as Conversa | null,
  carregandoAberta: false,
  mensagens: [] as Mensagem[],
  temMaisAqui: false,
  temMaisNaShopee: false,
  pedidos: [] as Pedido[],
  assinaturaPedidos: '',
  /** Mensagem a caminho (aparece esmaecida até a Shopee confirmar). */
  pendente: null as { texto: string; fotoUrl: string } | null,
  enviando: false,
  foto: null as { blob: Blob; url: string } | null,
  /** A conversa está rolada até o fim: mensagem nova desce junto. */
  coladoNoFim: true,
}

function lerFiltrosSalvos(): void {
  try {
    const salvo = JSON.parse(localStorage.getItem(CHAVE_FILTROS) ?? '{}') as Record<string, unknown>
    if (salvo.filtro === 'nao_lidas' || salvo.filtro === 'aguardando' || salvo.filtro === 'fixadas' || salvo.filtro === 'urgentes') estado.filtro = salvo.filtro
    if (salvo.quem === 'clientes' || salvo.quem === 'perguntando') estado.quem = salvo.quem
    if (salvo.ordem === 'antigas') estado.ordem = 'antigas'
  } catch {
    /* preferência corrompida: fica no padrão */
  }
}

function salvarFiltros(): void {
  try {
    localStorage.setItem(CHAVE_FILTROS, JSON.stringify({ filtro: estado.filtro, quem: estado.quem, ordem: estado.ordem }))
  } catch {
    /* navegador sem armazenamento: só não lembra */
  }
}

/* ===========================================================
   Elementos
   =========================================================== */

interface Elementos {
  raiz: HTMLElement
  sync: HTMLElement
  btnAtualizar: HTMLButtonElement
  btnMsgPedido: HTMLButtonElement
  seloMsgPedido: HTMLElement
  busca: HTMLInputElement
  filtros: HTMLElement
  quem: HTMLElement
  ordem: HTMLSelectElement
  novidades: HTMLButtonElement
  itens: HTMLElement
  vazio: HTMLElement
  chat: HTMLElement
  chatAvatar: HTMLElement
  chatNome: HTMLButtonElement
  chatSub: HTMLElement
  acaoResolver: HTMLButtonElement
  acaoNaoLida: HTMLButtonElement
  acaoFixar: HTMLButtonElement
  acaoPedidos: HTMLButtonElement
  mensagens: HTMLElement
  descer: HTMLButtonElement
  fotoPendente: HTMLElement
  fotoPrevia: HTMLImageElement
  form: HTMLFormElement
  arquivo: HTMLInputElement
  texto: HTMLTextAreaElement
  enviar: HTMLButtonElement
  pedidosTitulo: HTMLElement
  pedidosLista: HTMLElement
  aviso: HTMLElement
}

let el: Elementos

const HTML_DA_TELA = `
  <div class="atd" id="atd" data-ver="lista">
    <header class="app-header atd-topo">
      <a href="/" class="btn btn-back" title="Voltar para as planilhas">← <span class="atd-rotulo">Planilhas</span></a>
      <h1>Atendimento Shopee</h1>
      <span class="atd-sync" id="atd-sync"></span>
      <div class="atd-topo-espaco"></div>
      <button type="button" class="btn" id="atd-msg-pedido" title="Mensagem automática para quem comprou: cartão do pedido e instruções das fotos">📨 <span class="atd-rotulo">Mensagem do pedido</span><span class="atd-mp-selo" id="atd-mp-selo" data-estado="desligada">desligada</span></button>
      <button type="button" class="btn" id="atd-atualizar" title="Conferir agora com a Shopee">↻ <span class="atd-rotulo">Atualizar agora</span></button>
    </header>
    <div class="atd-corpo">
      <aside class="atd-lista" aria-label="Conversas">
        <div class="atd-busca">
          <input type="search" id="atd-busca" placeholder="Buscar usuário, nº do pedido, destinatário ou texto" autocomplete="off" />
        </div>
        <div class="atd-filtros" id="atd-filtros" role="tablist" aria-label="Filtrar conversas"></div>
        <div class="atd-filtros2">
          <div class="atd-seg" id="atd-quem" role="group" aria-label="Quem"></div>
          <select id="atd-ordem" class="atd-ordem" aria-label="Ordem da lista">
            <option value="recentes">Mais recentes</option>
            <option value="antigas">Esperando há mais tempo</option>
          </select>
        </div>
        <button type="button" class="atd-novidades" id="atd-novidades" hidden>Há novidades — atualizar a lista</button>
        <div class="atd-itens" id="atd-itens"></div>
      </aside>

      <section class="atd-conversa" aria-label="Conversa">
        <div class="atd-vazio" id="atd-vazio">
          <div>
            <strong>Escolha uma conversa</strong>
            <p>As mensagens ficam guardadas aqui e são conferidas com a Shopee o tempo todo.</p>
          </div>
        </div>
        <div class="atd-chat" id="atd-chat" hidden>
          <div class="atd-chat-topo">
            <button type="button" class="atd-voltar" id="atd-voltar" aria-label="Voltar para a lista">←</button>
            <div class="atd-avatar" id="atd-chat-avatar"></div>
            <div class="atd-chat-quem">
              <button type="button" class="atd-chat-nome" id="atd-chat-nome" title="Copiar o nome de usuário"></button>
              <div class="atd-chat-sub" id="atd-chat-sub"></div>
            </div>
            <div class="atd-chat-acoes">
              <button type="button" class="atd-btn" id="atd-acao-resolver"></button>
              <button type="button" class="atd-btn" id="atd-acao-naolida" title="Volta a conversa para não lida, aqui e na Shopee"><span class="atd-ico">●</span><span class="atd-rotulo">Marcar não lida</span></button>
              <button type="button" class="atd-btn" id="atd-acao-fixar"></button>
              <button type="button" class="atd-btn atd-so-estreito" id="atd-acao-pedidos" title="Ver os pedidos do comprador"><span class="atd-ico">🛍</span><span class="atd-rotulo">Pedidos</span></button>
            </div>
          </div>
          <div class="atd-mensagens" id="atd-mensagens"></div>
          <button type="button" class="atd-descer" id="atd-descer" hidden>↓ Novas mensagens</button>
          <div class="atd-foto-pendente" id="atd-foto-pendente" hidden>
            <img id="atd-foto-previa" alt="Foto que vai ser enviada" />
            <span>Foto pronta para enviar</span>
            <button type="button" class="atd-btn" id="atd-foto-cancelar">Remover</button>
          </div>
          <form class="atd-escrever" id="atd-escrever">
            <label class="atd-anexar" title="Enviar uma foto (ou cole com Ctrl+V)">
              <input type="file" id="atd-arquivo" accept="image/*" aria-label="Enviar uma foto" />
              <span aria-hidden="true">📎</span>
            </label>
            <textarea id="atd-texto" rows="1" placeholder="Escreva a resposta…" aria-label="Resposta"></textarea>
            <button type="submit" class="atd-enviar" id="atd-enviar">Enviar</button>
          </form>
        </div>
      </section>

      <div class="atd-fundo-gaveta" id="atd-fundo-gaveta"></div>
      <aside class="atd-pedidos" aria-label="Pedidos do comprador">
        <div class="atd-pedidos-topo">
          <strong id="atd-pedidos-titulo">Pedidos do comprador</strong>
          <button type="button" class="atd-fechar-pedidos" id="atd-fechar-pedidos" aria-label="Fechar pedidos">×</button>
        </div>
        <div class="atd-pedidos-lista" id="atd-pedidos-lista"></div>
      </aside>
    </div>
    <div class="atd-aviso" id="atd-aviso" role="status" hidden></div>
  </div>
`

/* ===========================================================
   Avisos, login e cópia
   =========================================================== */

let avisoTimer = 0

function avisar(texto: string, tipo: 'ok' | 'erro' = 'ok'): void {
  el.aviso.textContent = texto
  el.aviso.dataset.tipo = tipo
  el.aviso.hidden = false
  window.clearTimeout(avisoTimer)
  avisoTimer = window.setTimeout(() => {
    el.aviso.hidden = true
  }, tipo === 'erro' ? 7000 : 2500)
}

let pedindoLogin = false

function mostrarLogin(aoEntrar: () => void): void {
  if (pedindoLogin) return
  pedindoLogin = true
  const overlay = document.createElement('div')
  overlay.className = 'login-overlay'
  overlay.innerHTML = `
    <form class="login-card">
      <h2>Planilha Pro — Atendimento</h2>
      <label><span>Usuário</span><input id="u" type="text" required autofocus /></label>
      <label><span>Senha</span><input id="p" type="password" required /></label>
      <button type="submit">Entrar</button>
      <div class="login-error" id="err" hidden></div>
    </form>
  `
  const form = overlay.querySelector('form')!
  const err = overlay.querySelector('#err') as HTMLDivElement
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    err.hidden = true
    try {
      await login(
        (overlay.querySelector('#u') as HTMLInputElement).value.trim(),
        (overlay.querySelector('#p') as HTMLInputElement).value,
      )
      overlay.remove()
      pedindoLogin = false
      aoEntrar()
    } catch (error) {
      err.hidden = false
      err.textContent = (error as Error).message
    }
  })
  document.body.appendChild(overlay)
}

/** Erro de qualquer chamada: sessão vencida pede login; o resto vira aviso na tela. */
function tratarErro(error: unknown): void {
  if (error instanceof AuthRequiredError) {
    mostrarLogin(() => location.reload())
    return
  }
  avisar(error instanceof Error ? error.message : 'Algo deu errado', 'erro')
}

async function copiar(texto: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(texto)
    avisar(`Copiado: ${texto}`)
  } catch {
    avisar('Não deu para copiar neste navegador', 'erro')
  }
}

/* ===========================================================
   Lista de conversas
   =========================================================== */

function paramsDaLista(cursor?: Cursor | null): string {
  const p = new URLSearchParams({ estado: estado.filtro, quem: estado.quem, ordem: estado.ordem })
  if (estado.busca) p.set('busca', estado.busca)
  if (cursor) {
    p.set('cursorAt', String(cursor.cursorAt))
    p.set('cursorId', cursor.cursorId)
  }
  return p.toString()
}

function assinar(conversas: Conversa[]): string {
  return conversas
    .map((c) => `${c.id}:${c.ultima.id}:${c.naoLidas}:${c.fixada ? 1 : 0}${c.aguardando ? 1 : 0}${c.resolvida ? 1 : 0}${c.urgente ? 1 : 0}:${c.pedidos}:${c.nome}`)
    .join('|')
}

function htmlAvatar(c: Pick<Conversa, 'nome' | 'avatar'>): string {
  const inicial = esc((c.nome || '?').trim().charAt(0).toUpperCase() || '?')
  const foto = /^https?:\/\//i.test(c.avatar)
    ? `<img src="${esc(c.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-avatar />`
    : ''
  return `<span class="atd-avatar-letra">${inicial}</span>${foto}`
}

function etiquetaPedidos(n: number): string {
  if (n <= 0) return '<span class="atd-tag atd-tag-neutro">sem pedido</span>'
  return `<span class="atd-tag atd-tag-pedido">${n === 1 ? '1 pedido' : `${n} pedidos`}</span>`
}

function htmlItem(c: Conversa): string {
  const classes = ['atd-item']
  if (c.id === estado.abertaId) classes.push('is-ativa')
  if (c.naoLidas > 0) classes.push('is-nao-lida')
  const previa = `${c.ultima.doComprador ? '' : 'Você: '}${c.ultima.texto || '…'}`
  const selo = c.naoLidas > 0 ? `<span class="atd-selo" aria-label="${c.naoLidas} não lidas">${c.naoLidas > 99 ? '99+' : c.naoLidas}</span>` : ''
  const espera = c.aguardando
    ? `<span class="atd-tag atd-tag-espera" title="A última mensagem é do comprador">esperando ${esc(haQuanto(c.ultima.em))}</span>`
    : ''
  const ok = c.resolvida ? '<span class="atd-tag atd-tag-bom">resolvida</span>' : ''
  const urgente = c.urgente
    ? '<span class="atd-tag atd-tag-urgente" title="Pedido com solicitação de cancelamento: responder antes dos outros">cancelamento</span>'
    : ''
  return `
    <button type="button" class="${classes.join(' ')}" data-id="${esc(c.id)}">
      <span class="atd-avatar">${htmlAvatar(c)}</span>
      <span class="atd-item-meio">
        <span class="atd-item-l1">
          <span class="atd-item-nome">${esc(c.nome || 'Comprador')}</span>
          ${c.fixada ? '<span class="atd-fixada" title="Fixada">📌</span>' : ''}
          <span class="atd-item-hora">${esc(horaCurta(c.ultima.em))}</span>
        </span>
        <span class="atd-item-l2">
          <span class="atd-item-previa">${esc(previa)}</span>
          ${selo}
        </span>
        <span class="atd-item-l3">${urgente}${etiquetaPedidos(c.pedidos)}${espera}${ok}</span>
      </span>
    </button>`
}

function htmlRodapeDaLista(): string {
  if (estado.proximo) return '<div class="atd-lista-fim">Carregando mais…</div>'
  const p = estado.pulso
  const desde = p && p.armazenado.maisAntiga ? fmtDiaMesAno.format(p.armazenado.maisAntiga) : ''
  const carregando = p ? !p.sync.historicoConcluido : false
  const vazia = estado.conversas.length === 0
  return `
    <div class="atd-lista-fim">
      ${vazia ? `<strong>${estado.busca ? 'Nada encontrado para essa busca.' : 'Nenhuma conversa neste filtro.'}</strong>` : ''}
      ${desde ? `<span>Guardadas aqui: conversas desde ${esc(desde)}.</span>` : ''}
      ${
        carregando
          ? '<span>O histórico da Shopee ainda está sendo carregado.</span>'
          : '<button type="button" class="atd-btn" id="atd-buscar-antigas">Buscar conversas mais antigas na Shopee</button>'
      }
    </div>`
}

function renderLista(): void {
  const topo = el.itens.scrollTop
  el.itens.innerHTML = estado.conversas.map(htmlItem).join('') + htmlRodapeDaLista()
  el.itens.scrollTop = topo
  estado.assinaturaLista = `${assinar(estado.conversas)}#${estado.proximo?.cursorId ?? ''}#${Math.floor(Date.now() / 60000)}`
  // Lista curta que não enche a coluna: já puxa a próxima página.
  if (estado.proximo && el.itens.scrollHeight <= el.itens.clientHeight + 40) void carregarMais()
}

function renderFiltros(): void {
  const n = estado.contagens
  const chip = (valor: FiltroEstado, rotulo: string, total: number | undefined, destaque = false) => `
    <button type="button" role="tab" class="atd-chip${estado.filtro === valor ? ' is-ativo' : ''}" aria-selected="${estado.filtro === valor}" data-filtro="${valor}">
      ${rotulo}${total == null ? '' : `<span class="atd-chip-n${destaque && total > 0 ? ' is-destaque' : ''}">${fmtNumero.format(total)}</span>`}
    </button>`
  el.filtros.innerHTML =
    chip('urgentes', 'Urgentes', n?.urgentes, true) +
    chip('todas', 'Todas', n?.todas) +
    chip('nao_lidas', 'Não lidas', n?.naoLidas, true) +
    chip('aguardando', 'Aguardando resposta', n?.aguardando, true) +
    chip('fixadas', 'Fixadas', n?.fixadas)
  const seg = (valor: FiltroQuem, rotulo: string, total: number | undefined, dica: string) => `
    <button type="button" class="atd-seg-op${estado.quem === valor ? ' is-ativo' : ''}" aria-pressed="${estado.quem === valor}" data-quem="${valor}" title="${dica}">
      ${rotulo}${total == null ? '' : ` <span class="atd-seg-n">${fmtNumero.format(total)}</span>`}
    </button>`
  el.quem.innerHTML =
    seg('todos', 'Todos', undefined, 'Clientes e quem só está perguntando') +
    seg('clientes', 'Com pedido', n?.clientes, 'Quem tem pedido na planilha Shopee') +
    seg('perguntando', 'Só perguntando', n?.perguntando, 'Quem ainda não tem pedido na planilha')
  el.ordem.value = estado.ordem
  document.title = n && n.naoLidas > 0 ? `(${n.naoLidas}) Atendimento Shopee` : 'Atendimento Shopee | Planilha Pro'
}

let fichaLista = 0

/** Carrega a primeira página com os filtros atuais. `silencioso` não mexe na rolagem. */
async function carregarLista(opts: { silencioso?: boolean } = {}): Promise<void> {
  const ficha = ++fichaLista
  if (!opts.silencioso) el.itens.classList.add('is-carregando')
  try {
    const r = await api<RespostaLista>(`/conversas?${paramsDaLista()}`)
    if (ficha !== fichaLista) return
    estado.contagens = r.contagens
    estado.versaoVista = Math.max(estado.versaoVista, r.versao)
    el.novidades.hidden = true
    renderFiltros()
    const nova = `${assinar(r.conversas)}#${r.proximo?.cursorId ?? ''}#${Math.floor(Date.now() / 60000)}`
    if (opts.silencioso && nova === estado.assinaturaLista) return
    estado.conversas = r.conversas
    estado.proximo = r.proximo
    if (!opts.silencioso) el.itens.scrollTop = 0
    renderLista()
  } catch (error) {
    if (ficha === fichaLista) tratarErro(error)
  } finally {
    if (ficha === fichaLista) el.itens.classList.remove('is-carregando')
  }
}

async function carregarMais(): Promise<void> {
  if (estado.carregandoMais || !estado.proximo) return
  estado.carregandoMais = true
  const ficha = fichaLista
  try {
    const r = await api<RespostaLista>(`/conversas?${paramsDaLista(estado.proximo)}`)
    if (ficha !== fichaLista) {
      // Os filtros mudaram no meio do caminho: esta página não serve mais.
      estado.carregandoMais = false
      return
    }
    const vistos = new Set(estado.conversas.map((c) => c.id))
    estado.conversas.push(...r.conversas.filter((c) => !vistos.has(c.id)))
    estado.proximo = r.proximo
  } catch (error) {
    estado.carregandoMais = false
    if (ficha === fichaLista) tratarErro(error)
    return
  }
  // Libera antes de desenhar: renderLista já pede a página seguinte se a coluna não encheu.
  estado.carregandoMais = false
  renderLista()
}

/** A lista está rolada: em vez de trocar tudo debaixo do mouse, avisa que há novidade. */
async function conferirNovidades(): Promise<void> {
  const ficha = fichaLista
  const r = await api<RespostaLista>(`/conversas?${paramsDaLista()}`)
  if (ficha !== fichaLista) return
  estado.contagens = r.contagens
  renderFiltros()
  const atuais = estado.conversas.slice(0, r.conversas.length)
  if (assinar(r.conversas) !== assinar(atuais)) el.novidades.hidden = false
}

async function buscarAntigasNaShopee(botao: HTMLButtonElement): Promise<void> {
  botao.disabled = true
  botao.textContent = 'Buscando na Shopee…'
  try {
    const r = await post<{ novas: number; ateMs: number; acabou: boolean; emAndamento?: boolean }>('/buscar-antigas')
    if (r.emAndamento) {
      avisar('Já tem uma busca em andamento')
    } else if (r.novas > 0) {
      avisar(`${r.novas} conversa${r.novas === 1 ? '' : 's'} a mais, até ${fmtDiaMesAno.format(r.ateMs)}`)
    } else {
      avisar(r.acabou ? 'Não há conversas mais antigas na Shopee' : 'Nenhuma conversa nova nesse trecho — tente de novo')
    }
    await pulso()
    const ultima = estado.conversas[estado.conversas.length - 1]
    if (estado.ordem === 'recentes' && ultima) {
      // As que chegaram são mais velhas: continuam a lista de onde ela parou.
      estado.proximo = { cursorAt: ultima.ultima.em, cursorId: ultima.id }
      await carregarMais()
    } else {
      await carregarLista({ silencioso: true })
    }
  } catch (error) {
    tratarErro(error)
  } finally {
    renderLista()
  }
}

/* ===========================================================
   Conversa: mensagens
   =========================================================== */

function comLinks(texto: string): string {
  return esc(texto).replace(
    /https?:\/\/[^\s<]+/g,
    (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`,
  )
}

function htmlFoto(url: string, alt: string): string {
  const u = esc(url)
  return `<button type="button" class="atd-foto" data-ampliar="${u}" title="Ampliar"><img src="${u}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer" data-foto data-tentativas="0" /></button>`
}

function htmlCitada(c: Citada): string {
  const quem = c.doComprador ? 'Cliente' : 'Loja'
  const corpo = c.imagem
    ? `<img src="${esc(c.imagem)}" alt="" loading="lazy" referrerpolicy="no-referrer" /><span>${quem} enviou uma foto</span>`
    : `<span>${esc(c.texto || `${quem} enviou uma mensagem`)}</span>`
  return `<button type="button" class="atd-citada" data-ir="${esc(c.id)}" title="Ir para a mensagem respondida">${corpo}</button>`
}

function htmlCartaoPedido(sn: string): string {
  const p = estado.pedidos.find((x) => x.orderId === sn)
  const detalhe = p ? [p.sku, p.modelo].filter(Boolean).join(' · ') : ''
  return `
    <div class="atd-cartao">
      <span class="atd-cartao-rotulo">Pedido</span>
      <button type="button" class="atd-copiar" data-copiar="${esc(sn)}" title="Copiar o número do pedido">${esc(sn)}</button>
      ${detalhe ? `<span class="atd-cartao-sub">${esc(detalhe)}</span>` : ''}
    </div>`
}

function htmlCartaoProduto(p: NonNullable<Mensagem['produto']>): string {
  const thumb = !p.thumb ? '' : /^https?:\/\//i.test(p.thumb) ? p.thumb : `https://down-br.img.susercontent.com/file/${p.thumb}`
  const link = /^\d+$/.test(p.itemId) && /^\d+$/.test(p.shopId) ? `https://shopee.com.br/product/${p.shopId}/${p.itemId}` : ''
  return `
    <div class="atd-cartao atd-cartao-produto">
      ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-some-se-falhar />` : ''}
      <span class="atd-cartao-textos">
        <span class="atd-cartao-rotulo">Produto</span>
        <span class="atd-cartao-sub">${esc(p.nome || 'Anúncio da loja')}</span>
        ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">Ver na Shopee</a>` : ''}
      </span>
    </div>`
}

function htmlCorpo(m: Mensagem): string {
  switch (m.tipo) {
    case 'text':
      return `<span class="atd-msg-texto">${comLinks(m.texto || '(mensagem vazia)')}</span>`
    case 'image':
      return m.imagem ? htmlFoto(m.imagem, 'Foto enviada no chat') : '<em>[foto]</em>'
    case 'image_with_text':
      return `${m.imagem ? htmlFoto(m.imagem, 'Foto enviada no chat') : ''}${m.texto ? `<div class="atd-legenda">${comLinks(m.texto)}</div>` : ''}`
    case 'video':
      return m.video
        ? `<video class="atd-video" src="${esc(m.video)}" controls preload="none"></video><a href="${esc(m.video)}" target="_blank" rel="noopener noreferrer">Abrir o vídeo</a>`
        : '<em>[vídeo]</em>'
    case 'order':
      return m.pedido ? htmlCartaoPedido(m.pedido) : '<em>[pedido]</em>'
    case 'item':
    case 'variation_card':
      return m.produto ? htmlCartaoProduto(m.produto) : '<em>[produto]</em>'
    case 'sticker':
      return '<em>[figurinha]</em>'
    default:
      return m.texto ? `<span class="atd-msg-texto">${comLinks(m.texto)}</span>` : `<em>[${esc(m.tipo)}]</em>`
  }
}

function soMidia(m: Mensagem): boolean {
  return (m.tipo === 'image' || m.tipo === 'image_with_text') && Boolean(m.imagem)
}

/** HTML de um trecho de mensagens; `anterior` é a mensagem que vem logo antes na tela. */
function htmlMensagens(lista: Mensagem[], anterior: Mensagem | null): string {
  const partes: string[] = []
  let dia = anterior ? chaveDoDia(anterior.em) : ''
  let origem = anterior?.origemPedido ?? ''
  for (const m of lista) {
    const d = chaveDoDia(m.em)
    if (d !== dia) {
      dia = d
      partes.push(`<div class="atd-dia"><span>${esc(rotuloDoDia(m.em))}</span></div>`)
    }
    // "sobre o pedido X" só quando muda: o comprador abriu o chat a partir desse pedido.
    let faixa = ''
    if (m.origemPedido && m.origemPedido !== origem && m.tipo !== 'order') {
      faixa = `<div class="atd-msg-origem">sobre o pedido <button type="button" class="atd-copiar" data-copiar="${esc(m.origemPedido)}" title="Copiar o número do pedido">${esc(m.origemPedido)}</button></div>`
    }
    if (m.origemPedido) origem = m.origemPedido
    const lado = m.doComprador ? 'cliente' : 'loja'
    const meta = `${m.automatica ? 'resposta automática · ' : ''}${m.em ? fmtHora.format(m.em) : ''}`
    partes.push(`
      <div class="atd-msg atd-msg-${lado}" data-mid="${esc(m.id)}">
        ${faixa}
        <div class="atd-balao${soMidia(m) ? ' is-midia' : ''}${m.automatica ? ' is-automatica' : ''}">${m.citada ? htmlCitada(m.citada) : ''}${htmlCorpo(m)}</div>
        <div class="atd-msg-meta">${esc(meta)}</div>
      </div>`)
  }
  return partes.join('')
}

function htmlTopoDasMensagens(): string {
  if (estado.temMaisAqui || estado.temMaisNaShopee) {
    return '<button type="button" class="atd-anteriores" id="atd-anteriores">Carregar mensagens anteriores</button>'
  }
  return estado.mensagens.length ? '<div class="atd-inicio">Início da conversa</div>' : ''
}

function htmlPendente(): string {
  const p = estado.pendente
  if (!p) return ''
  return `
    <div class="atd-msg atd-msg-loja is-enviando" id="atd-pendente">
      <div class="atd-balao${p.fotoUrl ? ' is-midia' : ''}">
        ${p.fotoUrl ? `<span class="atd-foto"><img src="${esc(p.fotoUrl)}" alt="Foto sendo enviada" /></span>` : ''}
        ${p.texto ? `<${p.fotoUrl ? 'div class="atd-legenda"' : 'span class="atd-msg-texto"'}>${esc(p.texto)}</${p.fotoUrl ? 'div' : 'span'}>` : ''}
      </div>
      <div class="atd-msg-meta">enviando…</div>
    </div>`
}

function pertoDoFim(): boolean {
  const c = el.mensagens
  return c.scrollHeight - c.scrollTop - c.clientHeight < 120
}

function descerAteOFim(): void {
  el.mensagens.scrollTop = el.mensagens.scrollHeight
  estado.coladoNoFim = true
  el.descer.hidden = true
}

function renderMensagens(): void {
  if (estado.carregandoAberta && estado.mensagens.length === 0) {
    el.mensagens.innerHTML = '<div class="atd-inicio">Carregando a conversa…</div>'
    return
  }
  if (estado.mensagens.length === 0 && !estado.pendente) {
    el.mensagens.innerHTML = `${htmlTopoDasMensagens()}<div class="atd-inicio">Nenhuma mensagem guardada ainda nesta conversa.</div>`
    return
  }
  el.mensagens.innerHTML = htmlTopoDasMensagens() + htmlMensagens(estado.mensagens, null) + htmlPendente()
}

/** Junta as mensagens recebidas com as que já estão na tela, por id, em ordem. */
function juntarMensagens(novas: Mensagem[]): Mensagem[] {
  const porId = new Map(estado.mensagens.map((m) => [m.id, m]))
  for (const m of novas) porId.set(m.id, m)
  return [...porId.values()].sort((a, b) => compararIds(a.id, b.id))
}

function assinarMensagens(lista: Mensagem[]): string {
  return lista.map((m) => `${m.id}:${m.status}:${m.citada?.texto.length ?? ''}`).join('|')
}

/**
 * Aplica a página mais nova vinda do servidor. Se só chegaram mensagens no fim, acrescenta
 * sem redesenhar (as fotos de cima não piscam); se mudou algo no meio, redesenha tudo.
 */
function aplicarMensagensRecentes(r: RespostaMensagens, opts: { descer?: boolean } = {}): void {
  const antes = estado.mensagens
  const depois = juntarMensagens(r.mensagens)
  // "Tem mais" vale pela ponta mais antiga: só a primeira carga define.
  if (antes.length === 0) {
    estado.temMaisAqui = r.temMaisAqui
    estado.temMaisNaShopee = r.temMaisNaShopee
  }
  const estavaNoFim = estado.coladoNoFim || pertoDoFim()
  const igual = assinarMensagens(antes) === assinarMensagens(depois)
  if (igual && !opts.descer) return
  const soAcrescentou =
    antes.length > 0 &&
    depois.length > antes.length &&
    assinarMensagens(depois.slice(0, antes.length)) === assinarMensagens(antes) &&
    !estado.pendente &&
    el.mensagens.querySelector('[data-mid]') != null
  const chegouDoComprador = depois.slice(antes.length).some((m) => m.doComprador)
  estado.mensagens = depois
  if (soAcrescentou) {
    el.mensagens.insertAdjacentHTML('beforeend', htmlMensagens(depois.slice(antes.length), antes[antes.length - 1]))
  } else if (!igual) {
    const topo = el.mensagens.scrollTop
    renderMensagens()
    el.mensagens.scrollTop = topo
  }
  if (opts.descer || estavaNoFim) descerAteOFim()
  else if (chegouDoComprador) el.descer.hidden = false
}

async function carregarAnteriores(botao: HTMLButtonElement): Promise<void> {
  const id = estado.abertaId
  const primeira = estado.mensagens[0]
  if (!id || !primeira) return
  botao.disabled = true
  botao.textContent = 'Carregando…'
  try {
    if (!estado.temMaisAqui && estado.temMaisNaShopee) {
      await post(`/conversas/${id}/carregar-antigas`)
    }
    const r = await api<RespostaMensagens>(`/conversas/${id}/mensagens?antesId=${primeira.id}`)
    if (id !== estado.abertaId) return
    const alturaAntes = el.mensagens.scrollHeight
    const topoAntes = el.mensagens.scrollTop
    estado.temMaisAqui = r.temMaisAqui
    estado.temMaisNaShopee = r.mensagens.length > 0 ? r.temMaisNaShopee : false
    estado.mensagens = juntarMensagens(r.mensagens)
    renderMensagens()
    // Mantém na tela a mensagem que a pessoa estava lendo.
    el.mensagens.scrollTop = topoAntes + (el.mensagens.scrollHeight - alturaAntes)
    if (r.mensagens.length === 0) avisar('Não há mensagens mais antigas')
  } catch (error) {
    tratarErro(error)
    botao.disabled = false
    botao.textContent = 'Carregar mensagens anteriores'
  }
}

/* ===========================================================
   Conversa: cabeçalho, pedidos e ações
   =========================================================== */

function renderCabecalho(): void {
  const c = estado.aberta
  el.chatAvatar.innerHTML = c ? htmlAvatar(c) : ''
  el.chatNome.textContent = c?.nome || 'Comprador'
  // `estado.pedidos` tem uma linha por peça; o cabeçalho conta pedidos e, se houver mais, peças.
  const n = estado.pedidos.length
  const nPedidos = new Set(estado.pedidos.map((p) => p.orderId)).size
  const pecas = n > nPedidos ? `, ${n} peças` : ''
  el.chatSub.textContent = estado.carregandoAberta
    ? 'Carregando…'
    : n === 0
      ? 'Sem pedido na planilha'
      : nPedidos === 1
        ? `1 pedido na planilha${pecas}`
        : `${nPedidos} pedidos na planilha${pecas}`
  if (c?.aguardando) {
    el.acaoResolver.hidden = false
    el.acaoResolver.innerHTML = '<span class="atd-ico">✓</span><span class="atd-rotulo">Resolvida</span>'
    el.acaoResolver.title = 'Tira de "Aguardando resposta" sem precisar responder'
  } else if (c?.resolvida) {
    el.acaoResolver.hidden = false
    el.acaoResolver.innerHTML = '<span class="atd-ico">↺</span><span class="atd-rotulo">Reabrir</span>'
    el.acaoResolver.title = 'Volta para "Aguardando resposta"'
  } else {
    el.acaoResolver.hidden = true
  }
  el.acaoFixar.innerHTML = `<span class="atd-ico">📌</span><span class="atd-rotulo">${c?.fixada ? 'Desafixar' : 'Fixar'}</span>`
  el.acaoFixar.title = c?.fixada ? 'Solta a conversa, aqui e na Shopee' : 'Fixa a conversa, aqui e na Shopee'
  el.acaoFixar.classList.toggle('is-ligado', Boolean(c?.fixada))
  el.acaoPedidos.classList.toggle('is-ligado', n > 0)
}

function htmlPedido(p: Pedido): string {
  const st = p.statusShopee ? statusShopee(p.statusShopee) : null
  const linkPlanilha = `/?workbook=wb_shopee${p.dataEnvio ? `&date=${encodeURIComponent(p.dataEnvio)}` : ''}`
  const cancelado = /cancel/i.test(p.statusShopee) || /cancel/i.test(p.status)
  return `
    <article class="atd-pedido${cancelado ? ' is-cancelado' : ''}">
      ${
        p.fotoProduto
          ? `<button type="button" class="atd-pedido-foto" data-ampliar="${esc(p.fotoProduto)}" title="Ampliar a foto do anúncio"><img src="${esc(p.fotoProduto)}" alt="Foto do anúncio" loading="lazy" referrerpolicy="no-referrer" data-some-se-falhar /></button>`
          : ''
      }
      <div class="atd-pedido-dados">
        <button type="button" class="atd-copiar atd-pedido-num" data-copiar="${esc(p.orderId)}" title="Copiar o número do pedido">${esc(p.orderId)}</button>
        ${p.sku ? `<div class="atd-pedido-sku">${esc(p.sku)}</div>` : ''}
        ${p.modelo ? `<div class="atd-pedido-modelo">${esc(p.modelo)}</div>` : ''}
        <div class="atd-pedido-tags">
          ${p.status ? `<span class="atd-tag atd-tag-interno" title="Status na planilha">${esc(p.status)}</span>` : ''}
          ${st ? `<span class="atd-tag atd-tag-${st.tom}" title="Status na Shopee">${esc(st.rotulo)}</span>` : ''}
        </div>
        <dl class="atd-pedido-linhas">
          ${p.quantidade ? `<div><dt>Qtd.</dt><dd>${esc(p.quantidade)}</dd></div>` : ''}
          <div><dt>Envio</dt><dd>${esc(p.dataEnvio || 'sem data')}</dd></div>
          ${p.destinatario ? `<div><dt>Para</dt><dd>${esc(p.destinatario)}</dd></div>` : ''}
        </dl>
        <a class="atd-pedido-link" href="${esc(linkPlanilha)}" target="_blank" rel="noopener">Abrir na planilha</a>
      </div>
    </article>`
}

function renderPedidos(): void {
  const c = estado.aberta
  el.pedidosTitulo.textContent = c?.nome ? `Pedidos de ${c.nome}` : 'Pedidos do comprador'
  if (!estado.abertaId) {
    el.pedidosLista.innerHTML = '<div class="atd-pedidos-vazio">Abra uma conversa para ver os pedidos do comprador.</div>'
    return
  }
  if (estado.carregandoAberta) {
    el.pedidosLista.innerHTML = '<div class="atd-pedidos-vazio">Carregando…</div>'
    return
  }
  if (estado.pedidos.length === 0) {
    el.pedidosLista.innerHTML = `
      <div class="atd-pedidos-vazio">
        <strong>Sem pedido na planilha</strong>
        <p>Essa pessoa está só perguntando, ou o pedido dela é mais antigo do que os que a planilha guarda.</p>
      </div>`
    return
  }
  el.pedidosLista.innerHTML = estado.pedidos.map(htmlPedido).join('')
}

function assinarPedidos(pedidos: Pedido[]): string {
  return pedidos.map((p) => `${p.orderKey}:${p.status}:${p.statusShopee}:${p.dataEnvio}:${p.atualizadoEm}`).join('|')
}

function definirVisao(visao: 'lista' | 'conversa'): void {
  el.raiz.dataset.ver = visao
}

function gavetaDePedidos(aberta: boolean): void {
  el.raiz.classList.toggle('atd-gaveta-aberta', aberta)
}

function marcarItemAtivo(): void {
  el.itens.querySelectorAll<HTMLElement>('.atd-item.is-ativa').forEach((n) => n.classList.remove('is-ativa'))
  if (!estado.abertaId) return
  el.itens.querySelector<HTMLElement>(`.atd-item[data-id="${estado.abertaId}"]`)?.classList.add('is-ativa')
}

/** Troca os dados de uma conversa na lista (sem buscar no servidor) e redesenha. */
function atualizarNaLista(c: Conversa): void {
  const i = estado.conversas.findIndex((x) => x.id === c.id)
  if (i < 0) return
  estado.conversas[i] = { ...c }
  renderLista()
}

function idDoHash(): string {
  const m = /^#c=(\d+)$/.exec(location.hash)
  return m ? m[1] : ''
}

/** O hash foi posto por nós com um passo novo no histórico: "voltar" desfaz esse passo. */
let hashEmpurrado = false
let fichaAbertura = 0

function lerRascunho(id: string): string {
  try {
    return localStorage.getItem(CHAVE_RASCUNHO + id) ?? ''
  } catch {
    return ''
  }
}

function guardarRascunho(id: string, texto: string): void {
  try {
    if (texto.trim()) localStorage.setItem(CHAVE_RASCUNHO + id, texto)
    else localStorage.removeItem(CHAVE_RASCUNHO + id)
  } catch {
    /* sem armazenamento: o rascunho só não sobrevive à troca de conversa */
  }
}

function ajustarAlturaDoTexto(): void {
  el.texto.style.height = 'auto'
  el.texto.style.height = `${Math.min(el.texto.scrollHeight, 160)}px`
}

async function marcarComoLida(id: string): Promise<void> {
  const c = estado.aberta
  if (!c || c.id !== id || c.naoLidas <= 0) return
  c.naoLidas = 0
  atualizarNaLista(c)
  try {
    await post(`/conversas/${id}/ler`)
    void pulso()
  } catch (error) {
    // Não trava a leitura: a próxima conferência com a Shopee acerta o contador.
    if (error instanceof AuthRequiredError) tratarErro(error)
  }
}

async function abrirConversa(id: string): Promise<void> {
  if (!/^\d+$/.test(id)) return
  if (estado.abertaId === id) {
    definirVisao('conversa')
    return
  }
  if (estado.abertaId) guardarRascunho(estado.abertaId, el.texto.value)
  const tinhaAberta = Boolean(estado.abertaId)
  const ficha = ++fichaAbertura
  estado.abertaId = id
  estado.aberta = estado.conversas.find((c) => c.id === id) ?? null
  estado.carregandoAberta = true
  estado.mensagens = []
  estado.pedidos = []
  estado.assinaturaPedidos = ''
  estado.temMaisAqui = false
  estado.temMaisNaShopee = false
  estado.pendente = null
  estado.coladoNoFim = true
  limparFoto()

  if (idDoHash() !== id) {
    if (tinhaAberta) {
      history.replaceState(null, '', `#c=${id}`)
    } else {
      hashEmpurrado = true
      location.hash = `c=${id}`
    }
  }

  el.vazio.hidden = true
  el.chat.hidden = false
  el.descer.hidden = true
  el.texto.value = lerRascunho(id)
  ajustarAlturaDoTexto()
  renderCabecalho()
  renderPedidos()
  renderMensagens()
  marcarItemAtivo()
  definirVisao('conversa')
  if (window.matchMedia('(pointer: fine)').matches) el.texto.focus()

  try {
    const [detalhe, msgs] = await Promise.all([
      api<RespostaDetalhe>(`/conversas/${id}`),
      api<RespostaMensagens>(`/conversas/${id}/mensagens`),
    ])
    if (ficha !== fichaAbertura) return
    estado.carregandoAberta = false
    estado.aberta = detalhe.conversa
    estado.pedidos = detalhe.pedidos
    estado.assinaturaPedidos = assinarPedidos(detalhe.pedidos)
    estado.temMaisAqui = msgs.temMaisAqui
    estado.temMaisNaShopee = msgs.temMaisNaShopee
    estado.mensagens = msgs.mensagens
    renderCabecalho()
    renderPedidos()
    renderMensagens()
    descerAteOFim()
  } catch (error) {
    if (ficha !== fichaAbertura) return
    estado.carregandoAberta = false
    renderCabecalho()
    renderPedidos()
    el.mensagens.innerHTML = `<div class="atd-inicio">Não deu para abrir a conversa: ${esc(error instanceof Error ? error.message : 'erro')}</div>`
    tratarErro(error)
    return
  }

  // Confere com a Shopee: o webhook só traz o que o comprador escreve, então as respostas
  // da loja feitas em outro lugar chegam por aqui.
  try {
    const r = await post<{ novas: number }>(`/conversas/${id}/atualizar`)
    if (ficha !== fichaAbertura) return
    if (r.novas > 0) {
      const msgs = await api<RespostaMensagens>(`/conversas/${id}/mensagens`)
      if (ficha !== fichaAbertura) return
      aplicarMensagensRecentes(msgs)
      await atualizarDetalhe(id)
    }
  } catch (error) {
    if (ficha !== fichaAbertura) return
    if (error instanceof AuthRequiredError) tratarErro(error)
    else avisar(`Sem conferir com a Shopee agora: ${error instanceof Error ? error.message : 'erro'}`, 'erro')
  }
  if (ficha === fichaAbertura) void marcarComoLida(id)
}

async function atualizarDetalhe(id: string): Promise<void> {
  const detalhe = await api<RespostaDetalhe>(`/conversas/${id}`)
  if (id !== estado.abertaId) return
  estado.aberta = detalhe.conversa
  const assinatura = assinarPedidos(detalhe.pedidos)
  if (assinatura !== estado.assinaturaPedidos) {
    estado.pedidos = detalhe.pedidos
    estado.assinaturaPedidos = assinatura
    renderPedidos()
  }
  renderCabecalho()
}

function fecharConversa(): void {
  if (estado.abertaId) guardarRascunho(estado.abertaId, el.texto.value)
  fichaAbertura++
  estado.abertaId = ''
  estado.aberta = null
  estado.mensagens = []
  estado.pedidos = []
  estado.pendente = null
  limparFoto()
  el.chat.hidden = true
  el.vazio.hidden = false
  gavetaDePedidos(false)
  renderPedidos()
  marcarItemAtivo()
  definirVisao('lista')
}

/** Fecha pelo botão da tela: desfaz o passo do histórico se foi a tela que o criou. */
function voltarParaLista(): void {
  if (hashEmpurrado && idDoHash()) {
    hashEmpurrado = false
    history.back()
    return
  }
  if (idDoHash()) history.replaceState(null, '', location.pathname + location.search)
  fecharConversa()
}

/** A conversa aberta mudou no servidor: busca detalhe e a página mais nova de mensagens. */
async function conferirAberta(): Promise<void> {
  const id = estado.abertaId
  if (!id || estado.carregandoAberta || estado.enviando) return
  const [detalhe, msgs] = await Promise.all([
    api<RespostaDetalhe>(`/conversas/${id}`),
    api<RespostaMensagens>(`/conversas/${id}/mensagens`),
  ])
  if (id !== estado.abertaId || estado.enviando) return
  estado.aberta = detalhe.conversa
  const assinatura = assinarPedidos(detalhe.pedidos)
  if (assinatura !== estado.assinaturaPedidos) {
    estado.pedidos = detalhe.pedidos
    estado.assinaturaPedidos = assinatura
    renderPedidos()
  }
  renderCabecalho()
  aplicarMensagensRecentes(msgs)
  // Chegou mensagem com a conversa aberta na frente da pessoa: já conta como lida.
  if (detalhe.conversa.naoLidas > 0 && document.visibilityState === 'visible' && estado.coladoNoFim) {
    void marcarComoLida(id)
  }
}

async function alternarResolvida(): Promise<void> {
  const c = estado.aberta
  if (!c) return
  const resolver = !c.resolvida
  el.acaoResolver.disabled = true
  try {
    await post(`/conversas/${c.id}/resolver`, { resolvida: resolver })
    c.resolvida = resolver
    c.aguardando = resolver ? false : c.ultima.doComprador
    renderCabecalho()
    avisar(resolver ? 'Marcada como resolvida' : 'Voltou para "Aguardando resposta"')
    await carregarLista({ silencioso: true })
  } catch (error) {
    tratarErro(error)
  } finally {
    el.acaoResolver.disabled = false
  }
}

async function marcarNaoLida(): Promise<void> {
  const c = estado.aberta
  if (!c) return
  el.acaoNaoLida.disabled = true
  try {
    await post(`/conversas/${c.id}/nao-lida`)
    avisar('Marcada como não lida')
    voltarParaLista()
    await carregarLista({ silencioso: true })
  } catch (error) {
    tratarErro(error)
  } finally {
    el.acaoNaoLida.disabled = false
  }
}

async function alternarFixada(): Promise<void> {
  const c = estado.aberta
  if (!c) return
  const fixar = !c.fixada
  el.acaoFixar.disabled = true
  try {
    await post(`/conversas/${c.id}/fixar`, { fixar })
    c.fixada = fixar
    renderCabecalho()
    avisar(fixar ? 'Conversa fixada' : 'Conversa desafixada')
    await carregarLista({ silencioso: true })
  } catch (error) {
    tratarErro(error)
  } finally {
    el.acaoFixar.disabled = false
  }
}

/* ===========================================================
   Responder: texto e foto
   =========================================================== */

function limparFoto(): void {
  if (estado.foto) URL.revokeObjectURL(estado.foto.url)
  estado.foto = null
  if (el) {
    el.fotoPendente.hidden = true
    el.fotoPrevia.removeAttribute('src')
    el.arquivo.value = ''
  }
}

async function carregarImagem(arquivo: Blob): Promise<{ fonte: CanvasImageSource; largura: number; altura: number }> {
  if ('createImageBitmap' in window) {
    try {
      const bitmap = await createImageBitmap(arquivo)
      return { fonte: bitmap, largura: bitmap.width, altura: bitmap.height }
    } catch {
      /* formato que o createImageBitmap não abre: tenta pelo <img> */
    }
  }
  const url = URL.createObjectURL(arquivo)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return { fonte: img, largura: img.naturalWidth, altura: img.naturalHeight }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** A Shopee recebe JPEG: converte no navegador (fundo branco, lado maior até 2000 px). */
async function converterParaJpeg(arquivo: Blob): Promise<Blob> {
  const { fonte, largura, altura } = await carregarImagem(arquivo)
  if (!largura || !altura) throw new Error('Não deu para abrir essa imagem')
  const escala = Math.min(1, 2000 / Math.max(largura, altura))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(largura * escala))
  canvas.height = Math.max(1, Math.round(altura * escala))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Este navegador não consegue preparar a foto')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(fonte, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Não deu para converter a foto'))), 'image/jpeg', 0.9)
  })
}

async function prepararFoto(arquivo: Blob): Promise<void> {
  if (!estado.abertaId) return
  try {
    const blob = await converterParaJpeg(arquivo)
    limparFoto()
    estado.foto = { blob, url: URL.createObjectURL(blob) }
    el.fotoPrevia.src = estado.foto.url
    el.fotoPendente.hidden = false
    el.texto.focus()
  } catch (error) {
    avisar(error instanceof Error ? error.message : 'Não deu para preparar a foto', 'erro')
  }
}

async function enviar(): Promise<void> {
  const id = estado.abertaId
  if (!id || estado.enviando) return
  const texto = el.texto.value.trim()
  const foto = estado.foto
  if (!texto && !foto) return

  estado.enviando = true
  el.enviar.disabled = true
  estado.pendente = { texto, fotoUrl: foto?.url ?? '' }
  el.texto.value = ''
  ajustarAlturaDoTexto()
  el.fotoPendente.hidden = true
  el.mensagens.insertAdjacentHTML('beforeend', htmlPendente())
  descerAteOFim()

  let fotoEnviada = false
  let textoEnviado = false
  let falha: unknown = null
  try {
    if (foto) {
      const corpo = new FormData()
      corpo.append('foto', foto.blob, 'foto.jpg')
      await api(`/conversas/${id}/foto`, { method: 'POST', body: corpo })
      fotoEnviada = true
    }
    if (texto) {
      await post(`/conversas/${id}/mensagens`, { texto })
      textoEnviado = true
    }
  } catch (error) {
    falha = error
  }

  estado.pendente = null
  estado.enviando = false
  el.enviar.disabled = false
  if (!foto || fotoEnviada) {
    if (foto) limparFoto()
  } else if (id === estado.abertaId) {
    el.fotoPendente.hidden = false
  }
  // O que não foi enviado volta para o campo (ou para o rascunho, se a conversa já é outra).
  const sobrou = texto && !textoEnviado ? texto : ''
  if (id === estado.abertaId) {
    document.getElementById('atd-pendente')?.remove()
    if (sobrou) {
      el.texto.value = sobrou
      ajustarAlturaDoTexto()
    }
    guardarRascunho(id, sobrou)
  } else {
    guardarRascunho(id, sobrou)
  }
  if (falha) tratarErro(falha)

  if ((fotoEnviada || textoEnviado) && id === estado.abertaId) {
    try {
      const msgs = await api<RespostaMensagens>(`/conversas/${id}/mensagens`)
      if (id === estado.abertaId) aplicarMensagensRecentes(msgs, { descer: true })
      await atualizarDetalhe(id)
    } catch (error) {
      tratarErro(error)
    }
  }
  void pulso()
}

/* ===========================================================
   Pulso: pergunta ao servidor se algo mudou
   =========================================================== */

function renderSync(): void {
  const p = estado.pulso
  if (!p) return
  const { sync, armazenado, agora } = p
  let texto: string
  let alerta = false
  let dica = ''
  if (!sync.pronta) {
    texto = 'Shopee não conectada'
    alerta = true
  } else if (!sync.historicoConcluido) {
    texto = `Carregando o histórico: ${fmtNumero.format(armazenado.conversas)} conversas, ${fmtNumero.format(armazenado.mensagens)} mensagens`
  } else if (armazenado.fila > 5) {
    texto = `${fmtNumero.format(armazenado.conversas)} conversas · baixando mensagens de ${fmtNumero.format(armazenado.fila)}`
  } else {
    const quando = sync.ultimaRapidaEm ? haQuanto(sync.ultimaRapidaEm, agora) : 'ainda não'
    texto = `${fmtNumero.format(armazenado.conversas)} conversas · conferido ${quando}`
  }
  if (sync.ultimoErro && agora - sync.ultimoErroEm < 5 * 60 * 1000) {
    alerta = true
    dica = sync.ultimoErro
    texto += ' · erro na última conferência'
  }
  el.sync.textContent = texto
  el.sync.title = dica
  el.sync.classList.toggle('is-alerta', alerta)
}

/** Selo do botão "Mensagem do pedido": desligada, em pausa ou quantas saíram hoje. */
function renderSeloDaMensagem(resumo: ResumoDaMensagemDoPedido | undefined): void {
  const selo = seloDaMensagemDoPedido(resumo)
  el.seloMsgPedido.textContent = selo.texto
  el.seloMsgPedido.dataset.estado = selo.estado
}

async function pulso(): Promise<void> {
  if (estado.pulsando || document.visibilityState !== 'visible' || pedindoLogin) return
  estado.pulsando = true
  try {
    const r = await api<RespostaPulso>(`/pulso?estado=${estado.filtro}&quem=${estado.quem}`)
    const mudouHistorico = estado.pulso?.sync.historicoConcluido !== r.sync.historicoConcluido
    estado.pulso = r
    estado.contagens = r.contagens
    renderFiltros()
    renderSync()
    renderSeloDaMensagem(r.mensagemPedido)
    if (r.versao !== estado.versaoVista) {
      estado.versaoVista = r.versao
      if (el.itens.scrollTop < 80 && !estado.carregandoMais) await carregarLista({ silencioso: true })
      else await conferirNovidades()
      await conferirAberta()
    } else if (mudouHistorico && !estado.proximo) {
      renderLista()
    }
  } catch (error) {
    // Falha de rede no pulso não vira aviso a cada 5 s; só a sessão vencida pede login.
    if (error instanceof AuthRequiredError) tratarErro(error)
  } finally {
    estado.pulsando = false
  }
}

async function atualizarAgora(): Promise<void> {
  el.btnAtualizar.disabled = true
  try {
    const r = await post<{ emAndamento?: boolean }>('/sincronizar')
    avisar(r.emAndamento ? 'Já tem uma conferência em andamento' : 'Conferido com a Shopee')
    await carregarLista({ silencioso: true })
    await pulso()
  } catch (error) {
    tratarErro(error)
  } finally {
    el.btnAtualizar.disabled = false
  }
}

/* ===========================================================
   Montagem e eventos
   =========================================================== */

function ligarEventos(): void {
  let buscaTimer = 0
  el.busca.addEventListener('input', () => {
    window.clearTimeout(buscaTimer)
    buscaTimer = window.setTimeout(() => {
      estado.busca = el.busca.value.trim()
      void carregarLista()
    }, 300)
  })

  el.filtros.addEventListener('click', (e) => {
    const alvo = (e.target as HTMLElement).closest<HTMLElement>('[data-filtro]')
    if (!alvo) return
    estado.filtro = alvo.dataset.filtro as FiltroEstado
    salvarFiltros()
    renderFiltros()
    void carregarLista()
  })

  el.quem.addEventListener('click', (e) => {
    const alvo = (e.target as HTMLElement).closest<HTMLElement>('[data-quem]')
    if (!alvo) return
    estado.quem = alvo.dataset.quem as FiltroQuem
    salvarFiltros()
    renderFiltros()
    void carregarLista()
  })

  el.ordem.addEventListener('change', () => {
    estado.ordem = el.ordem.value === 'antigas' ? 'antigas' : 'recentes'
    salvarFiltros()
    void carregarLista()
  })

  el.novidades.addEventListener('click', () => void carregarLista())
  el.btnAtualizar.addEventListener('click', () => void atualizarAgora())
  el.btnMsgPedido.addEventListener('click', () => {
    abrirMensagemDoPedido({ raiz: el.raiz, avisar, tratarErro, aoMudar: renderSeloDaMensagem })
  })

  el.itens.addEventListener('click', (e) => {
    const alvo = e.target as HTMLElement
    const antigas = alvo.closest<HTMLButtonElement>('#atd-buscar-antigas')
    if (antigas) {
      void buscarAntigasNaShopee(antigas)
      return
    }
    const item = alvo.closest<HTMLElement>('.atd-item[data-id]')
    if (item?.dataset.id) void abrirConversa(item.dataset.id)
  })

  el.itens.addEventListener('scroll', () => {
    const c = el.itens
    if (estado.proximo && c.scrollTop + c.clientHeight > c.scrollHeight - 400) void carregarMais()
  })

  // Foto de perfil ou do anúncio que não carrega: some e fica a letra / o texto.
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target
      if (!(img instanceof HTMLImageElement)) return
      if (img.hasAttribute('data-avatar') || img.hasAttribute('data-some-se-falhar')) {
        img.remove()
        return
      }
      if (!img.hasAttribute('data-foto')) return
      // Foto do chat: a CDN da Shopee falha de vez em quando; tenta de novo duas vezes.
      const tentativas = Number(img.dataset.tentativas ?? '0')
      const original = (img.closest<HTMLElement>('[data-ampliar]')?.dataset.ampliar ?? '').trim()
      if (tentativas < 2 && original) {
        img.dataset.tentativas = String(tentativas + 1)
        window.setTimeout(() => {
          img.src = `${original}#r=${Date.now()}`
        }, 500 * 2 ** tentativas)
      } else {
        img.closest('.atd-foto')?.classList.add('is-quebrada')
      }
    },
    true,
  )

  // Foto que termina de carregar aumenta a altura: se a pessoa estava no fim, continua no fim.
  el.mensagens.addEventListener(
    'load',
    (e) => {
      if (e.target instanceof HTMLImageElement && estado.coladoNoFim) el.mensagens.scrollTop = el.mensagens.scrollHeight
    },
    true,
  )

  el.mensagens.addEventListener('scroll', () => {
    estado.coladoNoFim = pertoDoFim()
    if (estado.coladoNoFim) el.descer.hidden = true
  })

  el.descer.addEventListener('click', () => {
    descerAteOFim()
    if (estado.aberta && estado.aberta.naoLidas > 0) void marcarComoLida(estado.aberta.id)
  })

  // Cliques dentro da conversa e do painel de pedidos: copiar, ampliar, ir para a citada.
  const aoClicarConteudo = (e: MouseEvent) => {
    const alvo = e.target as HTMLElement
    const anteriores = alvo.closest<HTMLButtonElement>('#atd-anteriores')
    if (anteriores) {
      void carregarAnteriores(anteriores)
      return
    }
    const copiavel = alvo.closest<HTMLElement>('[data-copiar]')
    if (copiavel?.dataset.copiar) {
      void copiar(copiavel.dataset.copiar)
      return
    }
    const foto = alvo.closest<HTMLElement>('[data-ampliar]')
    if (foto?.dataset.ampliar) {
      if (foto.classList.contains('is-quebrada')) {
        // Clique numa foto que falhou tenta carregar de novo em vez de ampliar o vazio.
        const img = foto.querySelector('img')
        foto.classList.remove('is-quebrada')
        if (img) {
          img.dataset.tentativas = '0'
          img.src = `${foto.dataset.ampliar}#r=${Date.now()}`
        }
        return
      }
      openImageLightbox(foto.dataset.ampliar, 'Foto')
      return
    }
    const citada = alvo.closest<HTMLElement>('[data-ir]')
    if (citada?.dataset.ir) {
      const original = el.mensagens.querySelector<HTMLElement>(`[data-mid="${citada.dataset.ir}"]`)
      if (!original) {
        avisar('A mensagem respondida é mais antiga — carregue as anteriores')
        return
      }
      original.scrollIntoView({ block: 'center', behavior: 'smooth' })
      original.classList.add('is-destacada')
      window.setTimeout(() => original.classList.remove('is-destacada'), 1600)
    }
  }
  el.mensagens.addEventListener('click', aoClicarConteudo)
  el.pedidosLista.addEventListener('click', aoClicarConteudo)

  pegar<HTMLButtonElement>('atd-voltar').addEventListener('click', voltarParaLista)
  el.chatNome.addEventListener('click', () => {
    if (estado.aberta?.nome) void copiar(estado.aberta.nome)
  })
  el.acaoResolver.addEventListener('click', () => void alternarResolvida())
  el.acaoNaoLida.addEventListener('click', () => void marcarNaoLida())
  el.acaoFixar.addEventListener('click', () => void alternarFixada())
  el.acaoPedidos.addEventListener('click', () => gavetaDePedidos(true))
  pegar<HTMLButtonElement>('atd-fechar-pedidos').addEventListener('click', () => gavetaDePedidos(false))
  pegar<HTMLElement>('atd-fundo-gaveta').addEventListener('click', () => gavetaDePedidos(false))

  el.form.addEventListener('submit', (e) => {
    e.preventDefault()
    void enviar()
  })

  el.texto.addEventListener('input', () => {
    ajustarAlturaDoTexto()
    if (estado.abertaId) guardarRascunho(estado.abertaId, el.texto.value)
  })

  // Enter envia e Shift+Enter quebra linha. No celular o Enter do teclado quebra linha
  // (lá o envio é pelo botão), como nos aplicativos de conversa.
  el.texto.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
    if (window.matchMedia('(pointer: coarse)').matches) return
    e.preventDefault()
    void enviar()
  })

  el.texto.addEventListener('paste', (e) => {
    const itens = e.clipboardData?.items
    if (!itens) return
    for (const item of itens) {
      if (!item.type.startsWith('image/')) continue
      const arquivo = item.getAsFile()
      if (!arquivo) continue
      e.preventDefault()
      void prepararFoto(arquivo)
      return
    }
  })

  el.arquivo.addEventListener('change', () => {
    const arquivo = el.arquivo.files?.[0]
    if (arquivo) void prepararFoto(arquivo)
  })

  pegar<HTMLButtonElement>('atd-foto-cancelar').addEventListener('click', limparFoto)

  // Arrastar uma imagem para cima da conversa também anexa.
  el.chat.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
  })
  el.chat.addEventListener('drop', (e) => {
    const arquivo = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'))
    if (!arquivo) return
    e.preventDefault()
    void prepararFoto(arquivo)
  })

  window.addEventListener('hashchange', () => {
    const id = idDoHash()
    if (id) {
      void abrirConversa(id)
    } else {
      hashEmpurrado = false
      if (estado.abertaId) fecharConversa()
    }
  })

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    // Foto ampliada, confirmação ou o painel da mensagem do pedido: o Esc é de quem está por cima.
    if (document.querySelector('.lightbox-overlay, .modal-overlay, .atd-modal-fundo')) return
    if (el.raiz.classList.contains('atd-gaveta-aberta')) gavetaDePedidos(false)
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void pulso()
  })
  window.setInterval(() => void pulso(), 5000)
}

function montar(raiz: HTMLElement): void {
  raiz.innerHTML = HTML_DA_TELA
  el = {
    raiz: pegar('atd'),
    sync: pegar('atd-sync'),
    btnAtualizar: pegar('atd-atualizar'),
    btnMsgPedido: pegar('atd-msg-pedido'),
    seloMsgPedido: pegar('atd-mp-selo'),
    busca: pegar('atd-busca'),
    filtros: pegar('atd-filtros'),
    quem: pegar('atd-quem'),
    ordem: pegar('atd-ordem'),
    novidades: pegar('atd-novidades'),
    itens: pegar('atd-itens'),
    vazio: pegar('atd-vazio'),
    chat: pegar('atd-chat'),
    chatAvatar: pegar('atd-chat-avatar'),
    chatNome: pegar('atd-chat-nome'),
    chatSub: pegar('atd-chat-sub'),
    acaoResolver: pegar('atd-acao-resolver'),
    acaoNaoLida: pegar('atd-acao-naolida'),
    acaoFixar: pegar('atd-acao-fixar'),
    acaoPedidos: pegar('atd-acao-pedidos'),
    mensagens: pegar('atd-mensagens'),
    descer: pegar('atd-descer'),
    fotoPendente: pegar('atd-foto-pendente'),
    fotoPrevia: pegar('atd-foto-previa'),
    form: pegar('atd-escrever'),
    arquivo: pegar('atd-arquivo'),
    texto: pegar('atd-texto'),
    enviar: pegar('atd-enviar'),
    pedidosTitulo: pegar('atd-pedidos-titulo'),
    pedidosLista: pegar('atd-pedidos-lista'),
    aviso: pegar('atd-aviso'),
  }
  lerFiltrosSalvos()
  renderFiltros()
  renderPedidos()
  el.itens.innerHTML = '<div class="atd-lista-fim">Carregando as conversas…</div>'
  ligarEventos()
  void carregarLista().then(() => pulso())
  const inicial = idDoHash()
  if (inicial) void abrirConversa(inicial)
}

async function iniciar(): Promise<void> {
  const raiz = document.querySelector<HTMLElement>('#app')!
  let logado = false
  try {
    logado = await checkAuth()
  } catch {
    raiz.innerHTML = '<div class="atd-sem-acesso">Não foi possível falar com o servidor. Recarregue a página.</div>'
    return
  }
  if (!logado) {
    mostrarLogin(() => void iniciar())
    return
  }
  if (isReviewSession() || isIaSession()) {
    raiz.innerHTML = '<div class="atd-sem-acesso">Este acesso não inclui o atendimento. <a href="/">Voltar</a></div>'
    return
  }
  montar(raiz)
}

void iniciar()
