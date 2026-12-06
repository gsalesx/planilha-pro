/**
 * Leitor do pedido pelo Claude (API da Anthropic): olha as fotos que o cliente mandou,
 * lê a conversa e diz qual foto vai em qual peça, o formato de cada uma, emojis e cor.
 * Só decide — quem grava o rascunho continua sendo a montagem (montagem-ia.ts).
 *
 * Liga com ANTHROPIC_API_KEY no env (IA_LEITOR=liquid volta para a Liquid).
 * Modelo: IA_CLAUDE_MODELO (padrão claude-opus-5-5).
 */
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import sharp from 'sharp'
import { z } from 'zod'

const MODELO = process.env.IA_CLAUDE_MODELO || 'claude-opus-5-5'

export function claudeLigado(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.IA_LEITOR !== 'liquid'
}

let cliente: Anthropic | null = null
function api(): Anthropic {
  cliente ??= new Anthropic({ maxRetries: 4, timeout: 180_000 })
  return cliente
}

const Resposta = z.object({
  aguardar: z.boolean(),
  motivo_aguardar: z.string(),
  pecas: z.array(
    z.object({
      peca: z.number().int(),
      fotos: z.array(z.object({ imagem: z.number().int(), formato: z.enum(['coracao', 'recorte', 'rosto']) })),
    }),
  ),
  emojis: z.array(z.string()),
  cor: z.string(),
  observacao: z.string(),
})
export type RespostaClaude = z.infer<typeof Resposta>

const REGRAS = `Você é da equipe que monta artes de pijama personalizado (estampa com fotos do cliente).
Para cada pedido você recebe as fotos que o cliente mandou no chat da Shopee (numeradas), as peças do
pedido e a conversa. Decida o que vai em cada peça. Você NÃO fala com o cliente: só deixa o rascunho
pronto para a equipe revisar.

FORMATOS de cada foto:
- "coracao": a foto inteira vai dentro de um coração.
- "recorte": a pessoa (ou o grupo) recortada sem fundo, numa cápsula.
- "rosto": só o rosto recortado (raro; só quando o cliente pede ou a peça é de rosto).

COMO ESCOLHER
- Cada peça leva no máximo 2 fotos. Use as fotos que o cliente mandou para o pedido; ignore prints de
  tela, foto do produto, comprovante, referência de arte da loja e fotos sem gente.
- Se o cliente disser onde vai cada foto, qual formato, emoji ou cor, vale o que ele disse. O pedido do
  cliente sempre vence as regras abaixo.
- RESPOSTA A UMA FOTO: na conversa, "Cliente (respondendo à IMAGEM 2): só essa no coração" quer dizer
  que o cliente segurou a IMAGEM 2 e respondeu a ela. "Essa" é a imagem citada, não a última que chegou.
- REGRA DO CASAL: em pedido com peça feminina e peça masculina, quando o cliente manda uma foto da mulher
  e outra do homem sem dizer onde vai cada uma, a foto da MULHER vai na peça MASCULINA e a do HOMEM na
  FEMININA (cada um veste o rosto do outro).
- FOTO SOZINHA × FOTO DO CASAL: na mesma peça, a foto de UMA pessoa sozinha vai em "recorte" e a foto do
  casal ou grupo (2+ pessoas) vai em "coracao", que encaixa melhor. Nunca o contrário, salvo pedido do
  cliente.
- Uma foto só para um pedido de casal: a mesma foto vai nas duas peças.
- Peça infantil leva a foto da criança quando dá para saber quem é.

EMOJIS (use exatamente os nomes do catálogo):
- "❤️🔥" sem o caractere de junção são DOIS emojis: CORAÇÃO e FOGO. O coração pegando fogo (um emoji só,
  ❤️‍🔥) é "CORAÇÃO ROSA COM FOGO" ou o nome equivalente do catálogo.
- Se o cliente não escolheu, devolva ["CORAÇÃO"].

COR do fundo/short: se o cliente escolheu, devolva em #RRGGBB (preto #000000, branco #ffffff, marinho
#000080, rosa #ffc0cb, vermelho #ff0000...). Se não escolheu, devolva "" (fica a cor padrão da peça).

AGUARDAR: devolva aguardar=true (e diga o motivo curto) quando ainda não dá para montar: o cliente disse
que vai mandar mais fotos, faltam fotos para alguma peça, a loja fez uma pergunta que o cliente não
respondeu e que muda a arte, ou o pedido é algo fora do padrão que a equipe precisa ver. Na dúvida
séria, aguarde: rascunho errado dá mais trabalho que rascunho nenhum.

"observacao": algum pedido especial do cliente que a equipe precisa saber (ex.: "quer o nome Ana em
cima"), ou "".`

export interface EntradaClaude {
  produto: string
  modelo: string
  pecas: Array<{ molde: string }>
  conversa: string
  imagens: Array<{ n: number; bytes: Buffer; rostos: number }>
  nomesEmoji: string[]
}

async function miniatura(bytes: Buffer): Promise<string> {
  const b = await sharp(bytes).rotate().resize(768, 768, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer()
  return b.toString('base64')
}

export async function lerPedidoComClaude(e: EntradaClaude): Promise<{ resposta: RespostaClaude | null; bruto: string; uso: unknown }> {
  const conteudo: Anthropic.Beta.BetaContentBlockParam[] = []
  for (const img of e.imagens) {
    conteudo.push({ type: 'text', text: `Imagem ${img.n} (${img.rostos} rosto(s) detectado(s)):` })
    conteudo.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await miniatura(img.bytes) } })
  }
  conteudo.push({
    type: 'text',
    text:
      `Produto: ${e.produto}\nVariação: ${e.modelo}\n` +
      `Peças do pedido:\n${e.pecas.map((p, i) => `- Peça ${i + 1}: ${p.molde}`).join('\n')}\n\n` +
      `Conversa (mais antiga primeiro; [IMAGEM n] marca onde cada foto chegou):\n${e.conversa}`,
  })

  const msg = await api().beta.messages.parse({
    model: MODELO,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: [
      { type: 'text', text: `${REGRAS}\n\nCatálogo de emojis: ${e.nomesEmoji.join(', ')}.`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: conteudo }],
    output_config: { format: zodOutputFormat(Resposta) },
  })
  const bruto = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  if (msg.stop_reason === 'refusal') return { resposta: null, bruto: `recusa: ${bruto}`, uso: msg.usage }
  return { resposta: msg.parsed_output ?? null, bruto, uso: msg.usage }
}
