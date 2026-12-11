/**
 * Editor de foto do picker web — substitui o `EditorWin` (Tkinter) do
 * `picker_coracao.py`.
 *
 * O preview é desenhado no PRÓPRIO navegador (canvas) pra arrastar/zoom/girar
 * ficarem instantâneos; o servidor só é chamado ao salvar, quando compõe a
 * versão definitiva com o mesmo código do render final. A geometria aqui
 * espelha `render-foto.ts`: rotaciona → escala pra `width` → posiciona a
 * partir do centro com dx/dy.
 */
import { instalarGestos } from './gestos'

const CANVAS = 900
/** Laranja da guia de corte — precisa destacar sobre pele, roupa e fundo claro. */
const GUIA_COR = '#ff7a18'

export type ModoFoto = 'coracao' | 'recorte' | 'face'

export interface AjusteFoto {
  width?: number
  dx?: number
  dy?: number
  rotation?: number
}

/** 'original' = corta a foto COM fundo direto (uso legítimo — nem toda foto precisa de
 *  remoção); 'sem_fundo' = usa a silhueta recortada pelo PicWish. */
export type FonteRecorte = 'original' | 'sem_fundo'

const FUNDO_COR_PADRAO = '#ff0000'
const FUNDO_CORES = ['#ff0000']
const BORDA_COR_PADRAO = '#ffffff'
const BORDA_PX = 13

interface EstadoServidor {
  modo: ModoFoto
  ajuste: AjusteFoto
  uWidth: number
  temSemFundo: boolean
  temComposta: boolean
  fonteRecorte: FonteRecorte
  fundoCor: string
  bordaCor: string
  semBorda: boolean
  /** Foto ainda não baixada pro servidor — URL do CDN pro NAVEGADOR carregar
   *  direto (evita o servidor precisar baixar só pra mostrar o preview). */
  pendingUrl: string | null
}

export interface PickerEditorOpts {
  pieceId: number
  slot: 1 | 2
  /** Rótulo mostrado no topo (ex. "G MASCULINO — Foto 1"). */
  titulo?: string
  /** Posição na fila do "Ajustar todas" — só pra mostrar "3 de 8". */
  fila?: { indice: number; total: number }
  /** Chamado após salvar, pra a tela de trás atualizar a miniatura. */
  onSalvo?: () => void
}

/** Item da fila do "Ajustar todas". */
export interface ItemFila {
  pieceId: number
  slot: 1 | 2
  titulo: string
}

/**
 * Percorre várias fotos em sequência — equivalente ao picker local, que passa
 * de slot em slot. Salvar avança pra próxima; fechar (Esc/×) interrompe a fila.
 */
export async function abrirPickerFila(
  itens: ItemFila[],
  onSalvo?: () => void,
): Promise<void> {
  for (let i = 0; i < itens.length; i++) {
    const item = itens[i]
    const r = await abrirPickerEditor({
      ...item,
      fila: { indice: i + 1, total: itens.length },
      onSalvo,
    })
    if (r === 'cancelado') return // operador fechou: não segue a fila
  }
}

/** Tamanho da foto rotacionada-expandida — precisa bater com o `expand` do PIL. */
function tamanhoRotacionado(w: number, h: number, graus: number): { w: number; h: number } {
  const r = (graus * Math.PI) / 180
  const c = Math.abs(Math.cos(r))
  const s = Math.abs(Math.sin(r))
  return { w: w * c + h * s, h: w * s + h * c }
}

function carregarImagem(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    // SEM crossOrigin: as rotas são same-origin e exigem sessão. `anonymous`
    // faz o navegador OMITIR o cookie → 401 → a imagem nunca carrega.
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`falha ao carregar ${url}`))
    img.src = url
  })
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: 'include', ...init })
  const txt = await r.text()
  const body = txt ? (JSON.parse(txt) as T & { error?: string }) : ({} as T)
  if (!r.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${r.status}`)
  return body
}

/** Resolve quando o editor fecha: 'salvo' segue a fila, 'cancelado' interrompe. */
export async function abrirPickerEditor(
  opts: PickerEditorOpts,
): Promise<'salvo' | 'cancelado'> {
  const { pieceId, slot } = opts
  const base = `/api/pieces/${pieceId}/photo/${slot}`

  const estado = await api<EstadoServidor>(`${base}/ajuste`)
  let modo: ModoFoto = estado.modo
  // Altura fixa da cápsula (864 − 36). Com essa largura o raio fecha um círculo.
  const LARGURA_REDONDA = 828
  let uWidth = estado.uWidth || 600
  const ajuste: Required<AjusteFoto> = {
    width: estado.ajuste.width ?? 0,
    dx: estado.ajuste.dx ?? 0,
    dy: estado.ajuste.dy ?? 0,
    rotation: estado.ajuste.rotation ?? 0,
  }
  let fonteRecorte: FonteRecorte = estado.fonteRecorte
  let fundoCor = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(estado.fundoCor ?? '')
    ? estado.fundoCor.toLowerCase()
    : FUNDO_COR_PADRAO
  let bordaCor = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(estado.bordaCor ?? '')
    ? estado.bordaCor.toLowerCase()
    : BORDA_COR_PADRAO
  let semBorda = estado.semBorda === true
  let temSemFundo = estado.temSemFundo
  // Foto ainda não baixada pro servidor — o NAVEGADOR busca a URL do CDN direto
  // (mesmo caminho que qualquer navegador usa), sem esperar o servidor baixar só
  // pra mostrar o preview. `carregarFonte()` usa isso enquanto existir; assim que
  // Salvar/Remover fundo baixam de vez no servidor (garantirFoto), zeramos aqui
  // pra próxima carga usar a cópia já persistida.
  let pendingUrl = estado.pendingUrl

  const overlay = document.createElement('div')
  overlay.className = 'picker-editor-backdrop'
  overlay.innerHTML = `
    <section class="picker-editor" role="dialog" aria-label="Ajustar foto">
      <header class="picker-editor-header">
        <h2>${opts.titulo ? escapeHtml(opts.titulo) : `Foto ${slot}`}</h2>
        ${
          opts.fila
            ? `<span class="picker-editor-fila">${opts.fila.indice} de ${opts.fila.total}</span>`
            : ''
        }
        <button type="button" class="picker-editor-close" aria-label="Fechar">×</button>
      </header>

      <div class="picker-editor-body">
        <div class="picker-editor-palco">
          <div class="picker-editor-duplo">
            <figure>
              <figcaption>Foto — arraste pra posicionar</figcaption>
              <canvas class="picker-editor-canvas" width="${CANVAS}" height="${CANVAS}"></canvas>
            </figure>
            <figure>
              <figcaption>Resultado</figcaption>
              <canvas class="picker-editor-canvas picker-editor-canvas--saida" width="${CANVAS}" height="${CANVAS}"></canvas>
            </figure>
          </div>
          <div class="picker-editor-dica">
            <span class="picker-editor-dica-mouse">arraste: mover · roda: zoom · shift+roda: girar</span>
            <span class="picker-editor-dica-toque">1 dedo: mover · pinça: zoom · gire 2 dedos: girar</span>
          </div>
        </div>

        <aside class="picker-editor-controles">
          <div class="picker-editor-grupo">
            <span class="picker-editor-label">Formato</span>
            <div class="picker-editor-modos">
              <button type="button" data-modo="coracao">Coração</button>
              <button type="button" data-modo="recorte">Recorte</button>
              <button type="button" data-modo="face">Rosto</button>
            </div>
          </div>

          <div class="picker-editor-grupo" data-so-recorte>
            <span class="picker-editor-label">Largura do recorte <b class="v-uwidth"></b></span>
            <div class="picker-editor-uwidth">
              <input type="range" class="in-uwidth" min="200" max="1000" step="1" />
              <button type="button" class="btn in-redondo" title="Largura igual à altura da cápsula — recorte circular">Redondo</button>
            </div>
          </div>

          <div class="picker-editor-grupo" data-so-fonte>
            <span class="picker-editor-label">Foto</span>
            <div class="picker-editor-fonte">
              <button type="button" class="btn in-fonte-original" title="Corta a foto ORIGINAL, com fundo">🖼 Foto original</button>
              <button type="button" class="btn in-removebg" title="Corta a silhueta sem fundo (PicWish)">✂ Remover fundo</button>
            </div>
          </div>

          <div class="picker-editor-grupo" data-so-fundo-cor>
            <span class="picker-editor-label">Fundo da imagem</span>
            <div class="picker-editor-fundo-cores">
              <button type="button" class="color-swatch in-fundo-swatch" style="background:${FUNDO_COR_PADRAO}" data-fundo="${FUNDO_COR_PADRAO}" title="Vermelho"></button>
              <label class="color-custom in-fundo-custom" title="Cor personalizada">
                🎨<input type="color" class="in-fundo-cor color-custom-input" value="${FUNDO_COR_PADRAO}" />
              </label>
            </div>
          </div>

          <div class="picker-editor-grupo">
            <span class="picker-editor-label">Borda</span>
            <div class="picker-editor-fundo-cores">
              <button type="button" class="btn in-sem-borda" title="Sem borda">Sem borda</button>
              <button type="button" class="color-swatch in-borda-swatch" style="background:${BORDA_COR_PADRAO}" data-borda="${BORDA_COR_PADRAO}" title="Branca"></button>
              <label class="color-custom in-borda-custom" title="Cor da borda">
                🎨<input type="color" class="in-borda-cor color-custom-input" value="${BORDA_COR_PADRAO}" />
              </label>
            </div>
          </div>

          <div class="picker-editor-grupo" data-so-face>
            <span class="picker-editor-label">Face cutout (PicWish)</span>
            <div class="picker-editor-fonte">
              <button type="button" class="btn in-facecut" title="Recorta só o rosto (PicWish Face Cutout)">✂ Recortar rosto</button>
            </div>
          </div>

          <div class="picker-editor-grupo">
            <span class="picker-editor-label">Zoom <b class="v-zoom"></b></span>
            <input type="range" class="in-zoom" min="20" max="400" step="1" />
          </div>

          <div class="picker-editor-grupo">
            <span class="picker-editor-label">Girar <b class="v-rot"></b></span>
            <div class="picker-editor-rot-wrap">
              <svg class="picker-editor-rot-disco" viewBox="0 0 120 120" width="120" height="120">
                <circle class="picker-editor-rot-trilha" cx="60" cy="60" r="52"></circle>
                <circle class="picker-editor-rot-bola" cx="60" cy="8" r="9"></circle>
              </svg>
              <div class="picker-editor-rot-90">
                <button type="button" data-rot="-90" title="Girar -90°">-90°</button>
                <button type="button" data-rot="90" title="Girar +90°">+90°</button>
              </div>
            </div>
          </div>

          <div class="picker-editor-grupo" data-so-mascara>
            <span class="picker-editor-label">Borracha</span>
            <div class="picker-editor-borracha">
              <button type="button" class="in-borracha">Apagar</button>
              <button type="button" class="in-restaurar" title="Pinta de volta a parte que foi removida">Restaurar</button>
              <button type="button" class="in-borracha-desfazer" title="Desfazer o último traço (Ctrl+Z)" disabled>←</button>
              <button type="button" class="in-borracha-refazer" title="Refazer (Ctrl+Y)" disabled>→</button>
              <input type="range" class="in-brush" min="10" max="200" step="5" value="60" />
            </div>
          </div>

          <div class="picker-editor-acoes">
            <button type="button" class="btn in-reset">Resetar</button>
            <button type="button" class="btn btn-primary in-salvar">Salvar</button>
          </div>
          <div class="picker-editor-status"></div>
        </aside>
      </div>
    </section>
  `
  document.body.appendChild(overlay)

  const q = <T extends HTMLElement>(sel: string): T => overlay.querySelector<T>(sel)!
  const canvas = q<HTMLCanvasElement>('.picker-editor-canvas')
  const ctx = canvas.getContext('2d')!
  const saida = q<HTMLCanvasElement>('.picker-editor-canvas--saida')
  const ctxSaida = saida.getContext('2d')!
  const status = q('.picker-editor-status')
  const inZoom = q<HTMLInputElement>('.in-zoom')
  const inUWidth = q<HTMLInputElement>('.in-uwidth')
  const inBrush = q<HTMLInputElement>('.in-brush')

  const setStatus = (msg: string, erro = false) => {
    status.textContent = msg
    status.classList.toggle('erro', erro)
  }

  /* ---------------- carregamento das imagens ---------------- */
  let fonte: HTMLImageElement | null = null
  // Falha aqui NÃO pode abortar a montagem do editor (era o que deixava os
  // botões sem efeito): sem a máscara, cai no contorno desenhado à mão.
  let heart: HTMLImageElement | null = null
  let heartGrown: HTMLImageElement | null = null
  try {
    heart = await carregarImagem('/api/picker/mask/heart')
  } catch {
    heart = null
  }
  try {
    heartGrown = await carregarImagem('/api/picker/mask/heart-grown')
  } catch {
    heartGrown = null
  }

  /**
   * `heart-mask.png` é ESCALA DE CINZA sem canal alpha (é o formato que o sharp
   * espera no servidor, que lê o canal L como máscara). No navegador ela carrega
   * 100% opaca, então usá-la direto em `destination-out`/`destination-in` apagava
   * ou preservava o quadro INTEIRO — era por isso que a mascaração do coração não
   * aparecia. Aqui a luminância vira alpha, produzindo a máscara de verdade.
   */
  function mascaraComAlpha(img: HTMLImageElement): HTMLCanvasElement {
    const m = document.createElement('canvas')
    m.width = CANVAS
    m.height = CANVAS
    const mc = m.getContext('2d')!
    mc.drawImage(img, 0, 0, CANVAS, CANVAS)
    const dados = mc.getImageData(0, 0, CANVAS, CANVAS)
    const px = dados.data
    for (let i = 0; i < px.length; i += 4) {
      px[i + 3] = px[i] // luminância → alpha
      px[i] = 255
      px[i + 1] = 255
      px[i + 2] = 255
    }
    mc.putImageData(dados, 0, 0)
    return m
  }

  /**
   * Anel de contorno de uma máscara: dilata a silhueta em 8 direções e subtrai a
   * original, sobrando só a borda. É o que dá a linha grossa e destacada em cima
   * da foto — sem isso o único indício do formato era um escurecimento sutil.
   */
  function anelDaMascara(m: HTMLCanvasElement, cor: string, espessura: number): HTMLCanvasElement {
    const anel = document.createElement('canvas')
    anel.width = CANVAS
    anel.height = CANVAS
    const c = anel.getContext('2d')!
    const e = espessura
    const desloc: Array<[number, number]> = [
      [-e, 0], [e, 0], [0, -e], [0, e],
      [-e, -e], [e, -e], [-e, e], [e, e],
    ]
    for (const [ox, oy] of desloc) c.drawImage(m, ox, oy, CANVAS, CANVAS)
    c.globalCompositeOperation = 'source-in'
    c.fillStyle = cor
    c.fillRect(0, 0, CANVAS, CANVAS)
    c.globalCompositeOperation = 'destination-out'
    c.drawImage(m, 0, 0, CANVAS, CANVAS)
    return anel
  }

  // getImageData lança SecurityError em canvas "tainted". Aqui é same-origin,
  // então não deveria acontecer — mas uma exceção nesta linha derrubaria a
  // montagem do editor inteiro (foi assim que os botões sumiram da outra vez).
  let heartMask: HTMLCanvasElement | null = null
  let heartAnel: HTMLCanvasElement | null = null
  let heartGrownMask: HTMLCanvasElement | null = null
  try {
    heartMask = heart ? mascaraComAlpha(heart) : null
    heartAnel = heartMask ? anelDaMascara(heartMask, GUIA_COR, 5) : null
    heartGrownMask = heartGrown ? mascaraComAlpha(heartGrown) : null
  } catch {
    heartMask = null
    heartAnel = null
    heartGrownMask = null
  }

  /** Foto sem fundo já com os traços de apagar/restaurar (mesma resolução). null = sem edição. */
  let editada: HTMLCanvasElement | null = null
  /**
   * De onde o pincel Restaurar copia os pixels. No recorte é a foto original (mesmo
   * enquadramento do PicWish, então volta até o que o PicWish tirou). No rosto o
   * face cutout vem cortado e não alinha com a original: aí só volta o que a borracha apagou.
   */
  let origemRestauro: HTMLImageElement | null = null
  let borrachaAtiva = false
  let restaurando = false
  /** Posição do mouse no canvas — só usada pra desenhar a bolinha da borracha. */
  let cursor: { x: number; y: number } | null = null
  /** Cada item é a máscara ANTES de um traço. A seta pra trás volta um traço; a da frente refaz. */
  const HISTORICO_MAX = 30
  let historico: Array<HTMLCanvasElement | null> = []
  let futuro: Array<HTMLCanvasElement | null> = []
  let tracoAtivo = false
  let mascaraAntes: HTMLCanvasElement | null = null

  function clonarMascara(src: HTMLCanvasElement | null): HTMLCanvasElement | null {
    if (!src) return null
    const copia = document.createElement('canvas')
    copia.width = src.width
    copia.height = src.height
    copia.getContext('2d')!.drawImage(src, 0, 0)
    return copia
  }

  function atualizarSetas(): void {
    q<HTMLButtonElement>('.in-borracha-desfazer').disabled = historico.length === 0
    q<HTMLButtonElement>('.in-borracha-refazer').disabled = futuro.length === 0
  }

  function limparHistoricoBorracha(): void {
    historico = []
    futuro = []
    tracoAtivo = false
    mascaraAntes = null
    atualizarSetas()
  }

  function guardarAntesDoTraco(): void {
    if (tracoAtivo) return
    tracoAtivo = true
    mascaraAntes = clonarMascara(editada)
  }

  function confirmarTraco(): void {
    if (!tracoAtivo) return
    tracoAtivo = false
    historico.push(mascaraAntes)
    if (historico.length > HISTORICO_MAX) historico.shift()
    futuro = []
    mascaraAntes = null
    atualizarSetas()
  }

  function desfazerBorracha(): void {
    if (tracoAtivo || historico.length === 0) return
    futuro.push(clonarMascara(editada))
    editada = historico.pop() ?? null
    desenhar()
    atualizarSetas()
  }

  function refazerBorracha(): void {
    if (tracoAtivo || futuro.length === 0) return
    historico.push(clonarMascara(editada))
    editada = futuro.pop() ?? null
    desenhar()
    atualizarSetas()
  }

  async function carregarFonte(): Promise<void> {
    // Sem-fundo / face-cutout NUNCA vêm da URL pendente (são derivados no servidor) —
    // só a foto ORIGINAL (coração, ou recorte/rosto antes do PicWish) pode vir do CDN.
    const original = pendingUrl ?? `${base}?t=${Date.now()}`
    const usaSemFundo = fonteRecorte === 'sem_fundo'
    const url = usaSemFundo ? `${base}/sem-fundo` : original
    try {
      fonte = await carregarImagem(url)
      // Sem `width` salvo: começa com a foto cobrindo o canvas inteiro.
      if (!ajuste.width) {
        const r = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
        ajuste.width = Math.round((CANVAS / Math.min(r.w, r.h)) * r.w)
      }
      editada = null
      origemRestauro = null
      limparHistoricoBorracha()
      desenhar()
      if (usaSemFundo && (modo === 'recorte' || modo === 'coracao')) void carregarOrigemRestauro(fonte)
    } catch {
      fonte = null
      if ((modo === 'recorte' || modo === 'coracao') && fonteRecorte === 'sem_fundo') {
        setStatus(
          modo === 'coracao'
            ? 'O coração sem fundo precisa da silhueta — clique em "✂ Remover fundo".'
            : 'O recorte precisa da foto sem fundo — clique em "✂ Remover fundo" (botão abaixo).',
          true,
        )
        q<HTMLButtonElement>('.in-removebg').classList.add('destaque')
      } else if (modo === 'face' && fonteRecorte === 'sem_fundo') {
        setStatus('O rosto precisa do face cutout — clique em "✂ Recortar rosto".', true)
        q<HTMLButtonElement>('.in-facecut').classList.add('destaque')
      } else {
        setStatus('Não consegui carregar a foto.', true)
      }
      desenhar()
    }
  }

  async function carregarOrigemRestauro(semFundo: HTMLImageElement): Promise<void> {
    try {
      const img = await carregarImagem(`${base}?t=${Date.now()}`)
      const proporcaoSemFundo = semFundo.naturalWidth / semFundo.naturalHeight
      const proporcaoOriginal = img.naturalWidth / img.naturalHeight
      if (fonte !== semFundo || Math.abs(proporcaoOriginal / proporcaoSemFundo - 1) > 0.015) return
      origemRestauro = img
    } catch {
      // sem a original, Restaurar só desfaz o que a borracha apagou
    }
  }

  /* ---------------- desenho do preview ---------------- */
  /** Carimba a foto com o enquadramento atual no contexto dado. */
  function desenharFoto(c: CanvasRenderingContext2D): void {
    if (!fonte) return
    const rot = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    const escala = (ajuste.width || rot.w) / rot.w
    const dw = fonte.naturalWidth * escala
    const dh = fonte.naturalHeight * escala
    c.save()
    c.translate(CANVAS / 2 + ajuste.dx, CANVAS / 2 + ajuste.dy)
    c.rotate((ajuste.rotation * Math.PI) / 180)
    c.imageSmoothingQuality = 'high'
    c.drawImage(editada ?? fonte, -dw / 2, -dh / 2, dw, dh)
    c.restore()
  }

  /**
   * Contorno do formato — é a "mascaração" que mostra onde vai cortar.
   * Escurece o que fica de fora e traça a borda em laranja por cima: só o
   * escurecimento era discreto demais pra enxergar em foto clara.
   */
  function desenharGuia(c: CanvasRenderingContext2D): void {
    c.save()
    if (modo === 'face') {
      // Sem moldura — a silhueta é a do próprio face cutout. Só um leve
      // escurecimento atrás pra a transparência não "sumir" no fundo branco.
      c.fillStyle = 'rgba(15,23,42,.18)'
      c.fillRect(0, 0, CANVAS, CANVAS)
    } else if (modo === 'recorte') {
      // Fora da cápsula escurecido, com a mesma leitura do modo coração: o cinza é o
      // que vai FICAR DE FORA, não o que fica dentro.
      // ⚠️ `caminhoCapsula` chama `c.beginPath()` — se o retângulo externo fosse
      // desenhado ANTES dela nesta mesma trajetória, esse beginPath apagaria o
      // retângulo e o fill('evenodd') acabava enxergando só a cápsula sozinha,
      // pintando ela por DENTRO (exatamente o inverso do esperado). O retângulo tem
      // que vir DEPOIS de caminhoCapsula já ter aberto o novo Path2D.
      c.save()
      caminhoCapsula(c, uWidth)
      c.rect(0, 0, CANVAS, CANVAS)
      c.fillStyle = 'rgba(15,23,42,.45)'
      c.fill('evenodd')
      c.restore()
      // Halo escuro por baixo pra linha não sumir em foto clara.
      caminhoCapsula(c, uWidth)
      c.strokeStyle = 'rgba(15,23,42,.55)'
      c.lineWidth = 11
      c.stroke()
      caminhoCapsula(c, uWidth)
      c.strokeStyle = GUIA_COR
      c.lineWidth = 5
      c.stroke()
    } else if (heartMask) {
      const fora = document.createElement('canvas')
      fora.width = CANVAS
      fora.height = CANVAS
      const fc = fora.getContext('2d')!
      fc.fillStyle = 'rgba(15,23,42,.45)'
      fc.fillRect(0, 0, CANVAS, CANVAS)
      fc.globalCompositeOperation = 'destination-out'
      fc.drawImage(heartMask, 0, 0, CANVAS, CANVAS)
      c.drawImage(fora, 0, 0)
      if (heartAnel) c.drawImage(heartAnel, 0, 0)
    }
    c.restore()
  }

  /** Bolinha da borracha: mostra exatamente a área que o clique vai apagar. */
  function desenharCursorBorracha(c: CanvasRenderingContext2D): void {
    if (!borrachaAtiva || !cursor) return
    c.save()
    c.beginPath()
    c.arc(cursor.x, cursor.y, Number(inBrush.value) / 2, 0, Math.PI * 2)
    c.strokeStyle = restaurando ? 'rgba(34,197,94,.95)' : 'rgba(255,255,255,.95)'
    c.lineWidth = 4
    c.stroke()
    c.strokeStyle = 'rgba(15,23,42,.9)'
    c.lineWidth = 2
    c.stroke()
    c.restore()
  }

  function usaFundoCor(): boolean {
    return modo === 'coracao'
  }

  /** Pinta o interior do coração com a cor escolhida — aparece atrás da silhueta. */
  function desenharFundoCor(c: CanvasRenderingContext2D): void {
    if (!usaFundoCor() || !heartMask) return
    c.save()
    c.drawImage(heartMask, 0, 0, CANVAS, CANVAS)
    c.globalCompositeOperation = 'source-in'
    c.fillStyle = fundoCor
    c.fillRect(0, 0, CANVAS, CANVAS)
    c.restore()
  }

  function pintarMascara(c: CanvasRenderingContext2D, mask: HTMLCanvasElement, cor: string): void {
    c.save()
    c.drawImage(mask, 0, 0, CANVAS, CANVAS)
    c.globalCompositeOperation = 'source-in'
    c.fillStyle = cor
    c.fillRect(0, 0, CANVAS, CANVAS)
    c.restore()
  }

  /** Expande a silhueta do canvas (alpha) e pinta — preview da borda do recorte/rosto. */
  function desenharBordaExpandida(c: CanvasRenderingContext2D, src: HTMLCanvasElement, cor: string): void {
    const sil = document.createElement('canvas')
    sil.width = CANVAS
    sil.height = CANVAS
    const sc = sil.getContext('2d')!
    sc.drawImage(src, 0, 0)
    sc.globalCompositeOperation = 'source-in'
    sc.fillStyle = cor
    sc.fillRect(0, 0, CANVAS, CANVAS)
    const e = BORDA_PX
    const desloc: Array<[number, number]> = [
      [-e, 0], [e, 0], [0, -e], [0, e],
      [-e, -e], [e, -e], [-e, e], [e, e],
    ]
    for (const [ox, oy] of desloc) c.drawImage(sil, ox, oy)
    c.drawImage(sil, 0, 0)
  }

  function desenhar(): void {
    // ESQUERDA: foto inteira + guia do formato (é onde se arrasta).
    ctx.clearRect(0, 0, CANVAS, CANVAS)
    desenharFundoCor(ctx)
    desenharFoto(ctx)
    desenharGuia(ctx)
    desenharCursorBorracha(ctx)

    // DIREITA: recorte no formato, com a borda atrás (se houver).
    const clip = document.createElement('canvas')
    clip.width = CANVAS
    clip.height = CANVAS
    const cc = clip.getContext('2d')!
    desenharFundoCor(cc)
    desenharFoto(cc)
    if (modo !== 'face') {
      cc.globalCompositeOperation = 'destination-in'
      if (modo === 'coracao') {
        if (heartMask) cc.drawImage(heartMask, 0, 0, CANVAS, CANVAS)
      } else {
        desenharCapsula(cc, uWidth)
      }
      cc.globalCompositeOperation = 'source-over'
    }

    ctxSaida.clearRect(0, 0, CANVAS, CANVAS)
    if (!semBorda) {
      if (modo === 'coracao' && heartGrownMask) {
        pintarMascara(ctxSaida, heartGrownMask, bordaCor)
      } else {
        desenharBordaExpandida(ctxSaida, clip, bordaCor)
      }
    }
    ctxSaida.drawImage(clip, 0, 0)
  }

  /** Cápsula do recorte: extensão vertical fixa (36–864), largura variável. */
  function caminhoCapsula(c: CanvasRenderingContext2D, largura: number): void {
    const w = Math.max(120, Math.min(1000, largura))
    const x = (CANVAS - w) / 2
    const r = w / 2
    c.beginPath()
    // roundRect é suportado nos navegadores atuais; o fallback cobre os antigos.
    if (typeof c.roundRect === 'function') c.roundRect(x, 36, w, 864 - 36, r)
    else c.rect(x, 36, w, 864 - 36)
    c.closePath()
  }

  function desenharCapsula(c: CanvasRenderingContext2D, largura: number): void {
    c.save()
    c.fillStyle = '#fff'
    caminhoCapsula(c, largura)
    c.fill()
    c.restore()
  }

  /* ---------------- interação no palco ---------------- */
  function paraCanvas(ev: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = canvas.getBoundingClientRect()
    return {
      x: ((ev.clientX - r.left) / r.width) * CANVAS,
      y: ((ev.clientY - r.top) / r.height) * CANVAS,
    }
  }

  /** Converte um ponto do canvas pro sistema da foto (pra apagar no lugar certo). */
  function paraFoto(p: { x: number; y: number }): { x: number; y: number } | null {
    if (!fonte) return null
    const rot = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    const escala = (ajuste.width || rot.w) / rot.w
    const rad = (-ajuste.rotation * Math.PI) / 180
    const ox = p.x - (CANVAS / 2 + ajuste.dx)
    const oy = p.y - (CANVAS / 2 + ajuste.dy)
    const rx = ox * Math.cos(rad) - oy * Math.sin(rad)
    const ry = ox * Math.sin(rad) + oy * Math.cos(rad)
    return { x: rx / escala + fonte.naturalWidth / 2, y: ry / escala + fonte.naturalHeight / 2 }
  }

  function pincelEm(p: { x: number; y: number }): void {
    if (!fonte) return
    if (!editada) {
      editada = document.createElement('canvas')
      editada.width = fonte.naturalWidth
      editada.height = fonte.naturalHeight
      editada.getContext('2d')!.drawImage(fonte, 0, 0)
    }
    const alvo = paraFoto(p)
    if (!alvo) return
    const c = editada.getContext('2d')!
    const rot = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    const escala = (ajuste.width || rot.w) / rot.w
    c.save()
    c.beginPath()
    c.arc(alvo.x, alvo.y, Number(inBrush.value) / 2 / escala, 0, Math.PI * 2)
    if (restaurando) {
      c.clip()
      c.clearRect(0, 0, editada.width, editada.height)
      c.drawImage(origemRestauro ?? fonte, 0, 0, editada.width, editada.height)
    } else {
      c.globalCompositeOperation = 'destination-out'
      c.fillStyle = '#fff'
      c.fill()
    }
    c.restore()
    agendarDesenho()
  }

  /**
   * Redesenho no máximo uma vez por quadro: o dedo dispara pointermove a 60–120 Hz e
   * cada `desenhar()` monta canvases de 900×900 — sem isso o celular engasga.
   */
  let quadroPendente = 0
  function agendarDesenho(): void {
    if (quadroPendente) return
    quadroPendente = requestAnimationFrame(() => {
      quadroPendente = 0
      desenhar()
    })
  }

  /** Pixels de tela → pixels do canvas (o canvas é 900×900 mas aparece menor). */
  function escalaTela(): number {
    const r = canvas.getBoundingClientRect()
    return r.width > 0 ? CANVAS / r.width : 1
  }

  /**
   * Zoom e giro em volta de um ponto do canvas (o meio dos dois dedos), pra foto
   * crescer/girar "debaixo dos dedos" e não em volta do centro do quadro.
   * O giro mantém o tamanho aparente da foto: `width` é a largura da caixa
   * rotacionada (igual ao PIL com expand), então sem compensar a foto encolheria
   * perto de 45°.
   */
  function zoomGiroEm(px: number, py: number, fator: number, graus: number): void {
    if (!fonte) return
    const rotAntes = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    const escalaAntes = (ajuste.width || rotAntes.w) / rotAntes.w
    const escalaNova = Math.max(0.02, Math.min(12, escalaAntes * fator))
    const f = escalaNova / escalaAntes
    // Centro da foto relativo ao ponto de apoio, escalado e girado.
    const rad = (graus * Math.PI) / 180
    const vx = CANVAS / 2 + ajuste.dx - px
    const vy = CANVAS / 2 + ajuste.dy - py
    const gx = (vx * Math.cos(rad) - vy * Math.sin(rad)) * f
    const gy = (vx * Math.sin(rad) + vy * Math.cos(rad)) * f
    ajuste.dx = px + gx - CANVAS / 2
    ajuste.dy = py + gy - CANVAS / 2
    ajuste.rotation += graus
    const rotDepois = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    ajuste.width = Math.max(50, Math.round(escalaNova * rotDepois.w))
  }

  // Mouse, dedo e caneta pelo mesmo caminho (Pointer Events):
  //  - 1 ponteiro: arrasta a foto (ou pinta, com a borracha ligada);
  //  - 2 dedos: pinça = zoom, girar os dedos = gira, mover os dois = arrasta.
  // Na borracha, o 2º dedo encerra o traço e passa a mexer na foto — dá pra aproximar
  // pra apagar um detalhe sem desligar o pincel.
  let pintando = false
  /** O gesto atual já teve 2 dedos: voltar pra 1 não recomeça a pintar sem querer. */
  let gestoTeveDoisDedos = false
  let tipoPonteiro = 'mouse'

  const desligarGestos = instalarGestos(canvas, {
    inicio: (dedos, ev) => {
      tipoPonteiro = ev.pointerType
      if (dedos >= 2) {
        gestoTeveDoisDedos = true
        if (pintando) {
          pintando = false
          confirmarTraco()
        }
        cursor = null
        return
      }
      if (gestoTeveDoisDedos) return // 2 → 1 dedo: segue só arrastando
      if (borrachaAtiva) {
        const p = paraCanvas(ev)
        guardarAntesDoTraco()
        pintando = true
        cursor = p
        pincelEm(p)
        return
      }
      canvas.style.cursor = 'grabbing'
    },
    arrastar: (dx, dy, ev) => {
      if (pintando) {
        const p = paraCanvas(ev)
        cursor = p
        pincelEm(p)
        return
      }
      const k = escalaTela()
      ajuste.dx += dx * k
      ajuste.dy += dy * k
      agendarDesenho()
    },
    pinca: (g) => {
      const r = canvas.getBoundingClientRect()
      const k = escalaTela()
      ajuste.dx += g.dx * k
      ajuste.dy += g.dy * k
      zoomGiroEm((g.cx - r.left) * k, (g.cy - r.top) * k, g.escala, g.rotacao)
      sincronizarControles()
      agendarDesenho()
    },
    fim: () => {
      if (pintando) {
        pintando = false
        confirmarTraco()
      }
      gestoTeveDoisDedos = false
      // No toque a bolinha da borracha some ao soltar (não há "passar por cima").
      if (tipoPonteiro !== 'mouse') cursor = null
      canvas.style.cursor = borrachaAtiva ? 'none' : 'grab'
      sincronizarControles()
      desenhar()
    },
  })

  // A bolinha da borracha acompanha o mouse mesmo sem botão pressionado.
  canvas.addEventListener('pointermove', (ev) => {
    if (ev.pointerType !== 'mouse' || !borrachaAtiva || pintando || ev.buttons) return
    cursor = paraCanvas(ev)
    agendarDesenho()
  })
  canvas.addEventListener('pointerleave', (ev) => {
    if (ev.pointerType !== 'mouse' || !borrachaAtiva || pintando) return
    cursor = null
    desenhar()
  })
  // Segurar o dedo na foto não pode abrir o menu "salvar imagem" do celular.
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault())

  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault()
      if (ev.shiftKey) {
        ajuste.rotation += ev.deltaY < 0 ? 1 : -1
      } else if (fonte) {
        // Passo PROPORCIONAL ao deltaY (limitado), não fixo — antes 1.05x por evento
        // dava passo grande demais e ainda IGUAL pra qualquer mouse/trackpad; alguns
        // disparam deltaY bem maior por "clique" de scroll, fazendo aproximar/afastar
        // demais e precisar compensar voltando. Limitar o deltaY e escalar o passo a
        // partir dele deixa o zoom fino e consistente entre dispositivos.
        const passo = Math.max(-40, Math.min(40, ev.deltaY))
        const fator = 1 - (passo / 40) * 0.03
        ajuste.width = Math.max(50, Math.round((ajuste.width || CANVAS) * fator))
      }
      sincronizarControles()
      desenhar()
    },
    { passive: false },
  )

  /* ---------------- controles ---------------- */
  function sincronizarControles(): void {
    if (fonte) {
      const rot = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
      const pct = Math.round(((ajuste.width || rot.w) / rot.w) * 100)
      inZoom.value = String(Math.max(20, Math.min(400, pct)))
      q('.v-zoom').textContent = `${pct}%`
    }
    q('.v-rot').textContent = `${ajuste.rotation.toFixed(0)}°`
    posicionarBolaRotacao()
    inUWidth.value = String(uWidth)
    q('.v-uwidth').textContent = String(uWidth)
    q('.in-redondo').classList.toggle('ativo', uWidth === LARGURA_REDONDA)
    overlay.querySelectorAll<HTMLElement>('[data-so-recorte]').forEach((el) => {
      el.style.display = modo === 'recorte' ? '' : 'none'
    })
    overlay.querySelectorAll<HTMLElement>('[data-so-fonte]').forEach((el) => {
      el.style.display = modo === 'recorte' || modo === 'coracao' ? '' : 'none'
    })
    overlay.querySelectorAll<HTMLElement>('[data-so-fundo-cor]').forEach((el) => {
      el.style.display = usaFundoCor() ? '' : 'none'
    })
    const inFundo = q<HTMLInputElement>('.in-fundo-cor')
    inFundo.value = fundoCor.length === 4
      ? `#${fundoCor[1]}${fundoCor[1]}${fundoCor[2]}${fundoCor[2]}${fundoCor[3]}${fundoCor[3]}`
      : fundoCor
    overlay.querySelectorAll<HTMLButtonElement>('.in-fundo-swatch').forEach((b) => {
      b.classList.toggle('is-selected', b.dataset.fundo === fundoCor)
    })
    q<HTMLLabelElement>('.in-fundo-custom').classList.toggle('is-selected', !FUNDO_CORES.includes(fundoCor))
    const inBorda = q<HTMLInputElement>('.in-borda-cor')
    inBorda.value = bordaCor.length === 4
      ? `#${bordaCor[1]}${bordaCor[1]}${bordaCor[2]}${bordaCor[2]}${bordaCor[3]}${bordaCor[3]}`
      : bordaCor
    q<HTMLButtonElement>('.in-sem-borda').classList.toggle('ativo', semBorda)
    overlay.querySelectorAll<HTMLButtonElement>('.in-borda-swatch').forEach((b) => {
      b.classList.toggle('is-selected', !semBorda && b.dataset.borda === bordaCor)
    })
    q<HTMLLabelElement>('.in-borda-custom').classList.toggle(
      'is-selected',
      !semBorda && bordaCor !== BORDA_COR_PADRAO,
    )
    overlay.querySelectorAll<HTMLElement>('[data-so-face]').forEach((el) => {
      el.style.display = modo === 'face' ? '' : 'none'
    })
    // Borracha em todos os formatos (no coração desde 12/2026: apagar sobra da foto,
    // o que some mostra a cor de fundo do coração).
    overlay.querySelectorAll<HTMLElement>('[data-so-mascara]').forEach((el) => {
      el.style.display = modo === 'recorte' || modo === 'face' || modo === 'coracao' ? '' : 'none'
    })
    overlay.querySelectorAll<HTMLButtonElement>('[data-modo]').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.modo === modo)
    })
    // Mesma semântica do picker local: "Foto original" só faz sentido clicar se tem
    // pra onde voltar (sem-fundo já existe) E não é já o que está sendo visto agora;
    // "Remover fundo" só faz sentido se ainda não é a fonte ativa (senão é reclicar
    // à toa) — ambos continuam clicáveis, isso é só pra deixar claro qual ação falta.
    const btnOriginal = q<HTMLButtonElement>('.in-fonte-original')
    const btnRemoverFundo = q<HTMLButtonElement>('.in-removebg')
    const btnFaceCut = q<HTMLButtonElement>('.in-facecut')
    btnOriginal.classList.toggle('ativo', fonteRecorte === 'original')
    btnOriginal.disabled = !temSemFundo && fonteRecorte === 'original'
    btnRemoverFundo.classList.toggle('ativo', fonteRecorte === 'sem_fundo')
    btnFaceCut.classList.toggle('ativo', fonteRecorte === 'sem_fundo' && modo === 'face')
  }

  overlay.querySelectorAll<HTMLButtonElement>('[data-modo]').forEach((b) => {
    b.addEventListener('click', () => {
      const novo = b.dataset.modo as ModoFoto
      if (novo === modo) return
      const anterior = modo
      modo = novo
      setStatus('')
      // Cache PicWish é por tipo (semfundo_ vs facecut_) — ao cruzar recorte↔rosto,
      // invalida e dispara a API certa. Coração reusa o semfundo_ se já existir,
      // mas SEMPRE abre na foto original (só remove fundo se o operador clicar).
      const precisaPicWish =
        (novo === 'face' && anterior !== 'face') || (novo === 'recorte' && anterior === 'face')
      if (precisaPicWish) {
        temSemFundo = false
        fonteRecorte = 'original'
        sincronizarControles()
        void carregarFonte().then(() => {
          if (novo === 'face') void recortarRosto()
          else void removerFundo()
        })
        return
      }
      if (novo === 'coracao') {
        if (anterior === 'face') temSemFundo = false
        fonteRecorte = 'original'
      }
      sincronizarControles()
      void carregarFonte()
    })
  })

  overlay.querySelectorAll<HTMLButtonElement>('[data-rot]').forEach((b) => {
    b.addEventListener('click', () => {
      ajuste.rotation += Number(b.dataset.rot)
      sincronizarControles()
      desenhar()
    })
  })

  /**
   * Disco de rotação: a bolinha fica presa na borda do círculo, e arrastá-la em volta
   * gira a foto — o ângulo da bolinha (medido a partir do topo, sentido horário) É o
   * `ajuste.rotation`. Pedido do user, no lugar dos botões -1°/+1° (imprecisos pra
   * ajuste fino) como controle principal; +90°/-90° continuam ao lado pra virar rápido.
   */
  const discoRot = overlay.querySelector<SVGSVGElement>('.picker-editor-rot-disco')!
  const bolaRot = overlay.querySelector<SVGCircleElement>('.picker-editor-rot-bola')!
  const CENTRO_ROT = 60
  const RAIO_ROT = 52

  function posicionarBolaRotacao(): void {
    // -90 pra medir a partir do topo (0°) em vez do padrão trigonométrico (3h).
    const rad = ((ajuste.rotation - 90) * Math.PI) / 180
    bolaRot.setAttribute('cx', String(CENTRO_ROT + RAIO_ROT * Math.cos(rad)))
    bolaRot.setAttribute('cy', String(CENTRO_ROT + RAIO_ROT * Math.sin(rad)))
  }

  function anguloDoPonteiro(clientX: number, clientY: number): number {
    const r = discoRot.getBoundingClientRect()
    const escala = 120 / r.width // viewBox é 120×120, independente do tamanho renderizado
    const x = (clientX - r.left) * escala - CENTRO_ROT
    const y = (clientY - r.top) * escala - CENTRO_ROT
    // atan2 padrão mede a partir do eixo X (3h); +90 realinha pro topo = 0°.
    return (Math.atan2(y, x) * 180) / Math.PI + 90
  }

  let arrastandoRot = false
  discoRot.addEventListener('pointerdown', (ev) => {
    arrastandoRot = true
    discoRot.setPointerCapture(ev.pointerId)
    ajuste.rotation = anguloDoPonteiro(ev.clientX, ev.clientY)
    sincronizarControles()
    desenhar()
  })
  discoRot.addEventListener('pointermove', (ev) => {
    if (!arrastandoRot) return
    ajuste.rotation = anguloDoPonteiro(ev.clientX, ev.clientY)
    sincronizarControles()
    agendarDesenho()
  })
  const soltarDisco = () => {
    arrastandoRot = false
  }
  discoRot.addEventListener('pointerup', soltarDisco)
  discoRot.addEventListener('pointercancel', soltarDisco)

  inZoom.addEventListener('input', () => {
    if (!fonte) return
    const rot = tamanhoRotacionado(fonte.naturalWidth, fonte.naturalHeight, ajuste.rotation)
    ajuste.width = Math.round((Number(inZoom.value) / 100) * rot.w)
    sincronizarControles()
    desenhar()
  })

  inUWidth.addEventListener('input', () => {
    uWidth = Number(inUWidth.value)
    sincronizarControles()
    desenhar()
  })
  q('.in-redondo').addEventListener('click', () => {
    uWidth = LARGURA_REDONDA
    sincronizarControles()
    desenhar()
  })

  function borrachaDisponivel(): boolean {
    // Borracha apaga sobra do PicWish (remove-fundo / face cutout) — não faz
    // sentido em cima da foto original (ainda com fundo), e salvar erraria:
    // aplicarBorracha sempre grava em sem_fundo_path.
    // Exceção: no coração dá para apagar na foto original — o que some mostra a cor
    // de fundo do coração; ao salvar, a foto editada vira a "sem fundo" (ver salvar).
    if (fonteRecorte !== 'original' || modo === 'coracao') return true
    setStatus(
      modo === 'face'
        ? 'A borracha só funciona no face cutout — clique em "✂ Recortar rosto".'
        : 'A borracha só funciona na foto sem fundo — clique em "✂ Remover fundo".',
      true,
    )
    return false
  }

  function sincronizarBorracha(): void {
    q<HTMLButtonElement>('.in-borracha').classList.toggle('ativo', borrachaAtiva && !restaurando)
    q<HTMLButtonElement>('.in-restaurar').classList.toggle('ativo', borrachaAtiva && restaurando)
    canvas.style.cursor = borrachaAtiva ? 'none' : 'grab'
    atualizarSetas()
  }

  function alternarPincel(restaurar: boolean): void {
    if (!borrachaDisponivel()) return
    borrachaAtiva = !(borrachaAtiva && restaurando === restaurar)
    restaurando = restaurar
    if (!borrachaAtiva) cursor = null
    sincronizarBorracha()
    desenhar()
  }

  q<HTMLButtonElement>('.in-borracha').addEventListener('click', () => alternarPincel(false))
  q<HTMLButtonElement>('.in-restaurar').addEventListener('click', () => alternarPincel(true))
  q<HTMLButtonElement>('.in-borracha-desfazer').addEventListener('click', () => {
    desfazerBorracha()
  })
  q<HTMLButtonElement>('.in-borracha-refazer').addEventListener('click', () => {
    refazerBorracha()
  })

  // Mudar o tamanho do pincel precisa redesenhar a bolinha na hora.
  inBrush.addEventListener('input', () => desenhar())

  // "🖼 Foto original": troca a FONTE do recorte pra foto COM fundo, sem chamar
  // nenhuma API — é só cliente decidindo qual imagem carregar/compor.
  q<HTMLButtonElement>('.in-fonte-original').addEventListener('click', () => {
    if (fonteRecorte === 'original') return
    fonteRecorte = 'original'
    setStatus('')
    sincronizarControles()
    void carregarFonte()
  })

  /**
   * Remove o fundo (PicWish) ou reaproveita o que já existe — mesma lógica pro
   * clique manual e pro disparo automático na abertura (ver chamada no fim da
   * função). Se o sem-fundo JÁ EXISTE (ex. usuário foi pra "Foto original" e
   * voltou), só troca a fonte de volta — NÃO chama o PicWish de novo (evita
   * gastar a chamada paga à toa). Só bate no PicWish quando falta gerar.
   */
  async function removerFundo(btn?: HTMLButtonElement): Promise<void> {
    if (fonteRecorte === 'sem_fundo') return
    if (temSemFundo) {
      fonteRecorte = 'sem_fundo'
      setStatus('')
      sincronizarControles()
      void carregarFonte()
      return
    }
    if (btn) btn.disabled = true
    setStatus('Removendo fundo…')
    try {
      await api(`${base}/remove-bg`, { method: 'POST' })
      temSemFundo = true
      fonteRecorte = 'sem_fundo'
      setStatus('Fundo removido.')
      btn?.classList.remove('destaque')
      sincronizarControles()
      await carregarFonte()
    } catch (e) {
      setStatus((e as Error).message, true)
    } finally {
      if (btn) btn.disabled = false
    }
  }

  /** Face cutout PicWish — mesmo padrão do remove-bg, com `?kind=face`. */
  async function recortarRosto(btn?: HTMLButtonElement): Promise<void> {
    if (fonteRecorte === 'sem_fundo' && temSemFundo) return
    if (temSemFundo) {
      fonteRecorte = 'sem_fundo'
      setStatus('')
      sincronizarControles()
      void carregarFonte()
      return
    }
    if (btn) btn.disabled = true
    setStatus('Recortando rosto…')
    try {
      await api(`${base}/remove-bg?kind=face`, { method: 'POST' })
      temSemFundo = true
      fonteRecorte = 'sem_fundo'
      setStatus('Rosto recortado.')
      btn?.classList.remove('destaque')
      sincronizarControles()
      await carregarFonte()
    } catch (e) {
      setStatus((e as Error).message, true)
    } finally {
      if (btn) btn.disabled = false
    }
  }

  q<HTMLButtonElement>('.in-removebg').addEventListener('click', (ev) => {
    void removerFundo(ev.currentTarget as HTMLButtonElement)
  })

  overlay.querySelectorAll<HTMLButtonElement>('.in-fundo-swatch').forEach((b) => {
    b.addEventListener('click', () => {
      const cor = b.dataset.fundo
      if (!cor) return
      fundoCor = cor
      sincronizarControles()
      desenhar()
    })
  })
  q<HTMLInputElement>('.in-fundo-cor').addEventListener('input', (ev) => {
    fundoCor = (ev.currentTarget as HTMLInputElement).value.toLowerCase()
    sincronizarControles()
    desenhar()
  })

  q<HTMLButtonElement>('.in-sem-borda').addEventListener('click', () => {
    semBorda = !semBorda
    sincronizarControles()
    desenhar()
  })
  overlay.querySelectorAll<HTMLButtonElement>('.in-borda-swatch').forEach((b) => {
    b.addEventListener('click', () => {
      const cor = b.dataset.borda
      if (!cor) return
      bordaCor = cor
      semBorda = false
      sincronizarControles()
      desenhar()
    })
  })
  q<HTMLInputElement>('.in-borda-cor').addEventListener('input', (ev) => {
    bordaCor = (ev.currentTarget as HTMLInputElement).value.toLowerCase()
    semBorda = false
    sincronizarControles()
    desenhar()
  })

  q<HTMLButtonElement>('.in-facecut').addEventListener('click', (ev) => {
    void recortarRosto(ev.currentTarget as HTMLButtonElement)
  })

  q<HTMLButtonElement>('.in-reset').addEventListener('click', () => {
    ajuste.dx = 0
    ajuste.dy = 0
    ajuste.rotation = 0
    ajuste.width = 0
    editada = null
    borrachaAtiva = false
    restaurando = false
    cursor = null
    limparHistoricoBorracha()
    sincronizarBorracha()
    void carregarFonte()
    sincronizarControles()
  })

  /** Grava os traços de apagar/restaurar na foto sem fundo do servidor. */
  async function aplicarBorracha(): Promise<void> {
    if (!editada) return
    const blob = await new Promise<Blob | null>((r) => editada!.toBlob(r, 'image/png'))
    if (!blob) return
    const fd = new FormData()
    fd.append('image', blob, 'sem-fundo.png')
    await fetch(`${base}/sem-fundo`, { method: 'PUT', credentials: 'include', body: fd })
    editada = null
  }

  q<HTMLButtonElement>('.in-salvar').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement
    btn.disabled = true
    setStatus('Salvando…')
    try {
      if (modo === 'coracao' && editada && fonteRecorte === 'original') {
        // Borracha na foto original do coração: a versão apagada sobe como a foto
        // "sem fundo" e o coração passa a usá-la (o render só lê a borracha dali).
        await aplicarBorracha()
        fonteRecorte = 'sem_fundo'
        temSemFundo = true
      } else if (editada) {
        await aplicarBorracha()
      }
      await api(`${base}/ajuste`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modo, ajuste, uWidth, fonteRecorte, fundoCor, bordaCor, semBorda }),
      })
      setStatus('Salvo.')
      opts.onSalvo?.()
      fechar('salvo')
    } catch (e) {
      setStatus((e as Error).message, true)
    } finally {
      btn.disabled = false
    }
  })

  /* ---------------- ciclo de vida ---------------- */
  let resolver: ((r: 'salvo' | 'cancelado') => void) | null = null
  const fim = new Promise<'salvo' | 'cancelado'>((res) => {
    resolver = res
  })

  function fechar(resultado: 'salvo' | 'cancelado' = 'cancelado'): void {
    desligarGestos()
    if (quadroPendente) cancelAnimationFrame(quadroPendente)
    overlay.remove()
    document.removeEventListener('keydown', onKey)
    resolver?.(resultado)
    resolver = null
  }
  function onKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      fechar()
      return
    }
    const alvo = ev.target
    if (alvo instanceof HTMLTextAreaElement) return
    if (
      alvo instanceof HTMLInputElement &&
      alvo.type !== 'range' &&
      alvo.type !== 'button'
    ) {
      return
    }
    if (!(ev.ctrlKey || ev.metaKey)) return
    const key = ev.key.toLowerCase()
    if (key === 'z' && !ev.shiftKey) {
      ev.preventDefault()
      desfazerBorracha()
    } else if (key === 'y' || (key === 'z' && ev.shiftKey)) {
      ev.preventDefault()
      refazerBorracha()
    }
  }
  document.addEventListener('keydown', onKey)
  q<HTMLButtonElement>('.picker-editor-close').addEventListener('click', () => fechar())
  overlay.addEventListener('mousedown', (ev) => {
    if (ev.target === overlay) fechar()
  })

  canvas.style.cursor = 'grab'
  sincronizarControles()
  // Recorte/rosto sem PicWish ainda — dispara sozinho ao abrir. `removerFundo()` /
  // `recortarRosto()` já checam cache antes de chamar a API.
  //
  // ⚠️ Peça NUNCA editada devolve fonteRecorte='original' como PADRÃO do servidor
  // (parseFonteRecorte: sem ajuste_json salvo, cai em 'sem_fundo'/'original' conforme
  // já existir sem-fundo) — não é uma escolha do operador, e checar só `fonteRecorte
  // !== 'original'` bloqueava o auto-disparo bem no caso mais comum (peça fresca).
  // `ajuste.width > 0` é o sinal de que ESTE piece já foi salvo antes — só aí a
  // escolha 'original' é de verdade deliberada e deve ser respeitada.
  const jaEditadoAntes = ajuste.width > 0
  if (modo === 'recorte' && !temSemFundo && (!jaEditadoAntes || fonteRecorte !== 'original')) {
    // Mostra a foto ORIGINAL na hora (não trava esperando o PicWish) — o operador já
    // pode arrastar/dar zoom enquanto o fundo é removido em segundo plano. Quando
    // terminar, `removerFundo()` troca a fonte pro sem-fundo sozinho — e como
    // `ajuste.width` já foi setado neste carregarFonte(), a troca preserva o
    // posicionamento em andamento em vez de resetar.
    fonteRecorte = 'original'
    await carregarFonte()
    void removerFundo()
  } else if (modo === 'face' && !temSemFundo) {
    fonteRecorte = 'original'
    await carregarFonte()
    void recortarRosto()
  } else {
    await carregarFonte()
  }
  sincronizarControles()
  return fim
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&"']/g, (c) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c] as string),
  )
}
