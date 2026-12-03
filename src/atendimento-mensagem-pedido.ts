/**
 * Atendimento — painel da "mensagem do pedido".
 *
 * O servidor abre o chat com quem comprou (cartão do pedido + texto de instruções), uma vez
 * por pedido pago — ver server/src/shopee-mensagem-pedido.ts. Aqui ficam a chave liga/desliga,
 * os limites, o texto e o registro por pedido (enviada, falhou, pulada e por quê).
 */
import { api, esc, post } from './atendimento-base'
import { openConfirmDialog } from './dialog'

/** O que o pulso da tela traz para o botão do cabeçalho. */
export interface ResumoDaMensagemDoPedido {
  ligado: boolean
  pausado: boolean
  enviadosHoje: number
  limite: number
}

export function seloDaMensagemDoPedido(r: ResumoDaMensagemDoPedido | null | undefined): {
  texto: string
  estado: 'desligada' | 'ligada' | 'pausada'
} {
  if (!r || !r.ligado) return { texto: 'desligada', estado: 'desligada' }
  if (r.pausado) return { texto: 'em pausa', estado: 'pausada' }
  // Limite 0 = sem limite por dia: mostra só quantas saíram.
  return { texto: r.limite > 0 ? `${r.enviadosHoje}/${r.limite} hoje` : `${r.enviadosHoje} hoje`, estado: 'ligada' }
}

interface Config {
  ligado: boolean
  ligadoEm: number
  texto: string
  textoEhPadrao: boolean
  limiteDiario: number
  falhasParaPausar: number
  idadeMaxHoras: number
  falhasSeguidas: number
  pausado: boolean
  pausadoEm: number
  pausadoMotivo: string
}

interface Registro {
  orderSn: string
  estado: 'processando' | 'enviado' | 'falhou' | 'pulado'
  motivo: string
  detalhe: string
  origem: string
  comprador: string
  skus: string
  pagoEm: number
  tentativas: number
  proximaTentativaEm: number
  atualizadoEm: number
  enviadoEm: number
  conversaId: string
}

interface Estado {
  agora: number
  config: Config
  textoPadrao: string
  hoje: { enviados: number; falhas: number; pulados: number; limite: number }
  checagem: { ultimaChecagemEm: number; ultimoErro: string; ultimoErroEm: number }
  shopeeConectada: boolean
  registro: Registro[]
}

interface ResumoDaChecagem {
  listados: number
  semRegistro: number
  enviados: number
  pulados: number
  falhas: number
  parado?: string
  emAndamento?: boolean
}

type Filtro = '' | 'enviado' | 'falhou' | 'pulado'

const MOTIVOS: Record<string, string> = {
  cancelado: 'Pedido cancelado',
  status: 'Pedido fora do status de pago',
  antigo: 'Pedido antigo',
  sem_familia: 'Produto sem personalização (SKU fora das famílias conhecidas)',
  limite: 'Limite do dia',
  consulta: 'Não deu para consultar o pedido na Shopee',
  cartao: 'Falha ao enviar o cartão do pedido',
  texto: 'O cartão do pedido foi, o texto não',
  interrompido: 'Envio interrompido',
}

const ORIGENS: Record<string, string> = {
  push: 'na hora do pagamento',
  checagem: 'pela checagem periódica',
  manual: 'por alguém da equipe',
}

const fmtQuando = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
const fmtHora = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' })

function haQuanto(ms: number, agora: number): string {
  const s = Math.max(0, Math.round((agora - ms) / 1000))
  if (s < 60) return 'agora há pouco'
  if (s < 3600) return `há ${Math.floor(s / 60)} min`
  return `há ${Math.floor(s / 3600)} h`
}

const HTML_DO_PAINEL = `
  <div class="atd-modal" role="dialog" aria-modal="true" aria-labelledby="atd-mp-titulo">
    <header class="atd-modal-topo">
      <div>
        <h2 id="atd-mp-titulo">Mensagem do pedido</h2>
        <p>Abre o chat com quem comprou: manda o cartão do pedido e o texto abaixo, uma vez por pedido pago.</p>
      </div>
      <button type="button" class="atd-modal-fechar" id="atd-mp-fechar" aria-label="Fechar">×</button>
    </header>
    <div class="atd-modal-corpo">
      <section class="atd-mp-bloco">
        <div class="atd-mp-chave-linha">
          <button type="button" class="atd-chave" id="atd-mp-chave" role="switch" aria-checked="false" disabled>
            <span class="atd-chave-trilho" aria-hidden="true"><span class="atd-chave-bola"></span></span>
            <span>Envio automático</span>
          </button>
          <span class="atd-mp-situacao" id="atd-mp-situacao">Carregando…</span>
        </div>
        <div class="atd-mp-pausa" id="atd-mp-pausa" hidden>
          <span id="atd-mp-pausa-texto"></span>
          <button type="button" class="atd-btn" id="atd-mp-retomar">Retomar o envio</button>
        </div>
        <div class="atd-mp-numeros">
          <span id="atd-mp-numeros"></span>
          <button type="button" class="atd-btn" id="atd-mp-checar" title="Procura agora, na Shopee, pedido pago recente que ficou sem a mensagem">Conferir pedidos agora</button>
        </div>
      </section>

      <section class="atd-mp-bloco">
        <h3>Quem recebe</h3>
        <ul class="atd-mp-regras">
          <li>Pedido pago depois que a chave foi ligada. Os antigos nunca recebem.</li>
          <li>Só produto personalizado: SKU de uma família conhecida.</li>
          <li>Pedido cancelado não recebe. Pedido com vários itens recebe uma mensagem só.</li>
        </ul>
        <form class="atd-mp-limites" id="atd-mp-limites">
          <label><span>Máximo por dia (0 = sem limite)</span><input type="number" id="atd-mp-limite" min="0" max="2000" inputmode="numeric" required /></label>
          <label><span>Pausar depois de quantas falhas seguidas</span><input type="number" id="atd-mp-falhas" min="1" max="20" inputmode="numeric" required /></label>
          <label><span>Só pedido pago há no máximo (horas)</span><input type="number" id="atd-mp-idade" min="1" max="72" inputmode="numeric" required /></label>
          <button type="submit" class="atd-btn">Salvar limites</button>
        </form>
      </section>

      <section class="atd-mp-bloco">
        <h3><label for="atd-mp-texto">Texto enviado depois do cartão do pedido</label></h3>
        <textarea id="atd-mp-texto" rows="12" maxlength="2000"></textarea>
        <div class="atd-mp-texto-acoes">
          <span class="atd-mp-texto-nota" id="atd-mp-texto-nota"></span>
          <button type="button" class="atd-btn" id="atd-mp-texto-padrao">Usar o texto padrão</button>
          <button type="button" class="atd-btn atd-btn-forte" id="atd-mp-texto-salvar">Salvar texto</button>
        </div>
      </section>

      <section class="atd-mp-bloco">
        <h3>Registro por pedido</h3>
        <div class="atd-mp-filtros" id="atd-mp-filtros" role="group" aria-label="Filtrar o registro"></div>
        <ul class="atd-mp-registro" id="atd-mp-registro"></ul>
      </section>
    </div>
  </div>
`

function htmlRegistro(r: Registro): string {
  const [tom, rotulo] =
    r.estado === 'enviado'
      ? ['bom', 'Enviada']
      : r.estado === 'falhou'
        ? ['ruim', 'Falhou']
        : r.estado === 'pulado'
          ? ['neutro', 'Pulada']
          : ['alerta', 'Enviando…']
  const quando = r.estado === 'enviado' ? r.enviadoEm : r.atualizadoEm
  const como = r.estado === 'enviado' && ORIGENS[r.origem] ? ` · ${ORIGENS[r.origem]}` : ''
  const motivo = r.estado === 'enviado' ? '' : [MOTIVOS[r.motivo] ?? r.motivo, r.detalhe].filter(Boolean).join(': ')
  const nova =
    r.estado === 'falhou' && r.proximaTentativaEm > 0
      ? `Nova tentativa automática às ${fmtHora.format(r.proximaTentativaEm)}.`
      : ''
  // Cancelado ou fora do status de pago seria recusado de novo: não oferece o envio.
  const podeEnviar = r.estado === 'falhou' || (r.estado === 'pulado' && r.motivo !== 'cancelado' && r.motivo !== 'status')
  return `
    <li class="atd-mp-linha">
      <div class="atd-mp-linha-topo">
        <button type="button" class="atd-copiar" data-copiar="${esc(r.orderSn)}" title="Copiar o número do pedido">${esc(r.orderSn)}</button>
        <span class="atd-tag atd-tag-${tom}">${rotulo}</span>
        <span class="atd-mp-quando">${quando ? esc(fmtQuando.format(quando)) : ''}${esc(como)}</span>
      </div>
      <div class="atd-mp-linha-sub">${esc([r.comprador, r.skus].filter(Boolean).join(' · ') || 'Sem dados do pedido')}</div>
      ${motivo ? `<div class="atd-mp-linha-motivo">${esc(motivo)}</div>` : ''}
      ${nova ? `<div class="atd-mp-linha-motivo">${esc(nova)}</div>` : ''}
      ${
        podeEnviar || r.conversaId
          ? `<div class="atd-mp-linha-acoes">
              ${r.conversaId ? `<a class="atd-btn" href="#c=${esc(r.conversaId)}" data-conversa>Abrir a conversa</a>` : ''}
              ${podeEnviar ? `<button type="button" class="atd-btn" data-enviar="${esc(r.orderSn)}" data-comprador="${esc(r.comprador)}">${r.estado === 'falhou' ? 'Tentar de novo' : 'Enviar mesmo assim'}</button>` : ''}
            </div>`
          : ''
      }
    </li>`
}

let painelAberto = false

export function abrirMensagemDoPedido(opcoes: {
  /** Onde o painel é montado (a raiz da tela, para herdar as cores e regras dela). */
  raiz: HTMLElement
  avisar: (texto: string, tipo?: 'ok' | 'erro') => void
  tratarErro: (error: unknown) => void
  aoMudar: (resumo: ResumoDaMensagemDoPedido) => void
}): void {
  if (painelAberto) return
  painelAberto = true
  const quemAbriu = document.activeElement instanceof HTMLElement ? document.activeElement : null

  const fundo = document.createElement('div')
  fundo.className = 'atd-modal-fundo'
  fundo.innerHTML = HTML_DO_PAINEL
  opcoes.raiz.appendChild(fundo)

  const pegar = <T extends HTMLElement>(id: string) => fundo.querySelector<T>(`#${id}`)!
  const chave = pegar<HTMLButtonElement>('atd-mp-chave')
  const situacao = pegar<HTMLElement>('atd-mp-situacao')
  const pausa = pegar<HTMLElement>('atd-mp-pausa')
  const pausaTexto = pegar<HTMLElement>('atd-mp-pausa-texto')
  const numeros = pegar<HTMLElement>('atd-mp-numeros')
  const btnChecar = pegar<HTMLButtonElement>('atd-mp-checar')
  const formLimites = pegar<HTMLFormElement>('atd-mp-limites')
  const campoLimite = pegar<HTMLInputElement>('atd-mp-limite')
  const campoFalhas = pegar<HTMLInputElement>('atd-mp-falhas')
  const campoIdade = pegar<HTMLInputElement>('atd-mp-idade')
  const campoTexto = pegar<HTMLTextAreaElement>('atd-mp-texto')
  const notaTexto = pegar<HTMLElement>('atd-mp-texto-nota')
  const filtros = pegar<HTMLElement>('atd-mp-filtros')
  const lista = pegar<HTMLElement>('atd-mp-registro')

  let estado: Estado | null = null
  let filtro: Filtro = ''
  let ficha = 0
  let textoSalvo = ''

  const fechar = () => {
    if (!painelAberto) return
    painelAberto = false
    window.clearInterval(relogio)
    document.removeEventListener('keydown', aoTeclar)
    fundo.remove()
    quemAbriu?.focus()
  }

  const aoTeclar = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    // Uma confirmação ou uma foto ampliada por cima: o Esc é delas.
    if (document.querySelector('.modal-overlay, .lightbox-overlay')) return
    fechar()
  }

  const notaDoTexto = () => {
    if (!estado) return
    notaTexto.textContent =
      campoTexto.value.trim() !== textoSalvo.trim()
        ? 'Alterações ainda não salvas.'
        : estado.config.textoEhPadrao
          ? 'Em uso: texto padrão.'
          : 'Em uso: texto personalizado.'
  }

  const preencherCampos = (e: Estado) => {
    campoLimite.value = String(e.config.limiteDiario)
    campoFalhas.value = String(e.config.falhasParaPausar)
    campoIdade.value = String(e.config.idadeMaxHoras)
    textoSalvo = e.config.texto
    campoTexto.value = e.config.texto
  }

  const pintarFiltros = () => {
    const op = (valor: Filtro, rotulo: string) =>
      `<button type="button" class="atd-chip${filtro === valor ? ' is-ativo' : ''}" aria-pressed="${filtro === valor}" data-filtro="${valor}">${rotulo}</button>`
    filtros.innerHTML = op('', 'Todos') + op('enviado', 'Enviadas') + op('falhou', 'Falhas') + op('pulado', 'Puladas')
  }

  const pintar = (e: Estado) => {
    estado = e
    const c = e.config
    chave.disabled = false
    chave.setAttribute('aria-checked', String(c.ligado))
    if (!e.shopeeConectada) {
      situacao.textContent = 'A Shopee não está conectada: nada é enviado.'
    } else if (!c.ligado) {
      situacao.textContent = 'Desligado. Nenhuma mensagem sai sozinha.'
    } else if (c.pausado) {
      situacao.textContent = 'Ligado, mas em pausa.'
    } else {
      situacao.textContent = `Ligado desde ${fmtQuando.format(c.ligadoEm)}. Vale para pedido pago a partir desse momento.`
    }
    pausa.hidden = !(c.ligado && c.pausado)
    pausaTexto.textContent = `Pausado em ${c.pausadoEm ? fmtQuando.format(c.pausadoEm) : '—'}: ${c.pausadoMotivo || 'falhas seguidas'}`

    const h = e.hoje
    const partes = [h.limite > 0 ? `Hoje: ${h.enviados} de ${h.limite} enviadas` : `Hoje: ${h.enviados} enviadas`]
    if (h.falhas > 0) partes.push(`${h.falhas} ${h.falhas === 1 ? 'falha' : 'falhas'}`)
    if (h.pulados > 0) partes.push(`${h.pulados} ${h.pulados === 1 ? 'pulada' : 'puladas'}`)
    if (c.ligado && !c.pausado) {
      if (e.checagem.ultimoErro) partes.push(`a última checagem falhou (${e.checagem.ultimoErro})`)
      else if (e.checagem.ultimaChecagemEm) partes.push(`pedidos conferidos ${haQuanto(e.checagem.ultimaChecagemEm, e.agora)}`)
    }
    numeros.textContent = `${partes.join(' · ')}.`
    btnChecar.disabled = !c.ligado || c.pausado

    lista.innerHTML =
      e.registro.length > 0
        ? e.registro.map(htmlRegistro).join('')
        : `<li class="atd-mp-vazio">${filtro ? 'Nenhum pedido neste filtro.' : 'Nenhum pedido registrado ainda. O registro começa quando a chave é ligada.'}</li>`
    pintarFiltros()
    notaDoTexto()
    opcoes.aoMudar({ ligado: c.ligado, pausado: c.pausado, enviadosHoje: h.enviados, limite: h.limite })
  }

  const caminho = (resto = '') => `/mensagem-pedido${resto}?estado=${filtro}`

  /** Busca o estado no servidor. `campos` também repõe os campos editáveis (1ª carga e depois de salvar). */
  const carregar = async (campos = false) => {
    const minha = ++ficha
    try {
      const e = await api<Estado>(caminho())
      if (minha !== ficha || !painelAberto) return
      pintar(e)
      if (campos) {
        preencherCampos(e)
        notaDoTexto()
      }
    } catch (error) {
      if (painelAberto) opcoes.tratarErro(error)
    }
  }

  /** Envia uma mudança e pinta a resposta (as rotas devolvem o estado inteiro). */
  const mandar = async (resto: string, corpo: unknown, campos = false): Promise<(Estado & { resumo?: ResumoDaChecagem; resultado?: string }) | null> => {
    const minha = ++ficha
    try {
      const e = await post<Estado & { resumo?: ResumoDaChecagem; resultado?: string }>(caminho(resto), corpo)
      if (minha === ficha && painelAberto) {
        pintar(e)
        if (campos) {
          preencherCampos(e)
          notaDoTexto()
        }
      }
      return e
    } catch (error) {
      opcoes.tratarErro(error)
      return null
    }
  }

  chave.addEventListener('click', () => {
    if (!estado) return
    if (estado.config.ligado) {
      void mandar('/config', { ligado: false }).then((e) => {
        if (e) opcoes.avisar('Envio automático desligado')
      })
      return
    }
    openConfirmDialog({
      title: 'Ligar o envio automático?',
      body: `A partir de agora, cada pedido pago de produto personalizado recebe no chat o cartão do pedido e o texto, sem ninguém clicar. ${estado.config.limiteDiario > 0 ? `Limite de hoje: ${estado.config.limiteDiario} mensagens.` : 'Sem limite por dia.'} Pedidos pagos antes deste momento não recebem.`,
      confirmLabel: 'Ligar',
      onConfirm: async () => {
        const e = await mandar('/config', { ligado: true })
        if (e) opcoes.avisar('Envio automático ligado')
      },
    })
  })

  pegar<HTMLButtonElement>('atd-mp-retomar').addEventListener('click', () => {
    void mandar('/retomar', {}).then((e) => {
      if (e) opcoes.avisar('Envio retomado')
    })
  })

  btnChecar.addEventListener('click', () => {
    btnChecar.disabled = true
    void mandar('/checar', {}).then((e) => {
      const r = e?.resumo
      if (!r) return
      if (r.emAndamento) opcoes.avisar('Já tem uma checagem em andamento')
      else if (r.parado) opcoes.avisar(`Nada conferido: ${r.parado}`)
      else if (r.enviados + r.pulados + r.falhas === 0) opcoes.avisar('Nenhum pedido pago sem a mensagem')
      else opcoes.avisar(`Conferido: ${r.enviados} enviadas, ${r.pulados} puladas, ${r.falhas} falhas`, r.falhas > 0 ? 'erro' : 'ok')
    })
  })

  formLimites.addEventListener('submit', (ev) => {
    ev.preventDefault()
    void mandar(
      '/config',
      { limiteDiario: Number(campoLimite.value), falhasParaPausar: Number(campoFalhas.value), idadeMaxHoras: Number(campoIdade.value) },
    ).then((e) => {
      if (!e) return
      campoLimite.value = String(e.config.limiteDiario)
      campoFalhas.value = String(e.config.falhasParaPausar)
      campoIdade.value = String(e.config.idadeMaxHoras)
      opcoes.avisar('Limites salvos')
    })
  })

  campoTexto.addEventListener('input', notaDoTexto)
  pegar<HTMLButtonElement>('atd-mp-texto-padrao').addEventListener('click', () => {
    if (!estado) return
    campoTexto.value = estado.textoPadrao
    notaDoTexto()
    campoTexto.focus()
  })
  pegar<HTMLButtonElement>('atd-mp-texto-salvar').addEventListener('click', () => {
    const texto = campoTexto.value.trim()
    if (!texto) {
      opcoes.avisar('Escreva o texto (ou use o texto padrão)', 'erro')
      return
    }
    void mandar('/config', { texto }).then((e) => {
      if (!e) return
      textoSalvo = e.config.texto
      campoTexto.value = e.config.texto
      notaDoTexto()
      opcoes.avisar('Texto salvo')
    })
  })

  filtros.addEventListener('click', (ev) => {
    const alvo = (ev.target as HTMLElement).closest<HTMLElement>('[data-filtro]')
    if (!alvo) return
    filtro = (alvo.dataset.filtro ?? '') as Filtro
    pintarFiltros()
    void carregar()
  })

  lista.addEventListener('click', (ev) => {
    const alvo = ev.target as HTMLElement
    const copiavel = alvo.closest<HTMLElement>('[data-copiar]')
    if (copiavel?.dataset.copiar) {
      const texto = copiavel.dataset.copiar
      navigator.clipboard.writeText(texto).then(
        () => opcoes.avisar(`Copiado: ${texto}`),
        () => opcoes.avisar('Não deu para copiar neste navegador', 'erro'),
      )
      return
    }
    if (alvo.closest('[data-conversa]')) {
      // O link troca o #c=… e a tela abre a conversa; o painel sai da frente.
      fechar()
      return
    }
    const enviar = alvo.closest<HTMLButtonElement>('[data-enviar]')
    if (!enviar?.dataset.enviar) return
    const orderSn = enviar.dataset.enviar
    const comprador = enviar.dataset.comprador || 'o comprador'
    openConfirmDialog({
      title: 'Enviar a mensagem do pedido?',
      body: `O cartão do pedido ${esc(orderSn)} e o texto vão agora para o chat de ${esc(comprador)}.`,
      confirmLabel: 'Enviar',
      onConfirm: async () => {
        const e = await mandar(`/${encodeURIComponent(orderSn)}/enviar`, {})
        if (!e) return
        if (e.resultado === 'enviado') opcoes.avisar('Mensagem enviada')
        else if (e.resultado === 'pulado') opcoes.avisar('Não enviada: veja o motivo no registro', 'erro')
        else if (e.resultado === 'falhou') opcoes.avisar('A Shopee não aceitou: veja o erro no registro', 'erro')
        else opcoes.avisar('Nada foi enviado', 'erro')
      },
    })
  })

  pegar<HTMLButtonElement>('atd-mp-fechar').addEventListener('click', fechar)
  fundo.addEventListener('mousedown', (ev) => {
    if (ev.target === fundo) fechar()
  })
  document.addEventListener('keydown', aoTeclar)

  // Com o painel aberto, os números e o registro se atualizam sozinhos (os campos, não).
  const relogio = window.setInterval(() => {
    if (document.visibilityState === 'visible') void carregar()
  }, 15000)

  pintarFiltros()
  pegar<HTMLButtonElement>('atd-mp-fechar').focus()
  void carregar(true)
}
