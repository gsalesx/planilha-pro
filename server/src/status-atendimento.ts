/**
 * Status que o atendimento (rotina da IA) muda sozinho, e de onde pode vir (regra do dono,
 * 03/12/2026):
 * - "Pré-aprovado": o cliente aprovou a prévia no chat; o operador confere e passa para Aprovado.
 * - "Editar": o cliente pediu uma troca que a loja aceitou antes da produção.
 * Qualquer outro caminho (produção, pronto, cancelado...) fica com a equipe.
 *
 * Usado por POST /atendimento/pedidos/:orderKey/status e por POST /ia/ajustar/:orderKey.
 */
import { recordAudit } from './audit.js'
import { db, nowMs } from './db.js'
import { MP_COL_INTERNAL_STATUS } from './marketplace-columns.js'
import { SHOPEE_WORKBOOK_ID } from './marketplace.js'

export const STATUS_DO_ATENDIMENTO: Record<string, ReadonlySet<string>> = {
  'Pré-aprovado': new Set(['Prévia']),
  Editar: new Set(['Prévia', 'Aprovado', 'Pré-aprovado']),
}

export type ResultadoStatus =
  | { ok: true; de: string; para: string; mudou: boolean }
  | { ok: false; http: number; error: string; de?: string }

function statusDe(linha: string): string {
  try {
    return String((JSON.parse(linha) as unknown[])[MP_COL_INTERNAL_STATUS] ?? '').trim()
  } catch {
    return ''
  }
}

/** Status interno atual do pedido (linha da chave pedida), ou null se não existe. */
export function statusDoPedido(orderKey: string): string | null {
  const pedido = db
    .prepare('SELECT row_json FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(SHOPEE_WORKBOOK_ID, orderKey) as { row_json: string } | undefined
  return pedido ? statusDe(pedido.row_json) : null
}

/** Muda o status de todas as linhas do pedido, só pelos caminhos de STATUS_DO_ATENDIMENTO. */
export function mudarStatusDoAtendimento(orderKey: string, paraBruto: string, motivo: string, quem: string): ResultadoStatus {
  const para = paraBruto.trim()
  const origens = STATUS_DO_ATENDIMENTO[para]
  if (!origens) return { ok: false, http: 400, error: 'status deve ser "Pré-aprovado" ou "Editar"' }
  const pedido = db
    .prepare('SELECT id, row_json FROM orders WHERE workbook_id = ? AND order_key = ?')
    .get(SHOPEE_WORKBOOK_ID, orderKey) as { id: string; row_json: string } | undefined
  if (!pedido) return { ok: false, http: 404, error: 'Pedido não encontrado' }
  const de = statusDe(pedido.row_json)
  if (de === para) return { ok: true, de, para, mudou: false }
  if (!origens.has(de)) return { ok: false, http: 409, error: `O pedido está como "${de || 'vazio'}"; daí só a equipe muda.`, de }

  const linhas = pedido.id
    ? (db.prepare('SELECT order_key, row_json FROM orders WHERE workbook_id = ? AND id = ?').all(SHOPEE_WORKBOOK_ID, pedido.id) as Array<{ order_key: string; row_json: string }>)
    : [{ order_key: orderKey, row_json: pedido.row_json }]
  const agora = nowMs()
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
        detail: { de, para, motivo: motivo.slice(0, 300), quem, origem: 'atendimento' },
      })
    }
    db.prepare('UPDATE workbooks SET updated_at = ? WHERE id = ?').run(agora, SHOPEE_WORKBOOK_ID)
  })()
  return { ok: true, de, para, mudou: true }
}
