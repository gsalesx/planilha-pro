/**
 * Atendimento — o que a tela (atendimento.ts) e o painel da mensagem do pedido
 * (atendimento-mensagem-pedido.ts) usam em comum: escapar texto e chamar /api/atendimento.
 */
import { AuthRequiredError } from './api'

export function esc(texto: unknown): string {
  return String(texto ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Chamada a /api/atendimento. Sessão vencida vira AuthRequiredError; o resto, Error com a mensagem do servidor. */
export async function api<T>(caminho: string, init: RequestInit = {}): Promise<T> {
  const corpoJson = typeof init.body === 'string'
  const resposta = await fetch(`/api/atendimento${caminho}`, {
    credentials: 'include',
    ...init,
    headers: { ...(corpoJson ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
  })
  if (resposta.status === 401) throw new AuthRequiredError()
  const dados = (await resposta.json().catch(() => ({ error: resposta.statusText }))) as { error?: string }
  if (!resposta.ok) throw new Error(dados.error ?? `Erro ${resposta.status}`)
  return dados as T
}

export function post<T>(caminho: string, corpo: unknown = {}): Promise<T> {
  return api<T>(caminho, { method: 'POST', body: JSON.stringify(corpo) })
}
