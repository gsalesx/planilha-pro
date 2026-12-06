import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import sharp from 'sharp'

import { newRunId, pruneAudit, recordAudit } from './audit.js'
import { cleanupExpiredSessions, requestSessionRole, requireAuth } from './auth.js'
import { iaAccessBlock, reviewAccessBlock, workbookAccessBlock } from './review-access.js'
import { env, isProd } from './env.js'
import { ASSETS_DIR, ensureEmojiCatalogSeeded } from './emoji-catalog.js'
import {
  resyncPendingDateOrders,
  resyncProcessedOrders,
  resyncReadyToShipDates,
  syncRecentShopeeOrders,
  syncRecentlyUpdatedShopeeOrders,
  SHOPEE_POLL_LOOKBACK_HOURS,
} from './shopee-order-sync.js'
import { loadShopeeAuth } from './shopee-store.js'
import {
  linkConversationsScanChunk,
  loadLinkStartCursor,
  saveLinkStartCursor,
} from './shopee-link-conversations.js'
import { ensureMarketplaceWorkbooks, SHOPEE_WORKBOOK_ID, TIKTOK_WORKBOOK_ID, MERCADOLIVRE_WORKBOOK_ID } from './marketplace.js'
import { syncRecentTikTokOrders, TIKTOK_POLL_LOOKBACK_HOURS } from './tiktok-order-sync.js'
import { tiktokConfigured } from './tiktok-api.js'
import { loadTikTokAuth } from './tiktok-store.js'
import { linkConversationsScan as tiktokLinkConversationsScan } from './tiktok-link-conversations.js'
import { syncRecentMercadoLivreOrders, ML_POLL_LOOKBACK_HOURS } from './mercadolivre-order-sync.js'
import { mlConfigured } from './mercadolivre-api.js'
import { loadMercadoLivreAuth } from './mercadolivre-store.js'
import { linkConversationsScan as mlLinkConversationsScan } from './mercadolivre-link-conversations.js'
import artesRouter from './routes/artes.js'
import atendimentoRouter from './routes/atendimento.js'
import auditRouter from './routes/audit.js'
import backupRouter from './routes/backup.js'
import emojiCatalogRouter from './routes/emoji-catalog.js'
import imagesRouter from './routes/images.js'
import loginRouter from './routes/login.js'
import parseIssuesRouter from './routes/parse-issues.js'
import { limiteFotosYmd, limparFotosAntigas } from './limpar-fotos-antigas.js'
import { gravarRelatorioAjustes, talvezRodarLeituraNoturna } from './relatorio-ajustes.js'
import { montagemNoturna, montarDatasPendentes } from './montagem-ia.js'
import relatorioAjustesRouter from './routes/relatorio-ajustes.js'
import iaRouter from './routes/ia.js'
import pickerRouter, { limparArtesExpiradas } from './routes/picker.js'
import piecesRouter from './routes/pieces.js'
import resumoRouter from './routes/resumo.js'
import shopeePushRouter, { handleShopeePushPost } from './routes/shopee-push.js'
import { iniciarSincronizacaoChat } from './shopee-chat-sync.js'
import { iniciarMensagemDoPedido } from './shopee-mensagem-pedido.js'
import shopeeProductsRouter from './routes/shopee-products.js'
import { runWithShopeeAccount, sandboxShopeeAccount } from './shopee-account.js'
import shopeeTestRouter from './routes/shopee-test.js'
import tiktokRouter from './routes/tiktok.js'
import tiktokPushRouter from './routes/tiktok-push.js'
import mercadolivreRouter from './routes/mercadolivre.js'
import mercadolivrePushRouter from './routes/mercadolivre-push.js'
import workbookRouter from './routes/workbook.js'
import workbooksRouter from './routes/workbooks.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/**
 * Node/libvips detectam a CPU do HOST, não a fração real alocada ao container (cgroup
 * não é lido por padrão). `SHARP_CONCURRENCY` no ambiente do Dokploy deixa fixar o
 * número real de vCPUs; sem ela, usa até 8 threads (servidor novo aguenta — o teto
 * antigo de 2 serializava o render e deixava a CPU ociosa).
 */
{
  const n = Number(process.env.SHARP_CONCURRENCY)
  sharp.concurrency(Number.isFinite(n) && n > 0 ? n : Math.min(8, Math.max(2, os.cpus().length)))
}

const app = express()

app.set('trust proxy', isProd ? 1 : 0)

app.use(
  cors({
    origin: env.corsOrigin,
    credentials: true,
  }),
)
app.use(cookieParser())

// Shopee push: body bruto para HMAC (antes do express.json)
app.post(
  '/api/shopee/push',
  express.raw({ type: () => true, limit: '1mb' }),
  handleShopeePushPost,
)

app.use(express.json({ limit: '10mb' }))

app.use('/api', (req, res, next) => {
  const role = requestSessionRole(req)
  const bloqueioIa = iaAccessBlock(req.method, req.path, role)
  if (bloqueioIa) {
    res.status(bloqueioIa[0]).json({ error: bloqueioIa[1] })
    return
  }
  const message = reviewAccessBlock(req.method, req.path, role)
  if (message) {
    res.status(403).json({ error: message })
    return
  }
  const workbookId = typeof req.query.workbookId === 'string' ? req.query.workbookId : undefined
  const hidden = workbookAccessBlock(req.path, role, workbookId)
  if (hidden) {
    res.status(404).json({ error: hidden })
    return
  }
  next()
})

app.use('/api', loginRouter)
app.use('/api', workbooksRouter)
app.use('/api', workbookRouter)
app.use('/api', imagesRouter)
app.use('/api', backupRouter)
app.use('/api', shopeePushRouter)
app.use('/api/shopee/sandbox', (req, res, next) => {
  const account = sandboxShopeeAccount()
  if (!account) {
    res.status(503).json({ error: 'App de teste da Shopee não configurado' })
    return
  }
  const suffix = req.url.startsWith('/') ? req.url : `/${req.url}`
  req.url = `/shopee${suffix}`
  runWithShopeeAccount(account, () => {
    shopeeTestRouter(req, res, next)
  })
})
app.use('/api', shopeeTestRouter)
app.use('/api', atendimentoRouter)
app.use('/api', shopeeProductsRouter)
app.use('/api', parseIssuesRouter)
app.use('/api', piecesRouter)
app.use('/api', pickerRouter)
app.use('/api', artesRouter)
app.use('/api', emojiCatalogRouter)
app.use('/api', tiktokRouter)
app.use('/api', tiktokPushRouter)
app.use('/api', mercadolivreRouter)
app.use('/api', mercadolivrePushRouter)
app.use('/api', auditRouter)
app.use('/api', resumoRouter)
app.use('/api', relatorioAjustesRouter)
app.use('/api', iaRouter)

// imagens builtin do catálogo de emoji (server/assets/emojis, servido em build-time) —
// cache longo no navegador: são bytes fixos (baked na imagem Docker), só a LISTA de
// nomes/atalhos é que precisa vir sempre fresca (ver loadEmojiCatalog no client).
app.use('/emoji-assets', requireAuth, express.static(ASSETS_DIR, { maxAge: '7d', immutable: true }))

// Molde PSD de emoji — público de propósito: o Photopea (domínio externo) precisa
// baixar o arquivo via CORS. Não tem dado sensível, é só o template de artes.
const emojiMoldDir = path.resolve(__dirname, '../assets/emoji-mold')
app.use(
  '/emoji-mold',
  (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    next()
  },
  express.static(emojiMoldDir, { maxAge: '1d' }),
)

// healthcheck público
app.get('/healthz', (_req, res) => res.json({ ok: true }))

// servir client em produção (Vite build em /app/public)
const publicDir = path.resolve(__dirname, '../public')
if (existsSync(publicDir)) {
  app.use(express.static(publicDir, { index: false }))
  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'))
  })
  console.log(`Servindo client estático de ${publicDir}`)
}

// limpar sessões expiradas a cada hora
setInterval(cleanupExpiredSessions, 60 * 60 * 1000)
cleanupExpiredSessions()
ensureMarketplaceWorkbooks()
ensureEmojiCatalogSeeded()

// Arte cacheada expira em 10 dias ou quando o pedido vira "Concluído" (ver
// piece_arte_cache em db.ts) — varredura a cada hora é barata (2 SELECTs indexados).
setInterval(() => {
  const { apagadas } = limparArtesExpiradas()
  if (apagadas > 0) console.log(`[arte-cache] ${apagadas} arte(s) expirada(s) apagada(s)`)
}, 60 * 60 * 1000)
limparArtesExpiradas()

// Relatório de ajustes (base de treino do enquadramento): 1x por dia a partir das 4h.
setInterval(() => void talvezRodarLeituraNoturna().catch((e) => console.warn('[relatorio-ajustes]', e)), 10 * 60 * 1000)
setTimeout(() => void talvezRodarLeituraNoturna().catch((e) => console.warn('[relatorio-ajustes]', e)), 5 * 60 * 1000)
// Montagem da IA (rascunho das artes) das datas pedidas em IA_MONTAR_DATAS — uma vez por data.
setTimeout(() => void montarDatasPendentes().catch((e) => console.warn('[montagem-ia]', e)), 2 * 60 * 1000)
// Rodada da madrugada com o leitor Claude (só age dentro da janela de horário).
setInterval(() => void montagemNoturna().catch((e) => console.warn('[montagem-ia] noite', e)), 10 * 60 * 1000)

// Foto e arte de pedido com mais de 15 dias saem do disco. A linha do pedido fica.
// Antes de apagar, o relatório lê o que ainda não foi lido desses pedidos.
const DIA_MS = 24 * 60 * 60 * 1000
async function rodarLimpezaFotos() {
  const limite = limiteFotosYmd()
  try {
    await gravarRelatorioAjustes('antes-limpeza', (l) => {
      const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec((l.sheet_date ?? '').trim())
      return Boolean(m) && `${m![3]}${m![2]}${m![1]}` < limite
    })
  } catch (e) {
    console.warn('[relatorio-ajustes] antes da limpeza', e)
  }
  const { pedidos, arquivos, bytes } = limparFotosAntigas()
  if (pedidos > 0) {
    const mb = Math.round(bytes / (1024 * 1024))
    console.log(`[fotos] ${pedidos} pedido(s) antigo(s): ${arquivos} arquivo(s), ${mb} MB`)
  }
}
setInterval(() => void rodarLimpezaFotos(), DIA_MS)
setTimeout(() => void rodarLimpezaFotos(), 15_000)

// Reinício do servidor é o evento que explica buraco no log — registrar sempre.
recordAudit({
  source: 'boot',
  event: 'servidor.iniciado',
  detail: { nodeEnv: env.nodeEnv, dataDir: env.dataDir, pid: process.pid },
})
setInterval(() => {
  const removidos = pruneAudit()
  if (removidos > 0) console.log(`[audit] ${removidos} evento(s) fora da retenção removidos`)
}, 24 * 60 * 60 * 1000)
pruneAudit()

/**
 * Poll pedidos recentes — roda em cima de wb_shopee (única planilha), junto com o webhook
 * (PUSH_PROCESSING_ENABLED em shopee-push-process.ts, reativado 2026-07-15): o webhook cobre
 * tempo real, este poll cobre o que ele não alcança (pedido antigo que muda de status fora do
 * radar do push, falha de entrega do push, etc). Duas janelas por create_time E update_time
 * (syncRecentShopeeOrders / syncRecentlyUpdatedShopeeOrders): só create_time perdia pedido
 * ANTIGO que muda de status (ex.: pago dias depois de criado) — ver memória
 * `bug-shopee-unpaid-nunca-resincroniza-2026-07-15`. Além disso, reconsulta os pedidos presos na
 * aba "Sem data de envio" (resyncPendingDateOrders), reconfere a data de todo pedido em
 * READY_TO_SHIP (resyncReadyToShipDates) — cobre data errada antiga e o caso da Shopee empurrar o
 * ship_by_date +1 dia depois da 1ª importação — e reconfere TODO pedido armazenado como PROCESSED
 * (resyncProcessedOrders), sem depender de janela de tempo — ver memória
 * `bug-shopee-processed-nunca-resincroniza-2026-07-15`.
 */
const SHOPEE_POLL_MS = 2 * 60 * 60 * 1000
let shopeePollBusy = false

async function runShopeeRecentPoll(): Promise<void> {
  if (shopeePollBusy || !env.shopeePartnerKey || !loadShopeeAuth()) {
    if (shopeePollBusy) {
      recordAudit({ source: 'poll', event: 'poll.pulado', level: 'warn', detail: { motivo: 'execução anterior ainda rodando' } })
    }
    return
  }
  shopeePollBusy = true
  // Toda escrita das 5 rotinas abaixo carrega este runId no audit_log — dá pra reconstruir
  // exatamente o que uma rodada do cron fez, mesmo semanas depois.
  const runId = newRunId('poll')
  const ctx = { source: 'poll' as const, runId }
  const t0 = Date.now()
  recordAudit({ source: 'poll', runId, event: 'poll.inicio', detail: { lookbackHours: SHOPEE_POLL_LOOKBACK_HOURS } })
  try {
    const result = await syncRecentShopeeOrders({ hours: SHOPEE_POLL_LOOKBACK_HOURS, ctx })
    const updated = await syncRecentlyUpdatedShopeeOrders({ hours: SHOPEE_POLL_LOOKBACK_HOURS, ctx })
    const pending = await resyncPendingDateOrders(SHOPEE_WORKBOOK_ID, ctx)
    const readyToShip = await resyncReadyToShipDates(SHOPEE_WORKBOOK_ID, ctx)
    const processed = await resyncProcessedOrders(SHOPEE_WORKBOOK_ID, ctx)
    const todosErros = [
      ...result.errors,
      ...updated.errors,
      ...pending.errors,
      ...readyToShip.errors,
      ...processed.errors,
    ]
    const resumo = {
      listed: result.listed,
      created: result.created,
      updated: result.updated,
      byUpdateTimeListed: updated.listed,
      byUpdateTimeUpdated: updated.updated,
      pendingRechecked: pending.listed,
      pendingResolved: pending.updated,
      readyToShipRechecked: readyToShip.listed,
      readyToShipFixed: readyToShip.updated,
      processedRechecked: processed.listed,
      processedFixed: processed.updated,
      errors: todosErros.length,
    }
    if (
      result.created > 0 ||
      updated.updated > 0 ||
      pending.updated > 0 ||
      readyToShip.updated > 0 ||
      processed.updated > 0 ||
      todosErros.length > 0
    ) {
      console.log('[shopee-poll] concluído', resumo)
    }
    // Sempre registra, inclusive rodada sem novidade: silêncio no log não pode ser
    // ambíguo entre "nada mudou" e "o cron parou de rodar".
    recordAudit({
      source: 'poll',
      runId,
      event: 'poll.fim',
      level: todosErros.length > 0 ? 'warn' : 'info',
      detail: { ...resumo, duracaoMs: Date.now() - t0, erros: todosErros },
    })
    await vincularConversasAuto(runId)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.warn('[shopee-poll]', msg)
    recordAudit({
      source: 'poll',
      runId,
      event: 'poll.falhou',
      level: 'error',
      detail: { erro: msg, duracaoMs: Date.now() - t0 },
    })
  } finally {
    shopeePollBusy = false
  }
}

/**
 * Vincula conversas do chat aos pedidos — o que antes era o botão "Vincular
 * conversas Shopee" na barra. O botão saiu da tela (pedido do user), então
 * roda aqui junto do poll: sem isso, comprador novo nunca vincularia e o
 * disparo automático de prévias o pularia como "sem chat vinculado".
 *
 * Best-effort e um chunk por poll: é uma varredura paginada e cara, e o
 * cursor persiste entre execuções, então cada rodada avança um pedaço.
 */
async function vincularConversasAuto(runId?: string): Promise<void> {
  try {
    const r = await linkConversationsScanChunk(SHOPEE_WORKBOOK_ID, {
      nextTimestampNano: loadLinkStartCursor() ?? undefined,
    })
    if (r.nextTimestampNano) saveLinkStartCursor(r.nextTimestampNano)
    if (r.linkedThisChunk > 0) {
      console.log('[shopee-link-auto] vinculados', {
        novos: r.linkedThisChunk,
        total: r.linked,
        conversasVarridas: r.conversationsScanned,
      })
    }
    recordAudit({
      source: 'poll',
      runId,
      event: 'link_conversas.chunk',
      detail: {
        novos: r.linkedThisChunk,
        total: r.linked,
        conversasVarridas: r.conversationsScanned,
        cursor: r.nextTimestampNano ?? null,
      },
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.warn('[shopee-link-auto]', msg)
    recordAudit({ source: 'poll', runId, event: 'link_conversas.falhou', level: 'error', detail: { erro: msg } })
  }
}

setTimeout(() => void runShopeeRecentPoll(), 60_000)
setInterval(() => void runShopeeRecentPoll(), SHOPEE_POLL_MS)

// Atendimento (webchat): confere o chat da Shopee com o banco de tempos em tempos, como o
// poll acima faz com os pedidos — o webhook cobre o tempo real, isto cobre o que ele não manda.
iniciarSincronizacaoChat()
// Mensagem do pedido (cartão + instruções para quem comprou): o push manda na hora e esta
// checagem pega o pedido pago que ficou sem envio. Só age com a chave ligada na tela.
iniciarMensagemDoPedido()

// TikTok poll — independente do Shopee
const TIKTOK_POLL_MS = 2 * 60 * 60 * 1000
let tiktokPollBusy = false

async function runTikTokRecentPoll(): Promise<void> {
  if (tiktokPollBusy || !tiktokConfigured() || !loadTikTokAuth()) return
  tiktokPollBusy = true
  const runId = newRunId('tiktok-poll')
  const t0 = Date.now()
  recordAudit({ source: 'poll', runId, event: 'tiktok_poll.inicio', detail: { lookbackHours: TIKTOK_POLL_LOOKBACK_HOURS } })
  try {
    const result = await syncRecentTikTokOrders({
      hours: TIKTOK_POLL_LOOKBACK_HOURS,
      ctx: { source: 'poll', runId },
    })
    if (result.created > 0 || result.errors.length > 0) {
      console.log('[tiktok-poll] concluído', result)
    }
    recordAudit({
      source: 'poll',
      runId,
      event: 'tiktok_poll.fim',
      level: result.errors.length > 0 ? 'warn' : 'info',
      detail: { ...result, duracaoMs: Date.now() - t0 },
    })
    try {
      const link = await tiktokLinkConversationsScan(TIKTOK_WORKBOOK_ID)
      if (link.linked > 0) console.log('[tiktok-link-auto]', link)
    } catch (e) {
      console.warn('[tiktok-link-auto]', e instanceof Error ? e.message : e)
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.warn('[tiktok-poll]', msg)
    recordAudit({ source: 'poll', runId, event: 'tiktok_poll.falhou', level: 'error', detail: { erro: msg, duracaoMs: Date.now() - t0 } })
  } finally {
    tiktokPollBusy = false
  }
}

setTimeout(() => void runTikTokRecentPoll(), 90_000)
setInterval(() => void runTikTokRecentPoll(), TIKTOK_POLL_MS)

// Mercado Livre poll — independente dos demais
const ML_POLL_MS = 2 * 60 * 60 * 1000
let mlPollBusy = false

async function runMercadoLivreRecentPoll(): Promise<void> {
  if (mlPollBusy || !mlConfigured() || !loadMercadoLivreAuth()) return
  mlPollBusy = true
  const runId = newRunId('ml-poll')
  const t0 = Date.now()
  recordAudit({ source: 'poll', runId, event: 'ml_poll.inicio', detail: { lookbackHours: ML_POLL_LOOKBACK_HOURS } })
  try {
    const result = await syncRecentMercadoLivreOrders({
      hours: ML_POLL_LOOKBACK_HOURS,
      ctx: { source: 'poll', runId },
    })
    if (result.created > 0 || result.errors.length > 0) {
      console.log('[ml-poll] concluído', result)
    }
    recordAudit({
      source: 'poll',
      runId,
      event: 'ml_poll.fim',
      level: result.errors.length > 0 ? 'warn' : 'info',
      detail: { ...result, duracaoMs: Date.now() - t0 },
    })
    try {
      const link = await mlLinkConversationsScan(MERCADOLIVRE_WORKBOOK_ID)
      if (link.linked > 0) console.log('[ml-link-auto]', link)
    } catch (e) {
      console.warn('[ml-link-auto]', e instanceof Error ? e.message : e)
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.warn('[ml-poll]', msg)
    recordAudit({ source: 'poll', runId, event: 'ml_poll.falhou', level: 'error', detail: { erro: msg, duracaoMs: Date.now() - t0 } })
  } finally {
    mlPollBusy = false
  }
}

setTimeout(() => void runMercadoLivreRecentPoll(), 120_000)
setInterval(() => void runMercadoLivreRecentPoll(), ML_POLL_MS)

app.listen(env.port, () => {
  console.log(`Planilha Pro server on http://localhost:${env.port}`)
  console.log(`Data dir: ${env.dataDir}`)
})
