/**
 * Teclado virtual no celular: expõe a área VISÍVEL da tela em CSS.
 *
 * No iPhone o teclado não encolhe a página — só a "visual viewport". Um painel
 * `position: fixed; height: 100%` (chat, editor de foto) fica com o rodapé e o campo
 * de mensagem atrás do teclado. Aqui a altura e o deslocamento visíveis viram
 * `--vv-altura` / `--vv-topo` no <html>, e o CSS mobile usa esses valores nos painéis
 * de tela cheia. No computador as variáveis existem mas o CSS não as usa.
 */
export function acompanharTecladoVirtual(): void {
  const vv = window.visualViewport
  if (!vv) return
  const raiz = document.documentElement
  let quadro = 0
  const aplicar = () => {
    quadro = 0
    raiz.style.setProperty('--vv-altura', `${Math.round(vv.height)}px`)
    raiz.style.setProperty('--vv-topo', `${Math.round(vv.offsetTop)}px`)
  }
  const agendar = () => {
    if (!quadro) quadro = requestAnimationFrame(aplicar)
  }
  aplicar()
  vv.addEventListener('resize', agendar)
  vv.addEventListener('scroll', agendar)

  // Campo focado: garante que ele apareça acima do teclado depois que a tela encolhe.
  document.addEventListener('focusin', (ev) => {
    const alvo = ev.target
    const digitavel =
      alvo instanceof HTMLTextAreaElement ||
      (alvo instanceof HTMLInputElement &&
        !['range', 'checkbox', 'radio', 'color', 'file', 'button', 'submit'].includes(alvo.type))
    if (!digitavel) return
    if (!window.matchMedia('(pointer: coarse)').matches) return
    window.setTimeout(() => {
      alvo.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 300)
  })
}
