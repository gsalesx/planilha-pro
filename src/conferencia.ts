/**
 * Tela da prévia: abre ao clicar na foto de um pedido na planilha. Prévia grande à
 * esquerda e o resumo do pedido à direita.
 *
 * - ↓ / ↑ vai para o próximo / anterior cliente; ← / → passa as prévias do mesmo cliente.
 * - Enter = Concluído (etiqueta Correto no nome); E = Erro (etiqueta Erro no nome).
 * - Espaço = Pular: vai para o próximo cliente sem mudar nada neste.
 * - Concluído só vale depois de ver todas as prévias do cliente; senão abre a
 *   primeira que falta.
 * - Esc fecha e volta para a planilha.
 *
 * Os clientes saem das linhas visíveis da planilha (respeita data, filtros e ordem),
 * agrupadas pelo ID do pedido (linha principal + unidades filhas).
 */
import { instalarGestos } from './gestos'
import { STATUS_COLUMN_INDEX, findStatusOption } from './status'
import type { CellImage, SheetData } from './types'

export const CONF_COR_CORRETO = '#86efac'
export const CONF_COR_ERRO = '#fca5a5'

const COL_ID = 0
const COL_PRODUTO = 1
const COL_MODELO = 2
const COL_QTD = 3
const COL_USUARIO = 4
const COL_NOME = 6

interface Foto {
  /** índice da peça (linha) dentro do cliente */
  peca: number
  /** posição da foto dentro da peça (0, 1…) e total de fotos da peça */
  lado: number
  ladosNaPeca: number
  src: string
  /** chave estável para marcar como vista */
  chave: string
}

interface Peca {
  orderKey: string
  produto: string
  modelo: string
  /** status da linha (coluna F), como está na planilha */
  status: string
  titulo: string
  fotos: number[]
}

interface Cliente {
  id: string
  nome: string
  usuario: string
  orderKeys: string[]
  pecas: Peca[]
  fotos: Foto[]
  itens: Array<{ qtd: number; nome: string }>
}

export interface ConferenciaOptions {
  sheet: SheetData
  /** linhas na ordem em que aparecem na planilha */
  rows: number[]
  photoCols: readonly number[]
  /** foto clicada: a tela abre nela */
  startRow?: number | null
  startCol?: number | null
  imageSrc: (img: CellImage) => string
  /** etiqueta atual do nome (bg da coluna do destinatário) da peça */
  etiquetaAtual: (orderKey: string) => string | null
  /** grava a etiqueta no nome de todas as linhas do pedido */
  marcar: (orderKeys: string[], cor: string) => Promise<void>
}

function texto(v: unknown): string {
  return v == null ? '' : String(v).trim()
}

function montarClientes(o: ConferenciaOptions): { clientes: Cliente[]; inicio: number; inicioFoto: number } {
  const { sheet } = o
  const porId = new Map<string, Cliente>()
  const clientes: Cliente[] = []
  let inicio = 0
  let inicioFoto = 0
  for (const r of o.rows) {
    const row = sheet.rows[r] ?? []
    const orderKey = sheet.rowKeys?.[r] ?? texto(row[COL_ID])
    const id = texto(row[COL_ID]) || orderKey
    if (!id) continue
    let c = porId.get(id)
    if (!c) {
      c = { id, nome: '', usuario: '', orderKeys: [], pecas: [], fotos: [], itens: [] }
      porId.set(id, c)
      clientes.push(c)
    }
    if (o.startRow === r) inicio = clientes.indexOf(c)
    if (!c.nome) c.nome = texto(row[COL_NOME])
    if (!c.usuario) c.usuario = texto(row[COL_USUARIO])
    c.orderKeys.push(orderKey)
    const imgs = o.photoCols
      .map((col) => ({ col, img: sheet.images[`${r}:${col}`] }))
      .filter((x) => x.img && (x.img.url || x.img.blob))
    // Linha com Qnt 2+ (peça adicionada na mão na mesma linha) são várias peças: as
    // prévias da linha se dividem entre elas, em ordem. Qnt 1 = uma peça com todas as
    // prévias da linha (ex.: CAMISOLA + SHORT numa linha só).
    const qtd = Math.min(20, Math.max(1, Math.floor(Number(texto(row[COL_QTD]))) || 1))
    const porPeca = Math.max(1, Math.ceil(imgs.length / qtd))
    for (let u = 0; u < qtd; u++) {
      const pi = c.pecas.length
      const peca: Peca = {
        orderKey,
        produto: texto(row[COL_PRODUTO]) || 'Peça',
        modelo: texto(row[COL_MODELO]),
        status: texto(row[STATUS_COLUMN_INDEX]),
        titulo: '',
        fotos: [],
      }
      const minhas = imgs.slice(u * porPeca, (u + 1) * porPeca)
      if (minhas.length === 0) {
        // Peça sem prévia ainda conta: aparece como "sem prévia" para não passar batido.
        peca.fotos.push(c.fotos.length)
        c.fotos.push({ peca: pi, lado: 0, ladosNaPeca: 1, src: '', chave: `${orderKey}#vazia${u}` })
      } else {
        minhas.forEach((x, k) => {
          if (o.startRow === r && o.startCol === x.col) inicioFoto = c!.fotos.length
          peca.fotos.push(c!.fotos.length)
          c!.fotos.push({
            peca: pi,
            lado: k,
            ladosNaPeca: minhas.length,
            src: o.imageSrc(x.img!),
            chave: `${orderKey}#${x.col}`,
          })
        })
      }
      c.pecas.push(peca)
    }
  }
  for (const c of clientes) {
    if (!c.nome) c.nome = c.usuario || c.id
    const contagem = new Map<string, number>()
    for (const p of c.pecas) contagem.set(p.produto, (contagem.get(p.produto) ?? 0) + 1)
    c.itens = [...contagem].map(([nome, qtd]) => ({ qtd, nome }))
    const vistos = new Map<string, number>()
    for (const p of c.pecas) {
      const total = contagem.get(p.produto) ?? 1
      const n = (vistos.get(p.produto) ?? 0) + 1
      vistos.set(p.produto, n)
      p.titulo = total > 1 ? `${p.produto} ${n} de ${total}` : p.produto
    }
  }
  return { clientes, inicio, inicioFoto }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function plural(n: number, um: string, varios: string): string {
  return `${n} ${n === 1 ? um : varios}`
}

export function openConferencia(o: ConferenciaOptions): void {
  const { clientes, inicio, inicioFoto } = montarClientes(o)
  if (clientes.length === 0) return

  let ci = inicio
  let fi = Math.min(inicioFoto, clientes[inicio].fotos.length - 1)
  let aviso = ''
  let ocupado = false

  // Zoom da prévia, igual ao da prévia antiga: abre no máximo, rodinha/pinça dá zoom,
  // arrastar move, duplo clique alterna. Volta ao máximo a cada prévia nova.
  const ZOOM_MIN = 0.4
  const ZOOM_MAX = 2
  let zScale = ZOOM_MAX
  let zTx = 0
  let zTy = 0
  let zImg: HTMLImageElement | null = null
  let zArea: HTMLElement | null = null
  let zBadge: HTMLElement | null = null
  let desligarGestos: (() => void) | null = null

  const aplicarZoom = () => {
    if (!zImg || !zArea) return
    const baseW = zImg.clientWidth
    const baseH = zImg.clientHeight
    if (baseW > 0 && baseH > 0) {
      const sobraX = Math.max(0, (zScale * baseW - zArea.clientWidth) / 2)
      const sobraY = Math.max(0, (zScale * baseH - zArea.clientHeight) / 2)
      zTx = Math.max(-sobraX, Math.min(sobraX, zTx))
      zTy = Math.max(-sobraY, Math.min(sobraY, zTy))
    }
    zImg.style.transform = `translate(${zTx}px, ${zTy}px) scale(${zScale})`
    zArea.style.cursor = zScale > 1.001 ? 'grab' : 'zoom-in'
    if (zBadge) zBadge.textContent = `${Math.round(zScale * 100)}%`
  }

  const zoomNoPonto = (cx: number, cy: number, fator: number) => {
    if (!zImg) return
    const rect = zImg.getBoundingClientRect()
    const px = cx - (rect.left + rect.width / 2)
    const py = cy - (rect.top + rect.height / 2)
    const novo = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zScale * fator))
    if (novo === zScale) return
    const razao = novo / zScale
    zTx = px - (px - zTx) * razao
    zTy = py - (py - zTy) * razao
    zScale = novo
    if (zScale <= 1.001) { zScale = 1; zTx = 0; zTy = 0 }
    aplicarZoom()
  }

  const zoomNoCentro = (fator: number) => {
    if (!zArea) return
    const r = zArea.getBoundingClientRect()
    zoomNoPonto(r.left + r.width / 2, r.top + r.height / 2, fator)
  }
  const vistas = new Set<string>()
  /** marcação feita nesta conferência (antes do servidor responder) */
  const marcas = new Map<number, 'ok' | 'erro'>()

  const overlay = el('div', 'conf-overlay')
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-label', 'Conferência de embalagem')
  document.body.appendChild(overlay)

  const marcaDe = (i: number): 'ok' | 'erro' | null => {
    const local = marcas.get(i)
    if (local) return local
    const cores = clientes[i].orderKeys.map((k) => (o.etiquetaAtual(k) ?? '').toLowerCase())
    if (cores.length && cores.every((c) => c === CONF_COR_CORRETO)) return 'ok'
    if (cores.some((c) => c === CONF_COR_ERRO)) return 'erro'
    return null
  }

  const marcarVista = () => {
    const f = clientes[ci]?.fotos[fi]
    if (f) vistas.add(f.chave)
  }

  const faltando = (i: number) => clientes[i].fotos.map((f, k) => (vistas.has(f.chave) ? -1 : k)).filter((k) => k >= 0)

  const preCarregar = (i: number) => {
    for (const f of clientes[i]?.fotos ?? []) {
      if (f.src) {
        const img = new Image()
        img.src = f.src
      }
    }
  }

  const ir = (novoCi: number, novoFi: number) => {
    ci = novoCi
    fi = novoFi
    aviso = ''
    zScale = ZOOM_MAX
    zTx = 0
    zTy = 0
    marcarVista()
    preCarregar(ci + 1)
    render()
  }

  const proximoCliente = () => {
    if (ci >= clientes.length - 1) {
      aviso = 'Esse é o último cliente da lista.'
      render()
      return
    }
    ir(ci + 1, 0)
  }

  const marcar = async (tipo: 'ok' | 'erro') => {
    if (ocupado) return
    const c = clientes[ci]
    if (tipo === 'ok') {
      const f = faltando(ci)
      if (f.length) {
        fi = f[0]
        marcarVista()
        aviso = `${f.length === 1 ? 'Falta 1 prévia' : `Faltam ${f.length} prévias`} para conferir. Abri a primeira que falta.`
        render()
        return
      }
    }
    const anterior = marcas.get(ci)
    const meuCi = ci
    marcas.set(meuCi, tipo)
    ocupado = true
    try {
      await o.marcar(c.orderKeys, tipo === 'ok' ? CONF_COR_CORRETO : CONF_COR_ERRO)
    } catch {
      if (anterior) marcas.set(meuCi, anterior)
      else marcas.delete(meuCi)
      ocupado = false
      aviso = 'Não consegui salvar a etiqueta. Tente de novo.'
      render()
      return
    }
    ocupado = false
    if (meuCi !== ci) return
    if (ci >= clientes.length - 1) {
      aviso = 'Fim da lista.'
      render()
      return
    }
    ir(ci + 1, 0)
  }

  const fechar = () => {
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKeyUp, true)
    desligarGestos?.()
    overlay.remove()
  }

  function onKey(e: KeyboardEvent) {
    // Diálogo da planilha aberto por cima: deixa ele tratar a tecla.
    if (document.querySelector('.modal-overlay')) return
    e.stopPropagation()
    const n = clientes[ci].fotos.length
    switch (e.key) {
      case 'ArrowDown': proximoCliente(); break
      case 'ArrowUp': if (ci > 0) ir(ci - 1, 0); break
      case 'ArrowRight':
        if (fi < n - 1) ir(ci, fi + 1)
        else { aviso = 'Essa é a última prévia deste cliente.'; render() }
        break
      case 'ArrowLeft': if (fi > 0) ir(ci, fi - 1); break
      case 'Enter': void marcar('ok'); break
      case ' ': proximoCliente(); break
      case 'e': case 'E': void marcar('erro'); break
      case 'Escape': fechar(); break
      case '+': case '=': zoomNoCentro(1.25); break
      case '-': case '_': zoomNoCentro(1 / 1.25); break
      case '0': zScale = 1; zTx = 0; zTy = 0; aplicarZoom(); break
      default: return
    }
    e.preventDefault()
  }
  // Espaço num botão com foco também "clica" nele ao soltar a tecla; aqui Espaço é só Pular.
  function onKeyUp(e: KeyboardEvent) {
    if (e.key !== ' ' || document.querySelector('.modal-overlay')) return
    e.preventDefault()
    e.stopPropagation()
  }
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('keyup', onKeyUp, true)

  function render() {
    const c = clientes[ci]
    const f = c.fotos[fi]
    const peca = c.pecas[f.peca]
    const marca = marcaDe(ci)
    const total = c.fotos.length
    const vistasCliente = c.fotos.filter((x) => vistas.has(x.chave)).length
    const falta = total - vistasCliente
    const feitos = clientes.reduce((s, _, i) => s + (marcaDe(i) === 'ok' ? 1 : 0), 0)
    const erros = clientes.reduce((s, _, i) => s + (marcaDe(i) === 'erro' ? 1 : 0), 0)

    overlay.replaceChildren()

    // Barra de cima
    const topo = el('div', 'conf-topo')
    const esq = el('div', 'conf-topo-esq')
    esq.appendChild(el('span', 'conf-topo-titulo', 'Prévia do pedido'))
    const dica = el('span', 'conf-dica')
    dica.innerHTML =
      '<kbd>↑</kbd> <kbd>↓</kbd> cliente · <kbd>←</kbd> <kbd>→</kbd> prévias · <kbd>Enter</kbd> concluído · <kbd>E</kbd> erro · <kbd>Espaço</kbd> pular · rodinha: zoom · arrastar: mover · <kbd>Esc</kbd> sair'
    esq.appendChild(dica)
    const dir = el('div', 'conf-topo-dir')
    const pos = el('span')
    pos.innerHTML = `Cliente <b>${ci + 1}</b> de ${clientes.length}`
    dir.appendChild(pos)
    dir.appendChild(el('span', 'conf-ok-txt', `${feitos} certos`))
    dir.appendChild(el('span', 'conf-erro-txt', `${erros} com erro`))
    const sair = el('button', 'conf-sair', 'Fechar')
    sair.type = 'button'
    sair.addEventListener('click', fechar)
    dir.appendChild(sair)
    topo.append(esq, dir)

    // Corpo
    const corpo = el('div', 'conf-corpo')

    const previa = el('div', 'conf-previa')
    const rotulos = el('div', 'conf-previa-rotulos')
    rotulos.appendChild(el('span', 'conf-previa-peca', peca.titulo))
    const ladoTxt = f.ladosNaPeca > 1 ? `Prévia ${f.lado + 1} de ${f.ladosNaPeca} desta peça` : ''
    if (ladoTxt) rotulos.appendChild(el('span', 'conf-previa-lado', ladoTxt))
    previa.appendChild(rotulos)
    if (peca.modelo) previa.appendChild(el('span', 'conf-previa-modelo', peca.modelo))
    desligarGestos?.()
    desligarGestos = null
    zImg = null
    zArea = null
    zBadge = null
    if (f.src) {
      const area = el('div', 'conf-zoom')
      const img = el('img', 'conf-previa-img')
      img.src = f.src
      img.alt = `Prévia de ${peca.titulo}`
      img.draggable = false
      img.addEventListener('load', aplicarZoom)
      area.appendChild(img)
      previa.appendChild(area)
      const badge = el('span', 'conf-zoom-badge')
      previa.appendChild(badge)
      zImg = img
      zArea = area
      zBadge = badge
      area.addEventListener('wheel', (ev) => {
        ev.preventDefault()
        zoomNoPonto(ev.clientX, ev.clientY, ev.deltaY < 0 ? 1.18 : 1 / 1.18)
      }, { passive: false })
      area.addEventListener('dblclick', (ev) => {
        ev.preventDefault()
        if (zScale > 1.01) { zScale = 1; zTx = 0; zTy = 0; aplicarZoom() }
        else zoomNoPonto(ev.clientX, ev.clientY, 2.4)
      })
      desligarGestos = instalarGestos(area, {
        inicio: () => { area.style.cursor = zScale > 1.001 ? 'grabbing' : 'zoom-in' },
        arrastar: (dx, dy) => {
          if (zScale <= 1.001) return
          zTx += dx
          zTy += dy
          aplicarZoom()
        },
        pinca: (g) => {
          zTx += g.dx
          zTy += g.dy
          zoomNoPonto(g.cx, g.cy, g.escala)
        },
        fim: () => aplicarZoom(),
      })
    } else {
      previa.appendChild(el('div', 'conf-previa-vazia', 'Sem prévia nesta peça'))
    }
    const ant = el('button', 'conf-seta conf-seta-esq', '‹')
    ant.type = 'button'
    ant.setAttribute('aria-label', 'Prévia anterior')
    ant.disabled = fi === 0
    ant.addEventListener('click', () => { if (fi > 0) ir(ci, fi - 1) })
    const prox = el('button', 'conf-seta conf-seta-dir', '›')
    prox.type = 'button'
    prox.setAttribute('aria-label', 'Próxima prévia')
    prox.disabled = fi >= total - 1
    prox.addEventListener('click', () => { if (fi < total - 1) ir(ci, fi + 1) })
    previa.append(ant, prox)

    const painel = el('div', 'conf-painel')

    const cab = el('div', 'conf-cab')
    const nomeBox = el('div', 'conf-nome')
    if (marca === 'ok') nomeBox.style.background = CONF_COR_CORRETO
    if (marca === 'erro') nomeBox.style.background = CONF_COR_ERRO
    nomeBox.appendChild(el('h1', '', c.nome))
    cab.appendChild(nomeBox)
    if (marca) cab.appendChild(el('span', marca === 'ok' ? 'conf-marca-ok' : 'conf-marca-erro', marca === 'ok' ? 'Marcado como correto' : 'Marcado com erro'))
    const idBox = el('div', 'conf-pedido')
    idBox.appendChild(el('span', 'conf-pedido-rotulo', 'Pedido'))
    idBox.appendChild(el('span', 'conf-pedido-id', c.id))
    cab.appendChild(idBox)
    if (c.usuario && c.usuario !== c.nome) cab.appendChild(el('span', 'conf-usuario', c.usuario))

    // Status do pedido em destaque, com a cor da planilha. Peças com status diferentes
    // aparecem cada uma com o seu, dizendo quais peças são.
    const statusBox = el('div', 'conf-status')
    statusBox.appendChild(el('span', 'conf-status-rotulo', 'Status'))
    const porStatus = new Map<string, number[]>()
    c.pecas.forEach((p, pi) => {
      const lista = porStatus.get(p.status) ?? []
      lista.push(pi + 1)
      porStatus.set(p.status, lista)
    })
    for (const [st, nums] of porStatus) {
      const opt = findStatusOption(st)
      const pill = el('span', 'conf-status-pill', st || 'Sem status')
      pill.style.background = st ? opt.color : '#f4f4f5'
      pill.style.color = opt.textColor ?? '#18181b'
      if (!st) pill.classList.add('is-vazio')
      if (porStatus.size > 1) {
        const linha = el('div', 'conf-status-linha')
        linha.append(pill, el('span', 'conf-status-pecas', nums.length === 1 ? `Peça ${nums[0]}` : `Peças ${nums.join(', ')}`))
        statusBox.appendChild(linha)
      } else {
        statusBox.appendChild(pill)
      }
    }

    const resumo = el('div', 'conf-resumo')
    for (const it of c.itens) {
      const item = el('div', 'conf-resumo-item')
      item.append(el('span', 'conf-resumo-qtd', String(it.qtd)), el('span', 'conf-resumo-nome', it.nome))
      resumo.appendChild(item)
    }
    resumo.appendChild(el('span', 'conf-resumo-fotos', `${plural(total, 'prévia', 'prévias')} para achar`))

    const lista = el('div', 'conf-pecas')
    c.pecas.forEach((p, pi) => {
      const completa = p.fotos.every((k) => vistas.has(c.fotos[k].chave))
      const linha = el('div', 'conf-peca')
      if (pi === f.peca) linha.classList.add('is-atual')
      if (completa) linha.classList.add('is-completa')
      const nomePeca = c.pecas.length > 1 ? `Peça ${pi + 1}` : 'Peça'
      const tit = el('span', 'conf-peca-titulo', nomePeca)
      tit.title = p.titulo + (p.modelo ? ` · ${p.modelo}` : '')
      linha.appendChild(tit)
      p.fotos.forEach((k, lado) => {
        const ft = c.fotos[k]
        const b = el('button', 'conf-chip')
        b.type = 'button'
        const visto = vistas.has(ft.chave)
        if (k === fi) b.classList.add('is-atual')
        else if (visto) b.classList.add('is-vista')
        const rot = ft.src ? (p.fotos.length > 1 ? `Prévia ${lado + 1}` : 'Prévia') : 'Sem prévia'
        b.textContent = (visto && k !== fi ? '✓ ' : '') + rot
        b.addEventListener('click', () => ir(ci, k))
        linha.appendChild(b)
      })
      lista.appendChild(linha)
    })

    const prog = el('div', 'conf-prog')
    const progTxt = el('div', 'conf-prog-txt')
    progTxt.appendChild(el('span', '', `${vistasCliente} de ${total} conferidas`))
    progTxt.appendChild(el('span', falta ? 'conf-falta' : 'conf-tudo', falta ? `Faltam ${falta}` : 'Tudo conferido'))
    const barra = el('div', 'conf-barra')
    const enchido = el('div', 'conf-barra-cheia')
    enchido.style.width = `${Math.round((vistasCliente / total) * 100)}%`
    barra.appendChild(enchido)
    prog.append(progTxt, barra)

    painel.append(cab, statusBox, resumo, lista, prog)
    if (aviso) painel.appendChild(el('div', 'conf-aviso', aviso))

    const botoes = el('div', 'conf-botoes')
    const ok = el('button', 'conf-btn-ok')
    ok.type = 'button'
    if (falta) {
      ok.classList.add('is-bloqueado')
      ok.textContent = `Faltam ${plural(falta, 'prévia', 'prévias')}`
    } else {
      ok.textContent = 'Concluído ✓'
    }
    ok.disabled = ocupado
    ok.addEventListener('click', () => void marcar('ok'))
    const erro = el('button', 'conf-btn-erro', 'Erro')
    erro.type = 'button'
    erro.disabled = ocupado
    erro.addEventListener('click', () => void marcar('erro'))
    const pular = el('button', 'conf-btn-pular', 'Pular (Espaço)')
    pular.type = 'button'
    pular.title = 'Vai para o próximo cliente sem mudar nada neste'
    pular.addEventListener('click', proximoCliente)
    botoes.append(ok, erro, pular)
    painel.appendChild(botoes)

    corpo.append(previa, painel)
    overlay.append(topo, corpo)
    aplicarZoom()
  }

  marcarVista()
  preCarregar(ci + 1)
  render()
}
