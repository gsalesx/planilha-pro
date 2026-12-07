import './style.css'
import { acompanharTecladoVirtual } from './viewport-movel'

import {
  AuthRequiredError,
  checkAuth,
  createOrder,
  createWorkbook,
  isIaSession,
  isReviewSession,
  deleteImage,
  deleteOrdersBySheetDate,
  fetchWorkbook,
  logout,
  patchOrderDelta,
  patchOrdersStatus,
  replaceWorkbook,
  serverWorkbookToLocal,
  linkShopeeConversationsScanChunk,
  fetchMarketplaceLinkedBuyerUsernames,
  fetchShopeeLinkStatus,
  clearShopeeBuyerChats,
  uploadImage,
  sendMarketplacePreview,
  sendMarketplaceTextToBuyer,
  fetchShippingLabel,
  importShopeeOrdersXlsx,
  type OrderStyleDelta,
} from './api'
import {
  openAlertDialog,
  openBaixarAprovadosDialog,
  openCalendarPickerDialog,
  openCancelamentoAlertDialog,
  openConfirmDialog,
  openPromptDialog,
  openPreviewPickerDialog,
  openTextareaDialog,
} from './dialog'
import {
  GridView,
  MODEL_COLUMN_INDEX,
  RECIPIENT_COLUMN_INDEX,
  type GridViewState,
} from './grid'
import { showLoginScreen } from './login'
import { formatHitRef, highlightMatch, searchWorkbook, type SearchHit } from './search'
import { STATUS_COLUMN_INDEX, PREVIEW_SENT_STATUS } from './status'
import type { CellValue, SheetData, WorkbookData } from './types'
import { showWorkbooksList } from './workbooks-list'
import {
  channelOfWorkbook,
  isMarketplaceWorkbookId,
  isShopeeWorkbookId,
  isWhatsappWorkbookId,
  SHEET_SWITCH_TARGETS,
  marketplaceDef,
  REVIEW_WORKBOOK_ID,
  marketplaceStatusMatchValues,
} from './shopee-workbook'
import { openShopeeChatPanel } from './shopee-chat-panel'
import { openConferencia } from './conferencia'
import { FIXED_HEADERS, parseXlsx } from './xlsx-parser'

acompanharTecladoVirtual()

const POLL_INTERVAL_MS = 8000
const ID_COL = 0
const PRODUCT_COL = 1
const QTY_COL = 3
const BUYER_USERNAME_COL = 4

let workbook: WorkbookData | null = null
let grid: GridView
let serverUpdatedAt = 0
let pollTimer: number | null = null
let searchTimer: number | null = null
let lastSearchHits: SearchHit[] = []
let searchHighlightIndex = -1
let currentWorkbookId: string | null = null

interface PendingMutation {
  id: string
  workbookId: string
  kind: 'cell' | 'style' | 'comment' | 'image'
  orderId: string
  rowIndex: number
  col: number
  sheetDate?: string
  description: string
  error: string
  createdAt: number
}

function el<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector)
  if (!node) throw new Error(`Elemento não encontrado: ${selector}`)
  return node
}

function buildShell() {
  const app = el<HTMLDivElement>('#app')
  app.innerHTML = `
    <div class="app">
      <header class="app-header">
        <button type="button" class="btn-icone-movel" id="menu-movel-btn" aria-label="Abrir menu" aria-controls="menu-movel" aria-expanded="false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none" /></svg>
        </button>
        <button class="btn btn-back" id="back-btn" title="Voltar para Minhas planilhas">← Voltar</button>
        <h1>Planilha Pro</h1>
        <span class="review-badge" id="review-badge" hidden>Avaliação</span>
        <span class="filename" id="filename">Relatórios</span>
        <div class="gaveta-movel gaveta-movel-esq" id="menu-movel" role="dialog" aria-modal="true" aria-label="Menu">
        <div class="gaveta-movel-topo"><span>Menu</span><button type="button" class="gaveta-movel-fechar" data-fechar-gaveta aria-label="Fechar menu">×</button></div>
        <button type="button" class="gaveta-movel-voltar" id="menu-movel-voltar">← Minhas planilhas</button>
        <p class="gaveta-movel-secao">Loja</p>
        <nav class="sheet-switch" id="sheet-switch" aria-label="Trocar planilha">
          ${SHEET_SWITCH_TARGETS.map(
            (target) =>
              `<button type="button" class="sheet-switch-btn" data-workbook="${target.id}">${target.label}</button>`,
          ).join('')}
        </nav>
        <div class="search-box">
          <span class="search-icon">⌕</span>
          <input id="search-input" type="search" placeholder="Buscar em toda a planilha..." autocomplete="off" />
          <span class="search-count" id="search-count" hidden></span>
          <div class="search-results" id="search-results" hidden></div>
        </div>
        <p class="gaveta-movel-secao">Planilha</p>
        <div class="toolbar-actions">
          <label class="btn btn-primary" id="xlsx-update-label" title="Carrega um novo XLSX preservando edições manuais por ID do pedido">
            <input type="file" id="file-input" accept=".xlsx,.xls" hidden />
            ⟳ Atualizar Planilha
          </label>
          <label class="btn" id="xlsx-photos-label" title="Atualiza só as fotos a partir de um XLSX, casando por ID do pedido. Pedidos sem match são ignorados.">
            <input type="file" id="photos-input" accept=".xlsx,.xls" hidden />
            🖼 Atualizar Fotos
          </label>
          <label class="btn btn-primary" id="shopee-xlsx-import-label" hidden title="Importa o XLSX exportado no Seller Center (Pedidos > Exportar). Cria pedidos novos e atualiza nome, status Shopee e itens dos existentes.">
            <input type="file" id="shopee-xlsx-input" accept=".xlsx,.xls" hidden />
            ⟳ Importar XLSX Shopee
          </label>
          <button type="button" class="btn btn-primary" id="shopee-link-conversations-btn" hidden title="Cruza username da col E com to_name do chat Shopee e grava conversation_id (não altera a planilha)">
            💬 Vincular conversas Shopee
          </button>
          <button type="button" class="btn" id="baixar-aprovados-data-btn" hidden title="Baixa as artes dos pedidos Aprovado da data selecionada (usa o cache se já foram geradas)">
            ⬇ Baixar aprovados (data)
          </button>
          <button type="button" class="btn btn-primary" id="wpp-new-order-btn" hidden title="Inclui um pedido nesta data para preencher na mão">
            + Novo pedido
          </button>
          <button class="btn" id="logout-btn" title="Sair">Sair</button>
        </div>
        </div>
        <button type="button" class="btn-icone-movel btn-filtro-movel" id="filtro-movel-btn" aria-label="Filtros" aria-controls="filtro-movel" aria-expanded="false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none" /></svg>
          <span class="filtro-movel-resumo" id="filtro-movel-resumo"></span>
        </button>
      </header>
      <div id="shopee-action-banner" class="shopee-action-banner" hidden role="status" aria-live="polite"></div>
      <div class="etiqueta-bar" role="toolbar" aria-label="Etiquetas">
        <span id="selection-count" style="font-size:12px;color:#475569;font-weight:600;">1 linha selecionada</span>
        <button type="button" class="pending-mutations-btn" id="pending-mutations-btn" hidden>Pendências: 0</button>
        <button type="button" class="btn btn-primary conferencia-btn" id="conferencia-btn" title="Conferir pedido por pedido com a prévia grande (setas do teclado). Começa no pedido selecionado.">📦 Conferência</button>
        <span style="margin-right:auto"></span>
        <div class="zoom-controls" role="group" aria-label="Zoom da planilha">
          <button type="button" class="zoom-btn" id="zoom-out" title="Diminuir zoom" aria-label="Diminuir zoom">−</button>
          <span class="zoom-display" id="zoom-display">100%</span>
          <button type="button" class="zoom-btn" id="zoom-in" title="Aumentar zoom" aria-label="Aumentar zoom">+</button>
        </div>
        <span class="etiqueta-bar-divider" aria-hidden="true"></span>
        <div class="gaveta-movel gaveta-movel-dir" id="filtro-movel" role="dialog" aria-modal="true" aria-label="Filtros">
        <div class="gaveta-movel-topo"><span>Filtros</span><button type="button" class="gaveta-movel-fechar" data-fechar-gaveta aria-label="Fechar filtros">×</button></div>
        <div class="date-select-wrap" id="shopee-status-filter-wrap" hidden>
          <label class="date-select-label" for="shopee-status-select">Status:</label>
          <select class="date-select" id="shopee-status-select"></select>
        </div>
        <div class="date-select-wrap" id="date-select-wrap" hidden>
          <label class="date-select-label" for="date-select">Data:</label>
          <select class="date-select" id="date-select"></select>
          <button type="button" class="date-delete-btn" id="date-delete-btn" title="Apagar todos os pedidos desta data" aria-label="Apagar data">🗑</button>
        </div>
        <span class="etiqueta-controls" id="etiqueta-controls">
          <span class="etiqueta-bar-divider" aria-hidden="true"></span>
          <span class="etiqueta-bar-label">Etiqueta:</span>
          <button class="etiqueta-btn" data-bg="#93c5fd" title="Marcar como Etiqueta">
            <span class="etiqueta-dot" style="background:#93c5fd"></span>Etiqueta
          </button>
          <button class="etiqueta-btn" data-bg="#fde047" title="Marcar como Faltando">
            <span class="etiqueta-dot" style="background:#fde047"></span>Faltando
          </button>
          <button class="etiqueta-btn" data-bg="#86efac" title="Marcar como Correto">
            <span class="etiqueta-dot" style="background:#86efac"></span>Correto
          </button>
          <button class="etiqueta-btn" data-bg="#fca5a5" title="Marcar como Erro">
            <span class="etiqueta-dot" style="background:#fca5a5"></span>Erro
          </button>
          <button class="etiqueta-btn" data-bg="#c084fc" title="Marcar como Conjuntos">
            <span class="etiqueta-dot" style="background:#c084fc"></span>Conjuntos
          </button>
          <button class="etiqueta-btn etiqueta-clear" data-bg="" title="Remover etiqueta">
            <span class="etiqueta-dot etiqueta-dot-empty"></span>Limpar
          </button>
        </span>
        <p class="filtro-movel-dica">A etiqueta vale para a linha selecionada na lista.</p>
        </div>
      </div>
      <div class="sheet-wrap" id="sheet-root"></div>
      <div class="status-bar">
        <span id="status-text">Pronto</span>
        <span class="spacer"></span>
        <span id="status-counts"></span>
      </div>
      <div class="gaveta-movel-fundo" id="gaveta-movel-fundo" hidden></div>
    </div>
  `
  ligarGavetasMoveis()
}

/**
 * Celular: menu ☰ (lojas, importar, baixar, sair) à esquerda e filtro (data, status,
 * etiquetas) à direita. No computador as gavetas são `display: contents` e nada disso
 * aparece — os mesmos elementos ficam no cabeçalho como sempre.
 */
function ligarGavetasMoveis(): void {
  const fundo = el<HTMLDivElement>('#gaveta-movel-fundo')
  const botoes: Record<'menu' | 'filtro', HTMLButtonElement> = {
    menu: el<HTMLButtonElement>('#menu-movel-btn'),
    filtro: el<HTMLButtonElement>('#filtro-movel-btn'),
  }
  const fechar = () => {
    delete document.body.dataset.gaveta
    fundo.hidden = true
    botoes.menu.setAttribute('aria-expanded', 'false')
    botoes.filtro.setAttribute('aria-expanded', 'false')
  }
  const abrir = (qual: 'menu' | 'filtro') => {
    if (document.body.dataset.gaveta === qual) {
      fechar()
      return
    }
    fechar()
    document.body.dataset.gaveta = qual
    fundo.hidden = false
    botoes[qual].setAttribute('aria-expanded', 'true')
  }
  botoes.menu.addEventListener('click', () => abrir('menu'))
  botoes.filtro.addEventListener('click', () => abrir('filtro'))
  fundo.addEventListener('click', fechar)
  document.querySelectorAll<HTMLButtonElement>('[data-fechar-gaveta]').forEach((b) => b.addEventListener('click', fechar))
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && document.body.dataset.gaveta) fechar()
  })
  el<HTMLButtonElement>('#menu-movel-voltar').addEventListener('click', () => {
    fechar()
    el<HTMLButtonElement>('#back-btn').click()
  })
  // Escolheu uma loja ou uma ação do menu: fecha pra mostrar o resultado.
  el<HTMLDivElement>('#menu-movel').addEventListener('click', (ev) => {
    const alvo = (ev.target as HTMLElement).closest('.sheet-switch-btn, .toolbar-actions .btn')
    if (alvo) fechar()
  })
  // Trocou a data ou o status: fecha e mostra a lista filtrada.
  el<HTMLDivElement>('#filtro-movel').addEventListener('change', (ev) => {
    if ((ev.target as HTMLElement).matches('select')) fechar()
  })
  window.matchMedia('(max-width: 640px)').addEventListener('change', (ev) => {
    if (!ev.matches) fechar()
  })

  // O botão do filtro mostra a data escolhida (ex.: "01-12"), pra saber o que está na tela.
  const data = el<HTMLSelectElement>('#date-select')
  const resumo = el<HTMLSpanElement>('#filtro-movel-resumo')
  const atualizarResumo = () => {
    const visivel = !el<HTMLDivElement>('#date-select-wrap').hidden
    const texto = visivel ? (data.selectedOptions[0]?.textContent ?? '').trim() : ''
    // "01-12-2026 Seg" → "01/12"
    const m = texto.match(/^(\d{2})-(\d{2})-\d{4}/)
    resumo.textContent = m ? `${m[1]}/${m[2]}` : ''
  }
  data.addEventListener('change', atualizarResumo)
  new MutationObserver(atualizarResumo).observe(data, { childList: true, subtree: true, attributes: true })
  new MutationObserver(atualizarResumo).observe(el<HTMLDivElement>('#date-select-wrap'), { attributes: true, attributeFilter: ['hidden'] })
  atualizarResumo()
}

function setStatusText(text: string) {
  el<HTMLSpanElement>('#status-text').textContent = text
}

function setToolbarBtnVisible(node: HTMLElement | null, visible: boolean) {
  if (!node) return
  node.hidden = !visible
  node.style.display = visible ? '' : 'none'
}

function setShopeeActionBanner(
  message: string,
  tone: 'loading' | 'success' | 'error' | 'hidden',
) {
  const banner = document.querySelector<HTMLDivElement>('#shopee-action-banner')
  if (!banner) return
  if (tone === 'hidden') {
    banner.hidden = true
    banner.textContent = ''
    delete banner.dataset.tone
    return
  }
  banner.hidden = false
  banner.dataset.tone = tone
  banner.textContent = message
}

function setFilename(text: string) {
  el<HTMLSpanElement>('#filename').textContent = text
}

function renderSheetLoading() {
  grid.setLoading(true)
}

function stopSheetLoading() {
  grid.setLoading(false)
}

function updateStatusCounts() {
  const sheet = grid.getActiveSheet()
  const target = el<HTMLSpanElement>('#status-counts')
  if (!sheet) {
    target.textContent = ''
    return
  }
  const visible = grid.getVisibleRowCount()
  const total = sheet.rows.length
  target.textContent = visible === total ? `${total} pedidos` : `${visible} de ${total} pedidos`
}

const PENDING_MUTATIONS_KEY_PREFIX = 'planilha-pro-pending-mutations'

function pendingMutationsKey(workbookId = currentWorkbookId): string | null {
  return workbookId ? `${PENDING_MUTATIONS_KEY_PREFIX}:${workbookId}` : null
}

function readPendingMutations(): PendingMutation[] {
  const key = pendingMutationsKey()
  if (!key) return []
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '[]') as PendingMutation[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writePendingMutations(items: PendingMutation[]) {
  const key = pendingMutationsKey()
  if (!key) return
  try {
    localStorage.setItem(key, JSON.stringify(items))
  } catch {
    // Se o navegador bloquear storage, ainda mantemos a UI funcionando.
  }
  updatePendingMutationsButton()
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error || 'Erro desconhecido')
}

function addPendingMutation(input: Omit<PendingMutation, 'id' | 'workbookId' | 'error' | 'createdAt'> & { error: unknown }) {
  if (!currentWorkbookId) return
  const items = readPendingMutations()
  items.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    workbookId: currentWorkbookId,
    kind: input.kind,
    orderId: input.orderId,
    rowIndex: input.rowIndex,
    col: input.col,
    sheetDate: input.sheetDate,
    description: input.description,
    error: errorMessage(input.error),
    createdAt: Date.now(),
  })
  writePendingMutations(items.slice(0, 50))
}

function removePendingMutation(id: string) {
  writePendingMutations(readPendingMutations().filter((item) => item.id !== id))
}

function updatePendingMutationsButton() {
  const button = document.querySelector<HTMLButtonElement>('#pending-mutations-btn')
  if (!button) return
  const count = readPendingMutations().length
  button.hidden = count === 0
  button.textContent = `Pendências: ${count}`
}

function navigateToPendingMutation(item: PendingMutation) {
  if (!workbook) return
  const sheetId = workbook.sheetOrder[0]
  const sheet = workbook.sheets[sheetId]
  if (!sheet) return
  const rowIndex = sheet.rows.findIndex((row) => String(row[ID_COL] ?? '').trim() === item.orderId)
  if (rowIndex < 0) {
    setStatusText('Pedido da pendência não está na planilha atual')
    return
  }
  const sheetDate = sheet.rowDates?.[rowIndex]
  if (sheetDate && grid.getDateFilter() !== sheetDate) {
    grid.setDateFilter(sheetDate)
    setUrlDate(sheetDate)
    renderDateSelect()
  }
  grid.navigateTo(sheetId, rowIndex, item.col)
  setStatusText('Pendência localizada')
}

function openPendingMutationsPanel() {
  const items = readPendingMutations()
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay'
  overlay.innerHTML = `
    <div class="modal-card pending-mutations-panel" role="dialog" aria-modal="true" aria-labelledby="pending-mutations-title">
      <h2 id="pending-mutations-title">Pendências locais</h2>
      <p>Alterações que falharam neste navegador para conferência.</p>
      <div class="pending-mutations-list">
        ${items.length === 0 ? '<div class="pending-mutations-empty">Nenhuma pendência.</div>' : items.map((item) => `
          <div class="pending-mutations-item" data-id="${escapeHtml(item.id)}">
            <div>
              <strong>${escapeHtml(item.description)}</strong>
              <span>Pedido ${escapeHtml(item.orderId)} · coluna ${item.col + 1}</span>
              <small>${new Date(item.createdAt).toLocaleString('pt-BR')} · ${escapeHtml(item.error)}</small>
            </div>
            <div class="pending-mutations-actions">
              <button type="button" class="btn pending-go">Ir para célula</button>
              <button type="button" class="btn pending-remove">Remover</button>
            </div>
          </div>
        `).join('')}
      </div>
      <div class="modal-actions">
        <button type="button" class="btn btn-primary pending-close">Fechar</button>
      </div>
    </div>
  `
  const close = () => overlay.remove()
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close()
  })
  overlay.querySelector<HTMLButtonElement>('.pending-close')?.addEventListener('click', close)
  overlay.querySelectorAll<HTMLElement>('.pending-mutations-item').forEach((node) => {
    const id = node.dataset.id
    const item = items.find((entry) => entry.id === id)
    if (!id || !item) return
    node.querySelector<HTMLButtonElement>('.pending-go')?.addEventListener('click', () => {
      close()
      navigateToPendingMutation(item)
    })
    node.querySelector<HTMLButtonElement>('.pending-remove')?.addEventListener('click', () => {
      removePendingMutation(id)
      node.remove()
      if (readPendingMutations().length === 0) close()
    })
  })
  document.body.appendChild(overlay)
}

function bindPendingMutationsButton() {
  el<HTMLButtonElement>('#pending-mutations-btn').addEventListener('click', openPendingMutationsPanel)
  updatePendingMutationsButton()
}

/* ===========================================================
   Zoom da planilha
   =========================================================== */

const ZOOM_KEY = 'planilha-zoom'
const ZOOM_MIN = 0.6
const ZOOM_MAX = 2.4
const ZOOM_STEP = 0.1
let currentZoom = 1

function loadZoom() {
  const raw = localStorage.getItem(ZOOM_KEY)
  if (!raw) return
  const v = parseFloat(raw)
  if (Number.isFinite(v) && v >= ZOOM_MIN && v <= ZOOM_MAX) currentZoom = v
}

function applyZoom() {
  document.documentElement.style.setProperty('--sheet-zoom', String(currentZoom))
  try {
    localStorage.setItem(ZOOM_KEY, String(currentZoom))
  } catch {
    // ignore (modo privado, etc)
  }
  const display = document.querySelector<HTMLSpanElement>('#zoom-display')
  if (display) display.textContent = `${Math.round(currentZoom * 100)}%`
  const zoomOut = document.querySelector<HTMLButtonElement>('#zoom-out')
  const zoomIn = document.querySelector<HTMLButtonElement>('#zoom-in')
  if (zoomOut) zoomOut.disabled = currentZoom <= ZOOM_MIN + 1e-6
  if (zoomIn) zoomIn.disabled = currentZoom >= ZOOM_MAX - 1e-6
}

function clampZoom(v: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(v * 10) / 10))
}

function bindZoomControls() {
  el<HTMLButtonElement>('#zoom-out').addEventListener('click', () => {
    currentZoom = clampZoom(currentZoom - ZOOM_STEP)
    applyZoom()
  })
  el<HTMLButtonElement>('#zoom-in').addEventListener('click', () => {
    currentZoom = clampZoom(currentZoom + ZOOM_STEP)
    applyZoom()
  })
  applyZoom()
}

const WEEKDAY_FMT = new Intl.DateTimeFormat('pt-BR', { weekday: 'short' })

function parseSheetDate(raw: string): Date | null {
  // Aceita DD-MM-YYYY (formato novo), DD_MM_YYYY e YYYY_MM_DD (legados).
  let m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw)
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]))
  m = /^(\d{2})_(\d{2})_(\d{4})$/.exec(raw)
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]))
  m = /^(\d{4})_(\d{2})_(\d{2})/.exec(raw)
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return null
}

function sortDates(dates: string[]): string[] {
  return [...dates].sort((a, b) => {
    const da = parseSheetDate(a)?.getTime() ?? 0
    const db = parseSheetDate(b)?.getTime() ?? 0
    return da - db
  })
}

/** Sempre exibe DD-MM-YYYY Dia mesmo pra dados antigos salvos com underscores. */
function formatDateForDisplay(raw: string): string {
  const date = parseSheetDate(raw)
  if (!date || Number.isNaN(date.getTime())) return raw
  const dd = String(date.getDate()).padStart(2, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const yyyy = date.getFullYear()
  const weekday = WEEKDAY_FMT.format(date).replace(/\.$/, '')
  const weekdayLabel = weekday.charAt(0).toUpperCase() + weekday.slice(1)
  return `${dd}-${mm}-${yyyy} ${weekdayLabel}`
}

function formatDateForUrl(raw: string): string {
  const date = parseSheetDate(raw)
  if (!date || Number.isNaN(date.getTime())) return raw
  const dd = String(date.getDate()).padStart(2, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const yyyy = date.getFullYear()
  return `${dd}-${mm}-${yyyy}`
}

function getUrlDate(): string | null {
  const raw = new URLSearchParams(location.search).get('date')?.trim()
  return raw ? formatDateForUrl(raw) : null
}

function setUrlDate(date: string | null) {
  const url = new URL(location.href)
  if (date) url.searchParams.set('date', formatDateForUrl(date))
  else url.searchParams.delete('date')
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

function applyUrlDateFilter() {
  const requested = getUrlDate()
  if (!requested) return
  const match = grid.getAvailableDates().find((d) => formatDateForUrl(d) === requested)
  if (!match) {
    setUrlDate(null)
    return
  }
  if (grid.getDateFilter() !== match) grid.setDateFilter(match)
  setUrlDate(match)
}

function getUrlWorkbookId(): string | null {
  const raw = new URLSearchParams(location.search).get('workbook')?.trim()
  return raw || null
}

function setUrlWorkbookId(workbookId: string | null) {
  const url = new URL(location.href)
  if (workbookId) {
    url.searchParams.set('workbook', workbookId)
  } else {
    url.searchParams.delete('workbook')
    url.searchParams.delete('date')
    url.searchParams.delete('modelo')
    url.searchParams.delete('status')
    url.searchParams.delete('sort')
  }
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

function getUrlGridViewState(): GridViewState {
  const params = new URLSearchParams(location.search)
  const filters: GridViewState['filters'] = []
  const modelos = params.getAll('modelo')
  const statuses = params.getAll('status')
  if (modelos.length > 0) filters.push({ col: MODEL_COLUMN_INDEX, values: modelos })
  if (statuses.length > 0) filters.push({ col: STATUS_COLUMN_INDEX, values: statuses })

  const sortRaw = params.get('sort')
  const sortMatch = /^(\d+):(asc|desc)$/.exec(sortRaw ?? '')
  return {
    filters,
    sort: sortMatch
      ? { col: Number(sortMatch[1]), dir: sortMatch[2] as 'asc' | 'desc' }
      : null,
  }
}

function setUrlGridViewState(state: GridViewState) {
  const url = new URL(location.href)
  url.searchParams.delete('modelo')
  url.searchParams.delete('status')
  url.searchParams.delete('sort')

  for (const filter of state.filters) {
    const param = filter.col === MODEL_COLUMN_INDEX
      ? 'modelo'
      : filter.col === STATUS_COLUMN_INDEX
        ? 'status'
        : null
    if (!param) continue
    for (const value of filter.values) url.searchParams.append(param, value)
  }
  if (state.sort) url.searchParams.set('sort', `${state.sort.col}:${state.sort.dir}`)
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

function applyUrlGridViewState() {
  grid.setViewState(getUrlGridViewState())
  setUrlGridViewState(grid.getViewState())
}

const CUSTOM_DATE_VALUE = '__custom__'

function renderDateSelect() {
  const wrap = el<HTMLDivElement>('#date-select-wrap')
  const select = el<HTMLSelectElement>('#date-select')
  const deleteBtn = el<HTMLButtonElement>('#date-delete-btn')
  const allDates = grid.getAvailableDates()
  if (allDates.length === 0) {
    wrap.hidden = true
    select.innerHTML = ''
    setUrlDate(null)
    return
  }
  wrap.hidden = false
  const active = grid.getDateFilter()
  const mpDef = marketplaceDef(currentWorkbookId ?? '')

  if (!mpDef) {
    const sorted = sortDates(allDates)
    select.innerHTML = sorted
      .map((d) => `<option value="${d}"${d === active ? ' selected' : ''}>${formatDateForDisplay(d)}</option>`)
      .join('')
    select.onchange = () => {
      grid.setDateFilter(select.value)
      setUrlDate(select.value)
      updateStatusCounts()
    }
  } else {
    // Quick-list: só datas com pedido "a enviar" + a data ativa (se for outra,
    // ex.: chegou via busca/pendência) + "Personalizado" abrindo o calendário com TODAS as datas.
    const readyDates = sortDates(
      grid.getAvailableDatesForColumnValue(
        mpDef.statusColumnIndex,
        marketplaceStatusMatchValues(mpDef.id, mpDef.defaultStatusFilter),
      ),
    )
    const quickDates = active && !readyDates.includes(active) ? sortDates([...readyDates, active]) : readyDates
    select.innerHTML =
      quickDates
        .map((d) => `<option value="${d}"${d === active ? ' selected' : ''}>${formatDateForDisplay(d)}</option>`)
        .join('') + `<option value="${CUSTOM_DATE_VALUE}">Personalizado…</option>`

    select.onchange = () => {
      if (select.value === CUSTOM_DATE_VALUE) {
        select.value = active ?? ''
        openCalendarPickerDialog({
          title: 'Escolher data',
          availableDates: sortDates(allDates),
          initialDate: active,
          onSelect: (date) => {
            grid.setDateFilter(date)
            setUrlDate(date)
            updateStatusCounts()
            renderDateSelect()
          },
        })
        return
      }
      grid.setDateFilter(select.value)
      setUrlDate(select.value)
      updateStatusCounts()
    }
  }

  deleteBtn.onclick = () => {
    const date = grid.getDateFilter()
    if (!date || !currentWorkbookId) return
    const sheet = grid.getActiveSheet()
    const count = (sheet?.rowDates ?? []).filter((d) => d === date).length
    openConfirmDialog({
      title: `Apagar data ${formatDateForDisplay(date)}?`,
      body: `Vai apagar <strong>${count} pedido${count === 1 ? '' : 's'}</strong> desta data (e suas fotos). A data sai do seletor. Esta ação não pode ser desfeita.`,
      confirmLabel: 'Apagar',
      danger: true,
      onConfirm: async () => {
        setStatusText(`Apagando data ${date}...`)
        try {
          const result = await deleteOrdersBySheetDate(currentWorkbookId!, date)
          await refreshFromServer({ force: true })
          setStatusText(`Data ${date} apagada (${result.deleted} pedidos removidos)`)
        } catch (error) {
          handleApiError(error, 'Falha ao apagar data')
        }
      },
    })
  }
}

/** Vale nas planilhas de marketplace — sobrevive ao grid.setWorkbook() (limpa filtros a cada poll). */
let currentMarketplaceStatusFilter = ''
/** true depois que a data padrão (1º dia "a enviar") já foi aplicada nesta sessão de enterWorkbook. */
let marketplaceDateDefaultApplied = false

function renderMarketplaceStatusSelect() {
  const wrap = el<HTMLDivElement>('#shopee-status-filter-wrap')
  const select = el<HTMLSelectElement>('#shopee-status-select')
  const mpDef = marketplaceDef(currentWorkbookId ?? '')
  if (!mpDef) {
    wrap.hidden = true
    return
  }
  wrap.hidden = false
  select.innerHTML = mpDef.statusFilterOptions.map(
    (opt) =>
      `<option value="${opt.value}"${opt.value === currentMarketplaceStatusFilter ? ' selected' : ''}>${opt.label}</option>`,
  ).join('')
  select.onchange = () => {
    currentMarketplaceStatusFilter = select.value
    grid.setColumnFilter(
      mpDef.statusColumnIndex,
      currentMarketplaceStatusFilter
        ? marketplaceStatusMatchValues(mpDef.id, currentMarketplaceStatusFilter)
        : null,
    )
    updateStatusCounts()
  }
  // Reaplica após poll/applyUrlGridViewState — o dropdown sozinho não restaura o filtro na grid.
  grid.setColumnFilter(
    mpDef.statusColumnIndex,
    currentMarketplaceStatusFilter
      ? marketplaceStatusMatchValues(mpDef.id, currentMarketplaceStatusFilter)
      : null,
  )
}

function getOrderId(rowIndex: number): string | null {
  if (!workbook) return null
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  const id = sheet?.rows[rowIndex]?.[ID_COL]
  return id == null ? null : String(id).trim() || null
}

function getOrderKey(rowIndex: number): string | null {
  if (!workbook) return null
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  return sheet?.rowKeys?.[rowIndex] ?? getOrderId(rowIndex)
}

type ChangeBatch = ReadonlyArray<{ row: number; col: number; value: CellValue }>

async function handleCellChange(changes: ChangeBatch) {
  if (!workbook || !currentWorkbookId || changes.length === 0) return
  const sheetId = grid.getActiveSheetId()
  if (!sheetId) return
  const sheet = workbook.sheets[sheetId]
  if (!sheet) return

  const byRow = new Map<number, Array<{ col: number; value: CellValue }>>()
  for (const { row, col, value } of changes) {
    if (!sheet.rows[row]) sheet.rows[row] = []
    sheet.rows[row][col] = value
    const list = byRow.get(row) ?? []
    list.push({ col, value })
    byRow.set(row, list)
  }
  grid.render()

  await Promise.all([...byRow.entries()].map(([row, cells]) =>
    enqueueMutation(async () => {
      if (!workbook || !currentWorkbookId) return
      const orderKey = getOrderKey(row)
      const orderId = getOrderId(row) ?? orderKey
      if (!orderKey) return
      try {
        await patchOrderDelta(currentWorkbookId, orderKey, { cells })
        setStatusText('Alteração salva')
      } catch (error) {
        addPendingMutation({
          kind: 'cell',
          orderId: orderId ?? '',
          rowIndex: row,
          col: cells[0]?.col ?? 0,
          sheetDate: sheet.rowDates?.[row] ?? '',
          description: `Alteração em ${cells.length} célula${cells.length === 1 ? '' : 's'}`,
          error,
        })
        handleApiError(error, 'Falha ao salvar alteração')
      }
    }),
  ))
}

function handleSelect(_ref: string, _value: CellValue, count: number) {
  el<HTMLSpanElement>('#selection-count').textContent =
    `${count} linha${count === 1 ? '' : 's'} selecionada${count === 1 ? '' : 's'}`
}

async function handleEtiqueta(color: string | null) {
  if (!workbook || !currentWorkbookId) return
  const sel = grid.getSelection()
  if (!sel) return
  const rows = getCurrentSelectedRows()
  const col = sel.col
  const stylePatch: OrderStyleDelta = color ? { col, bg: color } : { col, clearBg: true }
  grid.applyCellBackground(color)
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  await Promise.all(rows.map((row) =>
    enqueueMutation(async () => {
      if (!workbook || !currentWorkbookId) return
      const orderKey = getOrderKey(row)
      const orderId = getOrderId(row) ?? orderKey
      if (!orderKey) return
      try {
        await patchOrderDelta(currentWorkbookId, orderKey, { stylePatches: [stylePatch] })
        setStatusText('Etiqueta salva')
      } catch (error) {
        addPendingMutation({
          kind: 'style',
          orderId: orderId ?? '',
          rowIndex: row,
          col,
          sheetDate: sheet?.rowDates?.[row] ?? '',
          description: color ? 'Aplicar etiqueta' : 'Limpar etiqueta',
          error,
        })
        handleApiError(error, 'Falha ao salvar etiqueta')
      }
    }),
  ))
}

function handleCommentRequest(row: number, col: number) {
  if (!workbook || !currentWorkbookId || col !== RECIPIENT_COLUMN_INDEX) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const key = `${row}:${col}`
  const current = sheet.cellStyles?.[key]?.comment ?? ''
  openTextareaDialog({
    title: 'Comentário do destinatário',
    label: 'Comentário',
    defaultValue: current,
    confirmLabel: 'Salvar',
    onConfirm: async (value) => {
      const next = value.trim()
      const stylePatch: OrderStyleDelta = next ? { col, comment: next } : { col, clearComment: true }
      sheet.cellStyles ||= {}
      if (next) {
        sheet.cellStyles[key] = { ...(sheet.cellStyles[key] ?? {}), comment: next }
      } else {
        const style = sheet.cellStyles[key]
        if (style) {
          delete style.comment
          if (Object.keys(style).length === 0) delete sheet.cellStyles[key]
        }
      }
      grid.render()
      await enqueueMutation(async () => {
        if (!workbook || !currentWorkbookId) return
        const orderKey = getOrderKey(row)
        const orderId = getOrderId(row) ?? orderKey
        if (!orderKey) return
        try {
          await patchOrderDelta(currentWorkbookId, orderKey, { stylePatches: [stylePatch] })
          setStatusText('Comentário salvo')
        } catch (error) {
          addPendingMutation({
            kind: 'comment',
            orderId: orderId ?? '',
            rowIndex: row,
            col,
            sheetDate: sheet.rowDates?.[row] ?? '',
            description: next ? 'Salvar comentário' : 'Limpar comentário',
            error,
          })
          handleApiError(error, 'Falha ao salvar comentário')
        }
      })
    },
  })
}

function cellText(row: CellValue[], col: number): string {
  const v = row[col]
  return v == null ? '' : String(v).trim()
}

async function refreshLinkedBuyerChats() {
  if (!grid) return
  try {
    const channel = channelOfWorkbook(currentWorkbookId ?? '') ?? 'shopee'
    const usernames = await fetchMarketplaceLinkedBuyerUsernames(channel)
    grid.setLinkedChatUsernames(usernames)
  } catch {
    grid.setLinkedChatUsernames([])
  }
}

function listPreviewPhotoCols(sheet: SheetData, row: number): number[] {
  const cols = grid?.getPhotoColumnIndices() ?? []
  return cols.filter((col) => Boolean(sheet.images[`${row}:${col}`]))
}

async function sendPreviewForRow(row: number, photoCol: number, withMessage = false): Promise<void> {
  if (!workbook || !currentWorkbookId || !grid) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const orderKey = getOrderKey(row)
  if (!orderKey) {
    openAlertDialog({ title: 'Enviar prévia', body: 'Pedido sem ID.' })
    return
  }
  const workbookId = currentWorkbookId
  const buyerUsername = cellText(sheet.rows[row] ?? [], BUYER_USERNAME_COL)
  if (!buyerUsername) return

  setStatusText('Enviando prévia...')
  try {
    const channel = channelOfWorkbook(workbookId) ?? 'shopee'
    await withPollingPaused(async () => {
      await sendMarketplacePreview(channel, {
        username: buyerUsername,
        workbookId,
        orderKey,
        col: photoCol,
      })
    })
    if (!sheet.rows[row]) sheet.rows[row] = []
    sheet.rows[row]![STATUS_COLUMN_INDEX] = PREVIEW_SENT_STATUS
    grid.render()
    await enqueueMutation(async () => {
      if (!currentWorkbookId) return
      await patchOrderDelta(currentWorkbookId, orderKey, {
        cells: [{ col: STATUS_COLUMN_INDEX, value: PREVIEW_SENT_STATUS }],
      })
      setStatusText('Prévia enviada')
    })
    if (withMessage) {
      setStatusText('Enviando aviso de prazo...')
      await sendMarketplaceTextToBuyer(channel, { username: buyerUsername, aviso: 'prazo_previa' })
      setStatusText('Prévia + aviso de prazo enviados')
    }
  } catch (error) {
    handleApiError(error, 'Falha ao enviar prévia')
    throw error
  }
}

function handlePreviewRequest(row: number, col: number, withMessage = false) {
  if (!workbook || col !== RECIPIENT_COLUMN_INDEX) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const cells = sheet.rows[row]
  if (!cells) return
  const buyerUsername = cellText(cells, BUYER_USERNAME_COL)
  if (!buyerUsername) return
  if (!grid?.getLinkedChatUsernames().has(buyerUsername.toLowerCase())) {
    openAlertDialog({ title: 'Enviar prévia', body: 'Chat não vinculado.' })
    return
  }
  const photoCols = listPreviewPhotoCols(sheet, row)
  if (photoCols.length === 0) {
    openAlertDialog({ title: 'Enviar prévia', body: 'Esta linha não tem foto.' })
    return
  }
  if (photoCols.length === 1) {
    void sendPreviewForRow(row, photoCols[0]!, withMessage).catch(() => {})
    return
  }
  openPreviewPickerDialog({
    title: withMessage ? 'Enviar prévia + aviso de prazo' : 'Enviar prévia',
    items: photoCols.map((photoCol) => {
      const img = sheet.images[`${row}:${photoCol}`]!
      const header = String(sheet.headers[photoCol] ?? '').trim() || `Coluna ${photoCol + 1}`
      return { col: photoCol, label: header, imageUrl: img.url ?? '' }
    }).filter((item) => item.imageUrl),
    onSend: (item) => sendPreviewForRow(row, item.col, withMessage),
  })
}

function handleChatRequest(row: number, col: number) {
  if (!workbook || col !== RECIPIENT_COLUMN_INDEX) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const cells = sheet.rows[row]
  if (!cells) return
  const buyerUsername = cellText(cells, BUYER_USERNAME_COL)
  if (!buyerUsername) {
    openAlertDialog({ title: 'Chat Shopee', body: 'Esta linha não tem username na coluna E.' })
    return
  }
  const orderKey = getOrderKey(row)
  if (!orderKey || !currentWorkbookId) {
    openAlertDialog({ title: 'Chat Shopee', body: 'Não foi possível identificar o pedido desta linha.' })
    return
  }
  openChatPanelForRow(row, col, orderKey, cells, sheet, buyerUsername)
}

function handlePrintLabelRequest(row: number, col: number) {
  if (!workbook || col !== RECIPIENT_COLUMN_INDEX) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const cells = sheet.rows[row]
  if (!cells) return
  const orderSn = cellText(cells, ID_COL)
  if (!orderSn) {
    openAlertDialog({ title: 'Imprimir etiqueta', body: 'Esta linha não tem ID do pedido.' })
    return
  }
  void printShippingLabel(orderSn)
}

async function printShippingLabel(orderSn: string) {
  setStatusText('Gerando etiqueta…')
  try {
    const blob = await fetchShippingLabel(orderSn)
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank')
    setStatusText('Etiqueta pronta')
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (error) {
    handleApiError(error, 'Falha ao gerar etiqueta')
  }
}

function openChatPanelForRow(
  row: number,
  col: number,
  orderKey: string,
  cells: CellValue[],
  sheet: SheetData,
  buyerUsername: string,
) {
  if (!currentWorkbookId) return
  const channel = channelOfWorkbook(currentWorkbookId) ?? 'shopee'
  void openShopeeChatPanel({
    workbookId: currentWorkbookId,
    orderKey,
    orderId: cellText(cells, ID_COL) || '—',
    product: cellText(cells, PRODUCT_COL),
    model: cellText(cells, MODEL_COLUMN_INDEX),
    quantity: cellText(cells, QTY_COL),
    status: cellText(cells, STATUS_COLUMN_INDEX),
    marketplaceStatus: (() => {
      const mpDef = marketplaceDef(currentWorkbookId ?? '')
      return mpDef ? cellText(cells, mpDef.statusColumnIndex) : ''
    })(),
    buyerUsername,
    recipient: cellText(cells, RECIPIENT_COLUMN_INDEX),
    channel,
    sheetDate: sheet.rowDates?.[row] ?? '',
    productImageUrl: sheet.rowProductImages?.[row] ?? '',
    onConfirmed: () => grid?.selectAndReveal(row, col),
  })
}

function getCurrentSelectedRows(): number[] {
  const sel = grid.getSelection()
  if (!sel) return []
  const tds = document.querySelectorAll<HTMLElement>('td.is-selected')
  const rows = new Set<number>()
  tds.forEach((td) => {
    const r = Number(td.dataset.row)
    if (Number.isFinite(r)) rows.add(r)
  })
  if (rows.size === 0) rows.add(sel.row)
  return [...rows]
}

async function blobToJpeg(blob: Blob, quality = 0.85): Promise<Blob> {
  if (blob.type === 'image/jpeg') return blob
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return blob
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(bitmap, 0, 0)
  return new Promise((resolve) => {
    canvas.toBlob(
      (result) => resolve(result ?? blob),
      'image/jpeg',
      quality,
    )
  })
}

async function pickImageFile(row: number, col: number) {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.style.display = 'none'
  document.body.appendChild(input)
  input.addEventListener('change', async () => {
    const file = input.files?.[0]
    input.remove()
    if (!file || !file.type.startsWith('image/')) return
    await uploadAndSetImage(row, col, file, file.name)
  })
  input.click()
}

async function uploadAndSetImage(row: number, col: number, blob: Blob, fileName: string) {
  if (!currentWorkbookId) return
  const orderKey = getOrderKey(row)
  const orderId = getOrderId(row) ?? orderKey
  if (!orderKey) {
    setStatusText('Pedido sem ID — não pode ter foto')
    return
  }
  grid.setCellImage(row, col, blob, fileName)
  setStatusText('Convertendo e enviando foto...')
  try {
    const jpeg = await blobToJpeg(blob)
    const safeName = fileName.replace(/\.[^.]+$/, '') + '.jpg'
    await enqueueMutation(async () => {
      if (!currentWorkbookId) return
      try {
        const result = await uploadImage(currentWorkbookId, orderKey, col, jpeg, safeName)
        if (!workbook) return
        const sheet = workbook.sheets[workbook.sheetOrder[0]]
        if (!sheet) return
        sheet.images[`${row}:${col}`] = { url: result.url, fileName: safeName, updatedAt: result.updatedAt }
        grid.render()
        setStatusText(`Foto enviada (${Math.round(jpeg.size / 1024)} KB)`)
      } catch (error) {
        addPendingMutation({
          kind: 'image',
          orderId: orderId ?? '',
          rowIndex: row,
          col,
          sheetDate: workbook?.sheets[workbook.sheetOrder[0]]?.rowDates?.[row] ?? '',
          description: `Enviar foto ${grid.getPhotoColumnIndices().indexOf(col) + 1}`,
          error,
        })
        handleApiError(error, 'Falha ao enviar foto')
      }
    })
  } catch (error) {
    handleApiError(error, 'Falha ao enviar foto')
  }
}

async function deleteImageAt(row: number, col: number) {
  if (!currentWorkbookId) return
  const orderKey = getOrderKey(row)
  const orderId = getOrderId(row) ?? orderKey
  if (!orderKey) return
  const sheetDate = workbook?.sheets[workbook.sheetOrder[0]]?.rowDates?.[row] ?? ''
  grid.removeCellImage(row, col)
  await enqueueMutation(async () => {
    if (!currentWorkbookId) return
    try {
      await deleteImage(currentWorkbookId, orderKey, col)
      setStatusText('Foto removida')
    } catch (error) {
      addPendingMutation({
        kind: 'image',
        orderId: orderId ?? '',
        rowIndex: row,
        col,
        sheetDate,
        description: `Remover foto ${grid.getPhotoColumnIndices().indexOf(col) + 1}`,
        error,
      })
      handleApiError(error, 'Falha ao remover foto')
    }
  })
}

function bindClipboardPaste() {
  document.addEventListener('paste', (event) => {
    const target = event.target as HTMLElement | null
    const tag = target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (target?.isContentEditable ?? false)) return

    const items = event.clipboardData?.items
    if (!items) return
    for (const item of items) {
      if (!item.type.startsWith('image/')) continue
      const blob = item.getAsFile()
      if (!blob) continue
      event.preventDefault()
      const sel = grid.getSelection()
      if (!sel || !grid.getPhotoColumnIndices().includes(sel.col)) {
        setStatusText('Selecione uma célula de Foto 1 a Foto 10 para colar a imagem')
        return
      }
      const fileName = `clipboard-${Date.now()}.jpg`
      void uploadAndSetImage(sel.row, sel.col, blob, fileName)
      return
    }
  })
}

/** Linha atual de um pedido pela chave (a planilha pode ter sido recarregada). */
function rowIndexByKey(sheet: SheetData, key: string): number {
  const keys = sheet.rowKeys
  if (keys) {
    const i = keys.indexOf(key)
    if (i >= 0) return i
  }
  return sheet.rows.findIndex((r) => String(r?.[ID_COL] ?? '').trim() === key)
}

/** Conferência de embalagem: prévia grande + etiqueta Correto/Erro no nome. */
function abrirConferencia() {
  if (!workbook || !currentWorkbookId) return
  const sheet = workbook.sheets[workbook.sheetOrder[0]]
  if (!sheet) return
  const rows = grid.getVisibleRows()
  if (rows.length === 0) {
    openAlertDialog({ title: 'Conferência', body: 'Nenhum pedido na tela com os filtros atuais.' })
    return
  }
  const atual = () => (workbook ? workbook.sheets[workbook.sheetOrder[0]] : undefined)
  openConferencia({
    sheet,
    rows,
    photoCols: grid.getPhotoColumnIndices(),
    startRow: grid.getSelection()?.row ?? null,
    imageSrc: (img) => grid.imageSrc(img),
    etiquetaAtual: (key) => {
      const s = atual()
      if (!s) return null
      const r = rowIndexByKey(s, key)
      return r >= 0 ? s.cellStyles?.[`${r}:${RECIPIENT_COLUMN_INDEX}`]?.bg ?? null : null
    },
    marcar: async (keys, cor) => {
      const s = atual()
      const linhas = s ? keys.map((k) => rowIndexByKey(s, k)).filter((r) => r >= 0) : []
      const antes = new Map(linhas.map((r) => [r, s?.cellStyles?.[`${r}:${RECIPIENT_COLUMN_INDEX}`]?.bg ?? null]))
      grid.setCellBackgroundAt(linhas, RECIPIENT_COLUMN_INDEX, cor)
      let falha: unknown = null
      await enqueueMutation(async () => {
        if (!currentWorkbookId) return
        for (const key of keys) {
          try {
            await patchOrderDelta(currentWorkbookId, key, {
              stylePatches: [{ col: RECIPIENT_COLUMN_INDEX, bg: cor }],
            })
          } catch (error) {
            falha = error
          }
        }
        setStatusText(falha ? 'Falha ao salvar etiqueta' : 'Etiqueta salva')
      })
      if (falha) {
        for (const [r, bg] of antes) grid.setCellBackgroundAt([r], RECIPIENT_COLUMN_INDEX, bg)
        throw falha
      }
    },
  })
}

function bindConferencia() {
  const btn = document.querySelector<HTMLButtonElement>('#conferencia-btn')
  if (!btn) return
  if (isReviewSession()) {
    btn.hidden = true
    return
  }
  btn.addEventListener('click', () => abrirConferencia())
}

function bindEtiquetas() {
  document.querySelectorAll<HTMLButtonElement>('.etiqueta-btn').forEach((button) => {
    button.addEventListener('click', () => {
      const color = button.dataset.bg || null
      void handleEtiqueta(color)
    })
  })
}

function closeSearchResults() {
  const panel = document.querySelector<HTMLDivElement>('#search-results')
  if (!panel) return
  panel.hidden = true
  panel.innerHTML = ''
  searchHighlightIndex = -1
}

function renderSearchResults(query: string) {
  const panel = el<HTMLDivElement>('#search-results')
  const counter = el<HTMLSpanElement>('#search-count')
  if (!workbook || !query) {
    closeSearchResults()
    counter.hidden = true
    return
  }
  const hits = searchWorkbook(workbook, query)
  lastSearchHits = hits
  if (hits.length === 0) {
    panel.hidden = false
    panel.innerHTML = '<div class="search-empty">Nenhum resultado</div>'
    counter.hidden = false
    counter.textContent = '0'
    return
  }
  counter.hidden = false
  counter.textContent = hits.length >= 80 ? '80+' : String(hits.length)
  panel.hidden = false
  panel.innerHTML = ''
  hits.forEach((hit, index) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'search-result' + (index === 0 ? ' is-focused' : '')
    item.dataset.index = String(index)
    item.innerHTML = `
      <span class="search-result-tag">${escapeHtml(hit.sheetName)}</span>
      <span class="search-result-ref">${formatHitRef(hit)}</span>
      <span class="search-result-value">${highlightMatch(hit.value, query)}</span>
    `
    item.addEventListener('click', () => {
      // troca pra data do hit antes de navegar — search retorna hits de outros
      // dias e o navigateTo so funciona em rows visiveis no filtro atual.
      if (hit.sheetDate && grid.getDateFilter() !== hit.sheetDate) {
        grid.setDateFilter(hit.sheetDate)
        setUrlDate(hit.sheetDate)
        renderDateSelect()
      }
      grid.navigateTo(hit.sheetId, hit.rowIndex < 0 ? 0 : hit.rowIndex, hit.colIndex)
      closeSearchResults()
      el<HTMLInputElement>('#search-input').value = ''
      counter.hidden = true
    })
    panel.appendChild(item)
  })
  searchHighlightIndex = 0
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function moveSearchFocus(delta: number) {
  if (lastSearchHits.length === 0) return
  const items = el<HTMLDivElement>('#search-results').querySelectorAll<HTMLButtonElement>('.search-result')
  if (items.length === 0) return
  items[searchHighlightIndex]?.classList.remove('is-focused')
  searchHighlightIndex = (searchHighlightIndex + delta + items.length) % items.length
  const next = items[searchHighlightIndex]
  next?.classList.add('is-focused')
  next?.scrollIntoView({ block: 'nearest' })
}

function jumpToFocusedHit() {
  if (lastSearchHits.length === 0) return
  const hit = lastSearchHits[searchHighlightIndex] ?? lastSearchHits[0]
  if (!hit) return
  grid.navigateTo(hit.sheetId, hit.rowIndex < 0 ? 0 : hit.rowIndex, hit.colIndex)
  el<HTMLInputElement>('#search-input').value = ''
  el<HTMLSpanElement>('#search-count').hidden = true
  closeSearchResults()
}

function bindSearch() {
  const input = el<HTMLInputElement>('#search-input')
  input.addEventListener('input', () => {
    const query = input.value
    if (searchTimer) window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => renderSearchResults(query), 120)
  })
  input.addEventListener('focus', () => {
    if (input.value.trim()) renderSearchResults(input.value)
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveSearchFocus(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveSearchFocus(-1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      jumpToFocusedHit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      input.value = ''
      el<HTMLSpanElement>('#search-count').hidden = true
      closeSearchResults()
      input.blur()
    }
  })
  document.addEventListener('mousedown', (event) => {
    const target = event.target as HTMLElement
    if (!target.closest('.search-box')) closeSearchResults()
  })
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      input.focus()
      input.select()
      return
    }
    // Não processa atalhos da grid se o foco está em algum input/textarea/edit.
    const target = event.target as HTMLElement | null
    const tag = target?.tagName
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable === true
    if (inField) return
    // Chat da Shopee aberto por cima da grid: a seleção de célula continua
    // "ativa" por baixo mesmo sem foco em input, então sem essa checagem
    // Ctrl+C dentro do chat (ex.: copiar imagem de emoji) roubava o valor
    // da célula em vez do que o usuário estava copiando no chat.
    if (document.body.classList.contains('shopee-chat-open')) return
    if (!grid) return

    // Ctrl/Cmd+C: copia os valores das células selecionadas (1 col × N linhas).
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
      event.preventDefault()
      void grid.copySelectedToClipboard().then((n) => {
        if (n > 0) setStatusText(`${n} valor(es) copiado(s)`)
      })
      return
    }

    // Type-to-jump (Windows Explorer style) — só pra caracteres imprimíveis,
    // sem modificadores. Pula pra próxima célula da coluna selecionada que
    // comece com o que o user digitou.
    if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1) {
      if (grid.typeAheadJump(event.key)) {
        event.preventDefault()
      }
    }
  })
}

async function loadFile(file: File) {
  if (!currentWorkbookId) return
  setStatusText('Lendo arquivo...')
  try {
    const parsed = await parseXlsx(file, {
      existing: workbook,
      onProgress: (msg, current, total) => {
        if (current != null && total != null) {
          setStatusText(`${msg}: ${current} / ${total}`)
        } else {
          setStatusText(msg)
        }
      },
    })
    setStatusText('Enviando para o servidor...')
    const sheet = parsed.sheets[parsed.sheetOrder[0]]

    const blobImages: Array<{ row: number; col: number; blob: Blob; fileName: string }> = []
    for (const [key, img] of Object.entries(sheet.images)) {
      const [r, c] = key.split(':').map(Number)
      if (img.blob && !img.url) {
        blobImages.push({ row: r, col: c, blob: img.blob, fileName: img.fileName })
      }
    }

    const orders = sheet.rows.map((row, idx) => ({
      key: sheet.rowKeys?.[idx],
      id: String(row[ID_COL] ?? '').trim() || `order-${idx}-${Date.now()}`,
      row,
      styles: Object.fromEntries(
        Object.entries(sheet.cellStyles ?? {})
          .filter(([k]) => k.startsWith(`${idx}:`))
          .map(([k, v]) => [k.split(':')[1], v]),
      ),
      disappeared: !!sheet.rowFlags?.[idx]?.disappeared,
      sheetDate: sheet.rowDates?.[idx] ?? '',
    }))

    const result = await replaceWorkbook(currentWorkbookId, {
      orders,
      columnWidths: sheet.columnWidths,
    })
    serverUpdatedAt = result.updatedAt

    for (const item of blobImages) {
      const orderKey = orders[item.row]?.key ?? orders[item.row]?.id
      if (!orderKey) continue
      try {
        const jpeg = await blobToJpeg(item.blob)
        await uploadImage(
          currentWorkbookId,
          orderKey,
          item.col,
          jpeg,
          item.fileName.replace(/\.[^.]+$/, '') + '.jpg',
        )
      } catch (error) {
        console.warn('Falha ao enviar imagem do XLSX:', error)
      }
    }

    await refreshFromServer({ force: true })
    setStatusText(`Importado · ${result.count} pedidos`)
  } catch (error) {
    if (error instanceof AuthRequiredError) {
      handleApiError(error)
      return
    }
    console.error(error)
    setStatusText('Falha ao importar')
    alert(`Não foi possível importar este arquivo: ${(error as Error).message}`)
  }
}

function bindFileInput() {
  const input = el<HTMLInputElement>('#file-input')
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    if (file) void loadFile(file)
    input.value = ''
  })
}

async function loadPhotos(file: File) {
  if (!currentWorkbookId || !workbook) return
  setStatusText('Lendo XLSX de fotos...')
  try {
    const parsed = await parseXlsx(file, {
      existing: workbook,
      onProgress: (msg, current, total) => {
        if (current != null && total != null) {
          setStatusText(`${msg}: ${current} / ${total}`)
        } else {
          setStatusText(msg)
        }
      },
    })
    const sheet = parsed.sheets[parsed.sheetOrder[0]]
    if (!sheet) {
      setStatusText('XLSX sem dados')
      return
    }

    const currentSheet = workbook.sheets[workbook.sheetOrder[0]]
    const existingIds = new Set<string>()
    for (const row of currentSheet?.rows ?? []) {
      const id = String(row[ID_COL] ?? '').trim()
      if (id) existingIds.add(id)
    }

    const uploads: Array<{ id: string; col: number; blob: Blob; fileName: string }> = []
    const skippedIds = new Set<string>()
    for (const [key, img] of Object.entries(sheet.images)) {
      if (!img.blob || img.url) continue
      const [r, c] = key.split(':').map(Number)
      const id = String(sheet.rows[r]?.[ID_COL] ?? '').trim()
      if (!id) continue
      if (!existingIds.has(id)) {
        skippedIds.add(id)
        continue
      }
      uploads.push({ id, col: c, blob: img.blob, fileName: img.fileName })
    }

    if (uploads.length === 0) {
      const skipMsg = skippedIds.size > 0 ? ` (${skippedIds.size} IDs sem match foram ignorados)` : ''
      setStatusText(`Nenhuma foto pra atualizar${skipMsg}`)
      return
    }

    let done = 0
    let failed = 0
    for (const u of uploads) {
      try {
        const jpeg = await blobToJpeg(u.blob)
        const safeName = u.fileName.replace(/\.[^.]+$/, '') + '.jpg'
        await uploadImage(currentWorkbookId, u.id, u.col, jpeg, safeName)
        done++
        setStatusText(`Enviando fotos: ${done} / ${uploads.length}`)
      } catch (error) {
        failed++
        console.warn('Falha ao enviar foto:', error)
      }
    }

    await refreshFromServer({ force: true })
    const skipMsg = skippedIds.size > 0 ? ` · ${skippedIds.size} IDs ignorados` : ''
    const failMsg = failed > 0 ? ` · ${failed} falhas` : ''
    setStatusText(`Fotos atualizadas: ${done}${skipMsg}${failMsg}`)
  } catch (error) {
    if (error instanceof AuthRequiredError) {
      handleApiError(error)
      return
    }
    console.error(error)
    setStatusText('Falha ao atualizar fotos')
    alert(`Falha ao ler XLSX: ${(error as Error).message}`)
  }
}

function bindPhotosInput() {
  const input = el<HTMLInputElement>('#photos-input')
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    if (file) void loadPhotos(file)
    input.value = ''
  })
}

function formatStatusNaoMapeados(map: Record<string, number> | undefined): string {
  if (!map) return ''
  const entries = Object.entries(map)
  if (!entries.length) return ''
  return entries.map(([status, qtd]) => `• ${status} (${qtd})`).join('\n')
}

function formatAvisoCancelamento(qtd: number): string {
  const palavra = qtd === 1 ? 'pedido' : 'pedidos'
  return `Importante: ${qtd} ${palavra} com solicitação de cancelamento.`
}

function avisarStatusNaoReconhecidos(map: Record<string, number> | undefined): boolean {
  const texto = formatStatusNaoMapeados(map)
  if (!texto) return false
  setShopeeActionBanner('Importação cancelada — status não reconhecidos no XLSX', 'error')
  openAlertDialog({
    title: 'Status não reconhecidos',
    body: `O export tem status que ainda não estão mapeados. Avise quem mantém o sistema antes de importar.\n\n${texto}`,
  })
  setStatusText('Importação cancelada — status não mapeados')
  return true
}

function bindShopeeXlsxImport() {
  const input = document.querySelector<HTMLInputElement>('#shopee-xlsx-input')
  if (!input) return
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    input.value = ''
    if (file) void importShopeeXlsxFromFile(file)
  })
}

async function importShopeeXlsxFromFile(file: File) {
  if (!currentWorkbookId || !isShopeeWorkbookId(currentWorkbookId)) return
  const workbookId = currentWorkbookId
  setStatusText('Conferindo XLSX do Seller Center…')
  setShopeeActionBanner('Conferindo export da Shopee…', 'loading')
  try {
    const preview = await importShopeeOrdersXlsx(file, { workbookId })
    if (avisarStatusNaoReconhecidos(preview.statusNaoMapeados)) return

    const novos = preview.pedidosNovos ?? 0
    const existentes = preview.pedidosJaExistentes ?? 0
    const amostraNovos = (preview.idsNovos ?? []).slice(0, 8).join(', ')
    const corpo = [
      `${preview.totalPedidosNoXlsx} pedidos no arquivo`,
      `${novos} novos · ${existentes} já existentes`,
      '',
      'Novos serão criados; existentes atualizam destinatário (G), status Shopee (H) e itens.',
      'Status interno, fotos e etiquetas são preservados.',
    ]
    if (amostraNovos) {
      corpo.push('', `Exemplos de novos: ${amostraNovos}${novos > 8 ? '…' : ''}`)
    }
    const cancelamentosPreview = preview.pedidosComSolicitacaoCancelamento ?? 0
    if (cancelamentosPreview > 0) {
      corpo.push('', formatAvisoCancelamento(cancelamentosPreview))
    }

    openConfirmDialog({
      title: 'Importar XLSX da Shopee?',
      body: corpo.join('\n'),
      confirmLabel: 'Importar',
      onConfirm: async () => {
        setStatusText('Importando pedidos da Shopee…')
        setShopeeActionBanner('Importando export da Shopee…', 'loading')
        try {
          const result = await withPollingPaused(async () =>
            importShopeeOrdersXlsx(file, { workbookId, aplicar: true }),
          )
          if (avisarStatusNaoReconhecidos(result.statusNaoMapeados)) return
          await refreshFromServer({ force: true })
          const erros = result.errors?.length ?? 0
          const importados = (result.created ?? 0) + (result.updated ?? 0)
          const cancelamentos = result.pedidosComSolicitacaoCancelamento ?? 0
          const sucesso = `${importados} ${importados === 1 ? 'pedido importado' : 'pedidos importados'} com sucesso.`
          const avisoCancelamento = cancelamentos > 0 ? formatAvisoCancelamento(cancelamentos) : ''
          const detalhe = `${result.created ?? 0} criados · ${result.updated ?? 0} atualizados · ${result.unchanged ?? 0} sem mudança${erros ? ` · ${erros} erro(s)` : ''}`
          const resumo = [sucesso, avisoCancelamento].filter(Boolean).join(' ')
          setStatusText(resumo)
          setShopeeActionBanner(resumo, erros ? 'error' : 'success')
          if (avisoCancelamento || erros) {
            const corpo = [sucesso, detalhe]
            if (avisoCancelamento) corpo.push('', avisoCancelamento)
            if (erros) corpo.push('', ...(result.errors ?? []).slice(0, 20))
            openAlertDialog({
              title: erros ? 'Importação com erros' : 'Importação concluída',
              body: corpo.join('\n'),
            })
          }
        } catch (error) {
          if (error instanceof AuthRequiredError) {
            handleApiError(error)
            return
          }
          const msg = error instanceof Error ? error.message : String(error)
          setStatusText(`Falha na importação: ${msg}`)
          setShopeeActionBanner(`Falha na importação: ${msg}`, 'error')
        }
      },
      onCancel: () => {
        setShopeeActionBanner('', 'hidden')
        setStatusText('Importação cancelada')
      },
    })
    setStatusText(`${preview.totalPedidosNoXlsx} pedidos no XLSX — aguardando confirmação`)
    setShopeeActionBanner('', 'hidden')
  } catch (error) {
    if (error instanceof AuthRequiredError) {
      handleApiError(error)
      return
    }
    const msg = error instanceof Error ? error.message : String(error)
    setStatusText(`Falha ao ler XLSX: ${msg}`)
    setShopeeActionBanner(`Falha ao ler XLSX: ${msg}`, 'error')
  }
}

function bindDropZone() {
  const sheetRoot = el<HTMLDivElement>('#sheet-root')
  sheetRoot.addEventListener('dragover', (event) => {
    event.preventDefault()
    const dropZone = sheetRoot.querySelector('.drop-zone')
    if (dropZone) dropZone.classList.add('is-dragging')
  })
  sheetRoot.addEventListener('dragleave', () => {
    const dropZone = sheetRoot.querySelector('.drop-zone')
    if (dropZone) dropZone.classList.remove('is-dragging')
  })
  sheetRoot.addEventListener('drop', (event) => {
    event.preventDefault()
    const file = event.dataTransfer?.files[0]
    if (file) void loadFile(file)
  })
  sheetRoot.addEventListener('click', (event) => {
    const target = event.target as HTMLElement
    if (target.closest('.drop-zone')) {
      el<HTMLInputElement>('#file-input').click()
    }
  })
}

function bindLogout() {
  el<HTMLButtonElement>('#logout-btn').addEventListener('click', async () => {
    try {
      await logout()
    } catch {
      // ignore
    }
    location.reload()
  })
}

function bindBackButton() {
  el<HTMLButtonElement>('#back-btn').addEventListener('click', () => {
    leaveWorkbook()
    setUrlWorkbookId(null)
    showHome()
  })
}

async function refreshFromServer(options: { force?: boolean } = {}): Promise<boolean> {
  if (!currentWorkbookId) return false
  // Uma alteração local (status, célula, etiqueta) feita enquanto este GET estava no ar
  // deixa a resposta velha: aplicá-la "desfazia" na tela a mudança recém-feita.
  const geracaoNoInicio = localMutationGen
  try {
    const previousSelection = grid.getSelection()
    const response = await fetchWorkbook(
      currentWorkbookId,
      options.force ? undefined : serverUpdatedAt || undefined,
    )
    if (localMutationGen !== geracaoNoInicio) return false
    if (response.unchanged) {
      serverUpdatedAt = response.updatedAt
      return true
    }
    workbook = serverWorkbookToLocal(currentWorkbookId, response)
    grid.setWorkbook(workbook)
    const mpDef = marketplaceDef(currentWorkbookId)
    if (mpDef) {
      // grid.setWorkbook() limpa this.filters a cada poll — reaplica o status ativo.
      grid.setColumnFilter(
        mpDef.statusColumnIndex,
        currentMarketplaceStatusFilter
          ? marketplaceStatusMatchValues(mpDef.id, currentMarketplaceStatusFilter)
          : null,
      )
      if (!marketplaceDateDefaultApplied) {
        marketplaceDateDefaultApplied = true
        const readyDates = sortDates(
          grid.getAvailableDatesForColumnValue(
            mpDef.statusColumnIndex,
            marketplaceStatusMatchValues(mpDef.id, mpDef.defaultStatusFilter),
          ),
        )
        const requestedUrlDate = getUrlDate()
        const requestedHasReady =
          requestedUrlDate != null && readyDates.some((d) => formatDateForUrl(d) === requestedUrlDate)
        // Só pula pro 1º dia "a enviar" se a data da URL (se houver) não tiver
        // nenhum pedido no filtro default — senão isso sempre sobrescrevia a data
        // pedida na URL a cada recarregamento, antes de applyUrlDateFilter() rodar.
        if (!requestedHasReady && readyDates.length > 0) {
          grid.setDateFilter(readyDates[0])
          setUrlDate(readyDates[0])
        }
      }
    }
    applyUrlDateFilter()
    applyUrlGridViewState()
    if (previousSelection && previousSelection.sheetId === workbook.sheetOrder[0]) {
      grid.restoreSelection(previousSelection.row, previousSelection.col)
    }
    renderDateSelect()
    renderMarketplaceStatusSelect()
    updateStatusCounts()
    setFilename(workbook.name)
    serverUpdatedAt = response.updatedAt
    return true
  } catch (error) {
    handleApiError(error, 'Falha ao sincronizar')
    return false
  }
}

function startPolling() {
  if (pollTimer) window.clearInterval(pollTimer)
  pollTimer = window.setInterval(() => void refreshFromServer(), POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

let inflightBatches = 0
/**
 * Sobe a cada alteração local. refreshFromServer descarta a resposta de um GET que estava
 * no ar quando ela aconteceu. Depois de salvar, serverUpdatedAt NÃO avança para o
 * updatedAt do PATCH: o próximo poll baixa tudo de novo, já com a alteração e com o que
 * outros (push da Shopee, atendimento, outra aba) gravaram no meio-tempo.
 */
let localMutationGen = 0
async function withPollingPaused<T>(fn: () => Promise<T>): Promise<T> {
  localMutationGen++
  inflightBatches++
  stopPolling()
  try {
    return await fn()
  } finally {
    inflightBatches--
    if (inflightBatches === 0 && currentWorkbookId) startPolling()
  }
}

let mutationQueue: Promise<void> = Promise.resolve()

function enqueueMutation(fn: () => Promise<void>): Promise<void> {
  localMutationGen++
  mutationQueue = mutationQueue
    .catch(() => {
      // A próxima gravação da fila não deve ficar presa por falha anterior.
    })
    .then(() => withPollingPaused(async () => {
      setStatusText('Salvando...')
      await fn()
    }))
  return mutationQueue
}

function handleApiError(error: unknown, fallback?: string) {
  if (error instanceof AuthRequiredError) {
    stopPolling()
    showLoginScreen(() => {
      void init()
    })
    return
  }
  if (fallback) setStatusText(fallback)
  console.error(error)
}

function leaveWorkbook() {
  stopPolling()
  workbook = null
  currentWorkbookId = null
  serverUpdatedAt = 0
}

function fmtScanDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 10)
}

function samplePageMetrics(
  metrics: Array<{
    page: number
    chatsOnPage: number
    indexedOnPage: number
    scannedTotal: number
    newestOnPage: string | null
    oldestOnPage: string | null
    nextTimestampNano: string | null
  }>,
): typeof metrics {
  if (metrics.length <= 30) return metrics
  const picked = new Map<number, (typeof metrics)[number]>()
  for (const m of metrics.slice(0, 8)) picked.set(m.page, m)
  for (const m of metrics) {
    if (m.page % 20 === 0) picked.set(m.page, m)
  }
  for (const m of metrics.slice(-12)) picked.set(m.page, m)
  return [...picked.values()].sort((a, b) => a.page - b.page)
}

function formatPageMetricsLines(
  metrics: Array<{
    page: number
    chatsOnPage: number
    indexedOnPage: number
    scannedTotal: number
    newestOnPage: string | null
    oldestOnPage: string | null
    nextTimestampNano: string | null
  }>,
): string[] {
  if (!metrics.length) return []
  const sample = samplePageMetrics(metrics)
  const lines: string[] = [
    '',
    `--- Paginação (${metrics.length} página(s); amostra abaixo) ---`,
  ]
  let prevPage = 0
  for (const m of sample) {
    if (prevPage && m.page > prevPage + 1) lines.push('…')
    lines.push(
      `Pág ${m.page}: ${m.chatsOnPage} chats (${m.indexedOnPage} indexados) | acum. ${m.scannedTotal} | ${fmtScanDate(m.oldestOnPage)} → ${fmtScanDate(m.newestOnPage)}`,
    )
    if (m.nextTimestampNano) {
      lines.push(`     próximo cursor: ${m.nextTimestampNano}`)
    }
    prevPage = m.page
  }
  return lines
}

function bindShopeeLinkConversations() {
  const SHOPEE_LINK_MAX_PAGES = 10
  const btn = document.querySelector<HTMLButtonElement>('#shopee-link-conversations-btn')
  if (!btn) return
  btn.addEventListener('click', async () => {
    if (!currentWorkbookId) return
    const workbookId = currentWorkbookId
    const prevLabel = btn.textContent ?? ''
    btn.disabled = true
    btn.textContent = 'Vinculando…'
    try {
      const status = await fetchShopeeLinkStatus(workbookId)
      if (status.allLinked) {
        const relink = await new Promise<boolean>((resolve) => {
          openConfirmDialog({
            title: 'Conversas já vinculadas',
            body: `${status.linked} de ${status.buyersFound} compradores desta planilha já têm chat vinculado.\n\nVincular novamente apaga os vínculos atuais e varre a Shopee de novo (older, até ${SHOPEE_LINK_MAX_PAGES} páginas).`,
            confirmLabel: 'Vincular novamente',
            danger: true,
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          })
        })
        if (!relink) {
          setStatusText(`${status.linked} compradores já vinculados — nada a fazer`)
          setShopeeActionBanner('Todos os compradores já estão vinculados', 'success')
          return
        }
        await clearShopeeBuyerChats(workbookId)
        await refreshLinkedBuyerChats()
      }

      setShopeeActionBanner(
        'Buscando conversas na Shopee (older, até 10 páginas)…',
        'loading',
      )
      renderSheetLoading()
      setStatusText('Vinculando conversas Shopee…')

      await withPollingPaused(async () => {
        let nextTimestampNano: string | undefined
        let pageNumber = 0
        let scannedBefore = 0
        let indexedBefore = 0
        let linked = 0
        let buyersFound = 0
        let ordersQueried = 0
        let done = false
        let doneReason: string | null = null
        const pageMetricsSample: Array<{
          page: number
          chatsOnPage: number
          indexedOnPage: number
          scannedTotal: number
          newestOnPage: string | null
          oldestOnPage: string | null
          nextTimestampNano: string | null
        }> = []
        const errors: string[] = []
        let resumeCursor: string | null = null
        let newestGlobal: string | null = null
        let oldestGlobal: string | null = null
        const maxPages = SHOPEE_LINK_MAX_PAGES

        while (!done && pageNumber < maxPages) {
          const chunk = await linkShopeeConversationsScanChunk(workbookId, {
            nextTimestampNano,
            pageNumber,
            scannedBefore,
            indexedBefore,
          })
          ordersQueried = chunk.ordersQueried
          buyersFound = chunk.buyersFound
          linked = chunk.linked
          pageNumber = chunk.conversationPages
          scannedBefore = chunk.conversationsScanned
          indexedBefore = chunk.conversationsIndexed
          if (chunk.errors.length) errors.push(...chunk.errors)
          if (chunk.pageMetric) {
            pageMetricsSample.push(chunk.pageMetric)
            const n = chunk.pageMetric.newestOnPage
            const o = chunk.pageMetric.oldestOnPage
            if (n && (!newestGlobal || n > newestGlobal)) newestGlobal = n
            if (o && (!oldestGlobal || o < oldestGlobal)) oldestGlobal = o
            const pm = chunk.pageMetric
            setStatusText(
              `Pág ${pm.page}: ${pm.chatsOnPage} chats | acum. ${pm.scannedTotal} | ${fmtScanDate(pm.oldestOnPage)} → ${fmtScanDate(pm.newestOnPage)} | ${linked}/${buyersFound} vinculados`,
            )
            setShopeeActionBanner(
              `Varrendo conversas Shopee… página ${pm.page}, ${pm.scannedTotal} chats, ${linked} de ${buyersFound} vinculados`,
              'loading',
            )
          }
          resumeCursor = chunk.nextTimestampNano
          done = chunk.done
          doneReason = chunk.doneReason
          if (chunk.errors.length) break
          if (done) break
          if (!chunk.hasMore || !chunk.nextTimestampNano) break
          nextTimestampNano = chunk.nextTimestampNano
        }

        const notFound = Math.max(buyersFound - linked, 0)
        const ok = errors.length === 0 && buyersFound > 0
        const short =
          buyersFound === 0
            ? 'Nenhum comprador encontrado nos pedidos desta planilha.'
            : `${linked} conversa(s) vinculada(s), ${notFound} sem chat (${buyersFound} compradores).`
        setShopeeActionBanner(short, ok ? 'success' : 'error')
        setStatusText(short)
        const detail = [
          `Varredura older (máx. ${SHOPEE_LINK_MAX_PAGES} páginas)`,
          `Pedidos únicos consultados: ${ordersQueried}`,
          `Compradores na planilha (col E): ${buyersFound}`,
          `Conversas vinculadas: ${linked}`,
          `Sem chat encontrado: ${notFound}`,
          `Chats listados na Shopee: ${scannedBefore} (${pageNumber} página(s))`,
          `Chats com ID reconhecido: ${indexedBefore}`,
        ]
        if (doneReason === 'all_found') detail.push('Parou: todos os compradores vinculados.')
        if (doneReason === 'no_more') {
          detail.push(
            pageNumber >= SHOPEE_LINK_MAX_PAGES
              ? `Parou: limite de ${SHOPEE_LINK_MAX_PAGES} páginas.`
              : 'Parou: fim da lista de conversas na Shopee.',
          )
        }
        if (newestGlobal) detail.push(`Chat mais recente varrido: ${newestGlobal.slice(0, 10)}`)
        if (oldestGlobal) detail.push(`Chat mais antigo varrido: ${oldestGlobal.slice(0, 10)}`)
        detail.push(...formatPageMetricsLines(pageMetricsSample))
        if (resumeCursor && !done) {
          detail.push('', 'Para retomar (startTimestampNano):', resumeCursor)
        }
        if (errors.length) {
          detail.push('', 'Erros:', ...errors.slice(0, 8))
          if (errors.length > 8) detail.push(`… e mais ${errors.length - 8}`)
        }
        openAlertDialog({
          title: errors.length ? 'Vincular conversas — com avisos' : 'Vincular conversas — concluído',
          body: detail.join('\n'),
        })
        if (errors.length) console.warn('[shopee-link-conversations]', errors)
        if (pageMetricsSample.length) {
          console.info('[shopee-link-conversations] pageMetrics', pageMetricsSample)
        }
        await refreshLinkedBuyerChats()
      })
    } catch (error) {
      const msg = (error as Error).message
      setShopeeActionBanner(`Falha ao vincular conversas: ${msg}`, 'error')
      setStatusText(`Erro ao vincular conversas: ${msg}`)
      openAlertDialog({ title: 'Vincular conversas — erro', body: msg })
    } finally {
      btn.disabled = false
      btn.textContent = prevLabel
      stopSheetLoading()
    }
  })
}

/**
 * Baixa as artes dos pedidos Aprovado da data. Popup oferece só baixar
 * ou baixar e marcar Em produção 1/2/3 (substitui a Remessa manual).
 */
function bindBaixarAprovados() {
  const porData = document.querySelector<HTMLButtonElement>('#baixar-aprovados-data-btn')

  function idsAprovadosDaData(sheetDate: string): string[] {
    const sheet = workbook?.sheets[workbook.sheetOrder[0]]
    if (!sheet) return []
    const ids = new Set<string>()
    for (let i = 0; i < sheet.rows.length; i++) {
      if ((sheet.rowDates?.[i] ?? '') !== sheetDate) continue
      const status = String(sheet.rows[i]?.[STATUS_COLUMN_INDEX] ?? '').trim()
      if (status !== 'Aprovado') continue
      const id = String(sheet.rows[i]?.[ID_COL] ?? '').trim()
      if (id) ids.add(id)
    }
    return [...ids]
  }

  async function baixar(btn: HTMLButtonElement, sheetDate: string, marcarStatus?: string) {
    const rotulo = btn.textContent
    btn.disabled = true
    btn.textContent = '⏳ Gerando artes…'
    setStatusText(`Gerando artes dos aprovados de ${sheetDate}…`)
    try {
      if (!currentWorkbookId) throw new Error('Nenhuma planilha aberta')
      const qs = `?sheetDate=${encodeURIComponent(sheetDate)}&workbookId=${encodeURIComponent(currentWorkbookId)}`
      const r = await fetch(`/api/picker/artes-aprovadas.zip${qs}`, { credentials: 'include' })
      if (!r.ok) {
        const detalhe = (await r.json().catch(() => ({}))) as { error?: string }
        throw new Error(detalhe.error ?? `HTTP ${r.status}`)
      }
      const blob = await r.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `aprovados ${sheetDate}.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
      // Revogar logo após o click cancela o download de zips grandes em alguns navegadores.
      window.setTimeout(() => URL.revokeObjectURL(url), 120_000)

      if (marcarStatus && currentWorkbookId) {
        const ids = idsAprovadosDaData(sheetDate)
        if (ids.length > 0) {
          setStatusText(`Marcando ${ids.length} pedido(s) como ${marcarStatus}…`)
          await withPollingPaused(async () => {
            await patchOrdersStatus(
              currentWorkbookId!,
              ids.map((id) => ({ id, status: marcarStatus })),
            )
            await refreshFromServer({ force: true })
          })
          setStatusText(
            `Download pronto (${(blob.size / 1024 / 1024).toFixed(1)}MB) · ${ids.length} marcado(s) ${marcarStatus}.`,
          )
          return
        }
      }
      setStatusText(`Download pronto (${(blob.size / 1024 / 1024).toFixed(1)}MB).`)
    } catch (error) {
      setStatusText(`Falha ao gerar artes: ${(error as Error).message}`)
    } finally {
      btn.disabled = false
      btn.textContent = rotulo
    }
  }

  porData?.addEventListener('click', () => {
    const data = document.querySelector<HTMLSelectElement>('#date-select')?.value ?? ''
    if (!data) {
      setStatusText('Selecione uma data primeiro.')
      return
    }
    const abrirEscolha = () =>
      openBaixarAprovadosDialog({
        sheetDate: data,
        onChoose: async (action) => {
          if (action.kind === 'download') {
            await baixar(porData, data)
          } else {
            await baixar(porData, data, action.status)
          }
        },
      })
    void (async () => {
      // Antes de tudo: algum aprovado da data está com solicitação de cancelamento?
      let emCancelamento: Array<{ id: string; cliente: string }> = []
      try {
        const qs = `?sheetDate=${encodeURIComponent(data)}&workbookId=${encodeURIComponent(currentWorkbookId ?? '')}`
        const r = await fetch(`/api/picker/artes-aprovadas/contagem${qs}`, { credentials: 'include' })
        if (r.ok) emCancelamento = ((await r.json()) as { emCancelamento?: typeof emCancelamento }).emCancelamento ?? []
      } catch {
        // sem a checagem, segue o fluxo normal
      }
      if (emCancelamento.length === 0) {
        abrirEscolha()
        return
      }
      openCancelamentoAlertDialog({
        pedidos: emCancelamento,
        onContinuar: abrirEscolha,
        onVerPedido: (id) => irParaPedido(id),
      })
    })()
  })

  /** Seleciona e rola até a linha do pedido na planilha aberta. */
  function irParaPedido(id: string) {
    const sheet = workbook?.sheets[workbook.sheetOrder[0]]
    const row = sheet ? sheet.rows.findIndex((r) => String(r?.[ID_COL] ?? '').trim() === id) : -1
    if (row < 0) {
      setStatusText(`Pedido ${id} não está visível com o filtro atual — mude o filtro de status para encontrá-lo.`)
      return
    }
    grid?.selectAndReveal(row, ID_COL)
  }
}

function applyReviewChrome() {
  const review = isReviewSession()
  const badge = document.querySelector<HTMLElement>('#review-badge')
  if (badge) badge.hidden = true
  const back = document.querySelector<HTMLElement>('#back-btn')
  if (back) back.hidden = review
  const etiquetas = document.querySelector<HTMLElement>('#etiqueta-controls')
  if (etiquetas) etiquetas.hidden = review
  const deleteDate = document.querySelector<HTMLButtonElement>('#date-delete-btn')
  if (deleteDate) deleteDate.hidden = review
  if (!review) return
  setToolbarBtnVisible(document.querySelector('#xlsx-update-label'), false)
  setToolbarBtnVisible(document.querySelector('#xlsx-photos-label'), false)
  setToolbarBtnVisible(document.querySelector('#shopee-xlsx-import-label'), false)
  setToolbarBtnVisible(document.querySelector('#baixar-aprovados-data-btn'), false)
}

function applyMarketplaceWorkbookToolbar(workbookId: string) {
  const isMp = isMarketplaceWorkbookId(workbookId)
  const isShopee = isShopeeWorkbookId(workbookId)
  setToolbarBtnVisible(document.querySelector('#baixar-aprovados-data-btn'), isMp)
  // "Vincular conversas" sai da barra (pedido do user), mas a FUNÇÃO continua:
  // passou a rodar sozinha junto do poll de 2h no servidor. Sem isso, comprador
  // novo nunca vincularia e o disparo automático o pularia como "sem chat".
  setToolbarBtnVisible(document.querySelector('#shopee-link-conversations-btn'), false)
  setToolbarBtnVisible(document.querySelector('#shopee-xlsx-import-label'), isShopee)
  setToolbarBtnVisible(document.querySelector('#xlsx-update-label'), !isMp)
  setToolbarBtnVisible(document.querySelector('#xlsx-photos-label'), !isMp)
  setToolbarBtnVisible(document.querySelector('#wpp-new-order-btn'), isWhatsappWorkbookId(workbookId))
  setShopeeActionBanner('', 'hidden')
}

function todaySheetDate(): string {
  const d = new Date()
  const dd = String(d.getDate()).padStart(2, '0')
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  return `${dd}-${mm}-${d.getFullYear()}`
}

function bindSheetSwitch() {
  const nav = document.querySelector<HTMLElement>('#sheet-switch')
  if (!nav) return
  if (isReviewSession()) {
    nav.hidden = true
    return
  }
  nav.querySelectorAll<HTMLButtonElement>('[data-workbook]').forEach((btn) => {
    const id = btn.dataset.workbook ?? ''
    btn.classList.toggle('is-active', id === currentWorkbookId)
    btn.addEventListener('click', () => {
      if (!id || id === currentWorkbookId) return
      leaveWorkbook()
      void enterWorkbook(id)
    })
  })
}

function bindWhatsappNewOrder() {
  const btn = document.querySelector<HTMLButtonElement>('#wpp-new-order-btn')
  if (!btn) return
  btn.addEventListener('click', () => {
    openPromptDialog({
      title: 'Novo pedido WhatsApp',
      label: 'Número',
      confirmLabel: 'Criar',
      onConfirm: async (id) => {
        try {
          await insertManualOrder(id)
        } catch (error) {
          handleApiError(error, 'Falha ao criar pedido')
        }
      },
    })
  })
}

async function insertManualOrder(id: string) {
  if (!currentWorkbookId) return
  const sheetDate = todaySheetDate()
  const row: CellValue[] = FIXED_HEADERS.map(() => null)
  row[ID_COL] = id
  setStatusText('Criando pedido…')
  await createOrder(currentWorkbookId, { id, row, sheetDate })
  setUrlDate(sheetDate)
  await refreshFromServer({ force: true })
  grid.setDateFilter(sheetDate)
  renderDateSelect()
  setStatusText(`Pedido ${id} criado em ${sheetDate}. Preencha produto, modelo e destinatário.`)
}

async function enterWorkbook(workbookId: string) {
  currentWorkbookId = workbookId
  setUrlWorkbookId(workbookId)
  serverUpdatedAt = 0
  workbook = null
  const mpDef = marketplaceDef(workbookId)
  currentMarketplaceStatusFilter = mpDef?.defaultStatusFilter ?? ''
  marketplaceDateDefaultApplied = false
  buildShell()
  const review = isReviewSession()
  grid = new GridView(el<HTMLDivElement>('#sheet-root'), {
    onSelectCell: handleSelect,
    onCellChange: handleCellChange,
    onImageRequest: review ? undefined : (row, col) => pickImageFile(row, col),
    onCellImageChange: () => {
      // not used here; image ops go through uploadAndSetImage/deleteImageAt
    },
    onImageDelete: review ? undefined : (row, col) => openConfirmDialog({
      title: 'Excluir imagem?',
      body: 'Esta imagem será removida do pedido. Esta ação não pode ser desfeita.',
      confirmLabel: 'Excluir',
      danger: true,
      onConfirm: () => deleteImageAt(row, col),
    }),
    onCommentRequest: review ? undefined : handleCommentRequest,
    onChatRequest: review ? undefined : handleChatRequest,
    onPreviewRequest: review ? undefined : handlePreviewRequest,
    onPrintLabelRequest: review ? undefined : handlePrintLabelRequest,
    onViewStateChange: () => {
      setUrlGridViewState(grid.getViewState())
      updateStatusCounts()
    },
  }, { readOnly: review })
  renderSheetLoading()
  bindFileInput()
  bindPhotosInput()
  bindShopeeXlsxImport()
  bindDropZone()
  bindSearch()
  bindEtiquetas()
  bindConferencia()
  if (!review) bindClipboardPaste()
  bindLogout()
  bindBackButton()
  bindZoomControls()
  bindPendingMutationsButton()
  applyMarketplaceWorkbookToolbar(workbookId)
  bindSheetSwitch()
  bindWhatsappNewOrder()
  applyReviewChrome()
  bindBaixarAprovados()
  bindShopeeLinkConversations()
  try {
    await refreshFromServer({ force: true })
  } finally {
    stopSheetLoading()
  }
  if (!review) await refreshLinkedBuyerChats()
  startPolling()
}

async function createWorkbookFromXlsx(file: File) {
  const name = file.name.replace(/\.[^.]+$/, '').trim() || 'Sem nome'
  const wb = await createWorkbook(name)
  await enterWorkbook(wb.id)
  await loadFile(file)
}

function showHome() {
  const app = el<HTMLDivElement>('#app')
  showWorkbooksList({
    root: app,
    onOpen: (id) => void enterWorkbook(id),
    onCreateFromXlsx: createWorkbookFromXlsx,
    onAuthLost: () => {
      showLoginScreen(() => {
        void init()
      })
    },
    onLogout: async () => {
      try {
        await logout()
      } catch {
        // ignore
      }
      location.reload()
    },
  })
}

async function init() {
  void FIXED_HEADERS
  loadZoom()
  const ok = await checkAuth()
  if (!ok) {
    showLoginScreen(() => {
      void init()
    })
    return
  }
  if (isIaSession()) {
    location.replace('/ia.html')
    return
  }
  if (isReviewSession()) {
    await enterWorkbook(REVIEW_WORKBOOK_ID)
    return
  }
  const workbookId = getUrlWorkbookId()
  if (workbookId) {
    await enterWorkbook(workbookId)
    return
  }
  showHome()
}

void init()
