/**
 * Aviso de prazo mandado ao cliente junto com a prévia (botão "Marcar como prévia + aviso de prazo").
 *
 * O texto mora só aqui no servidor: a planilha manda `aviso: 'prazo_previa'` e o servidor põe o
 * texto. Assim, trocar o prazo vale na hora para todo mundo, mesmo com aba antiga aberta.
 */
export const AVISO_PRAZO_PREVIA =
  '⚠️ Lembrando que o prazo para aprovação é de até 4 horas úteis. Após esse período, seguiremos com a produção automaticamente.'

/** Trecho que todo aviso de prazo já mandado tem (o antigo de 24h também). */
const TRECHO_DO_AVISO = 'Lembrando que o prazo para aprova'

/**
 * Texto a mandar ao comprador a partir do corpo de `send-text-to-buyer`.
 * - `aviso: 'prazo_previa'` → aviso atual;
 * - aba com versão antiga da planilha ainda manda o aviso pronto em `text`: troca pelo atual;
 * - qualquer outro texto segue como veio.
 */
export function textoParaComprador(body: unknown): string {
  const b = (body ?? {}) as { text?: unknown; aviso?: unknown }
  if (b.aviso === 'prazo_previa') return AVISO_PRAZO_PREVIA
  const text = typeof b.text === 'string' ? b.text : ''
  if (text.includes(TRECHO_DO_AVISO)) return AVISO_PRAZO_PREVIA
  return text
}
