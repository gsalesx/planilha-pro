/**
 * Quantas fotos uma peça aceita.
 *
 * Shopee, TikTok e Mercado Livre continuam com 2 fotos (foto 1 e foto 2), como
 * sempre foi. Pedidos MANUAIS — a aba "Pedidos WhatsApp" e o Criador de artes
 * (artes.html) — aceitam até 8: tem cliente que quer 3, 4, 5 fotos na mesma peça
 * (decisão do dono, 2026-11-27).
 *
 * O banco já guarda a foto por número (`piece_images.slot`, sem trava em 2), então
 * isto é só a regra de quem pode passar do 2.
 */
import { db } from './db.js'
import { WHATSAPP_WORKBOOK_ID } from './marketplace.js'

/** Sentinel de `order_pieces.workbook_id` das peças do Criador de artes (ver routes/artes.ts). */
export const ARTES_WORKBOOK_ID = 'artes-avulsas'

export const MAX_FOTOS_PADRAO = 2
export const MAX_FOTOS_MANUAL = 8

export function ehPedidoManual(workbookId: string): boolean {
  return workbookId === WHATSAPP_WORKBOOK_ID || workbookId === ARTES_WORKBOOK_ID
}

export function maxFotosDoWorkbook(workbookId: string): number {
  return ehPedidoManual(workbookId) ? MAX_FOTOS_MANUAL : MAX_FOTOS_PADRAO
}

/** Peça que não existe cai no padrão (2): quem chama já devolve 404 depois. */
export function maxFotosDaPeca(pieceId: number): number {
  const row = db.prepare('SELECT workbook_id FROM order_pieces WHERE id = ?').get(pieceId) as
    | { workbook_id: string }
    | undefined
  return row ? maxFotosDoWorkbook(row.workbook_id) : MAX_FOTOS_PADRAO
}

/** Foto 1..N da peça (N = 2 nos marketplaces, 8 nos manuais). */
export function slotValido(pieceId: number, slot: number): boolean {
  return Number.isInteger(slot) && slot >= 1 && slot <= maxFotosDaPeca(pieceId)
}

/** [1, 2] nos marketplaces; [1..8] nos manuais. */
export function slotsDaPeca(pieceId: number): number[] {
  return Array.from({ length: maxFotosDaPeca(pieceId) }, (_, i) => i + 1)
}
