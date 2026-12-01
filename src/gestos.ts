/**
 * Gestos de toque + mouse num só lugar, com Pointer Events.
 *
 * - 1 ponteiro (dedo, mouse ou caneta): arrastar.
 * - 2 dedos: pinça (afastar/aproximar = zoom) e giro, junto com o arrasto do ponto médio.
 *
 * O elemento precisa de `touch-action: none` no CSS: sem isso o navegador rouba o
 * gesto pra rolar/dar zoom na página e só chega `pointercancel`.
 *
 * Tudo em pixels de TELA (clientX/clientY); quem usa converte pro próprio sistema.
 */

export interface GestoPinca {
  /** Quanto o ponto médio dos dois dedos andou desde o último evento. */
  dx: number
  dy: number
  /** Razão entre a distância atual e a anterior dos dedos (>1 = afastou). */
  escala: number
  /** Quanto a linha entre os dedos girou, em graus (positivo = horário na tela). */
  rotacao: number
  /** Ponto médio atual dos dois dedos (clientX/clientY). */
  cx: number
  cy: number
}

export interface GestosOpcoes {
  /**
   * Um gesto começou ou mudou de número de dedos (1 → 2 ou 2 → 1).
   * Devolver `false` no primeiro ponteiro ignora o gesto inteiro.
   */
  inicio?: (dedos: number, ev: PointerEvent) => boolean | void
  /** Arrasto com 1 ponteiro: deslocamento desde o último evento. */
  arrastar?: (dx: number, dy: number, ev: PointerEvent) => void
  /** Pinça/giro com 2 dedos. */
  pinca?: (g: GestoPinca) => void
  /** Todos os ponteiros soltaram (ou o navegador cancelou o gesto). */
  fim?: () => void
}

interface Ponto {
  x: number
  y: number
}

function normalizarGraus(g: number): number {
  let r = g
  while (r > 180) r -= 360
  while (r < -180) r += 360
  return r
}

/** Liga os gestos no elemento. Devolve a função que desliga tudo. */
export function instalarGestos(el: HTMLElement, opts: GestosOpcoes): () => void {
  const pontos = new Map<number, Ponto>()
  let ativo = false
  let ultimo: Ponto = { x: 0, y: 0 }
  // Referência da pinça: distância, ângulo e ponto médio do evento anterior.
  let refDist = 0
  let refAng = 0
  let refMeio: Ponto = { x: 0, y: 0 }

  function doisPrimeiros(): [Ponto, Ponto] | null {
    const v = [...pontos.values()]
    return v.length >= 2 ? [v[0], v[1]] : null
  }

  function medirPinca(): void {
    const par = doisPrimeiros()
    if (!par) return
    const [a, b] = par
    refDist = Math.hypot(b.x - a.x, b.y - a.y) || 1
    refAng = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI
    refMeio = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  }

  /** Recomeça a referência quando muda o número de dedos — evita salto na transição. */
  function rebasear(ev: PointerEvent): void {
    if (pontos.size >= 2) {
      medirPinca()
    } else if (pontos.size === 1) {
      ultimo = [...pontos.values()][0]
    }
    opts.inicio?.(Math.min(pontos.size, 2), ev)
  }

  const onDown = (ev: PointerEvent) => {
    // Mouse: só o botão principal (o direito abre menu, o do meio rola).
    if (ev.pointerType === 'mouse' && ev.button !== 0) return
    if (pontos.size >= 2) return // 3º dedo em diante: ignora
    if (pontos.size === 0) {
      if (opts.inicio?.(1, ev) === false) return
      ativo = true
      pontos.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
      ultimo = { x: ev.clientX, y: ev.clientY }
    } else {
      pontos.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
      rebasear(ev)
    }
    try {
      el.setPointerCapture(ev.pointerId)
    } catch {
      // ponteiro já liberado pelo navegador — segue sem captura
    }
    ev.preventDefault()
  }

  const onMove = (ev: PointerEvent) => {
    if (!ativo || !pontos.has(ev.pointerId)) return
    pontos.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
    if (pontos.size === 1) {
      const dx = ev.clientX - ultimo.x
      const dy = ev.clientY - ultimo.y
      ultimo = { x: ev.clientX, y: ev.clientY }
      if (dx !== 0 || dy !== 0) opts.arrastar?.(dx, dy, ev)
      return
    }
    const par = doisPrimeiros()
    if (!par) return
    const [a, b] = par
    const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const ang = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI
    const meio = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    const g: GestoPinca = {
      dx: meio.x - refMeio.x,
      dy: meio.y - refMeio.y,
      escala: dist / refDist,
      rotacao: normalizarGraus(ang - refAng),
      cx: meio.x,
      cy: meio.y,
    }
    refDist = dist
    refAng = ang
    refMeio = meio
    opts.pinca?.(g)
  }

  const onUp = (ev: PointerEvent) => {
    if (!pontos.has(ev.pointerId)) return
    pontos.delete(ev.pointerId)
    try {
      el.releasePointerCapture(ev.pointerId)
    } catch {
      // já liberado
    }
    if (pontos.size === 0) {
      ativo = false
      opts.fim?.()
    } else {
      rebasear(ev)
    }
  }

  el.addEventListener('pointerdown', onDown)
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', onUp)
  el.addEventListener('pointercancel', onUp)
  el.addEventListener('lostpointercapture', onUp)

  return () => {
    el.removeEventListener('pointerdown', onDown)
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', onUp)
    el.removeEventListener('pointercancel', onUp)
    el.removeEventListener('lostpointercapture', onUp)
    pontos.clear()
    ativo = false
  }
}
