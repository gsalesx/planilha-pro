# Shopee — mensagem do pedido (envio automático)

Abre o chat com quem comprou: manda o **cartão do pedido** e, em seguida, o **texto** com as instruções de envio das fotos. **Uma vez por pedido pago.** Criado em 03/12/2026.

A chave nasce **desligada**. Liga e desliga na tela de Atendimento (`/atendimento.html`), botão "📨 Mensagem do pedido".

## Quem recebe

- Pedido **pago depois que a chave foi ligada** e há no máximo 12 horas (configurável). O histórico nunca recebe.
- Só **produto personalizado**: algum item com SKU de família conhecida (`resolveFamily` em `server/src/sku-rules.ts`).
- Status `READY_TO_SHIP` ou `PROCESSED`. **Cancelado não recebe.**
- Pedido com vários itens recebe uma mensagem só (a trava é o número do pedido).

## Gatilhos

1. **Push** de status `READY_TO_SHIP` (code 3) — na hora. Gancho em `server/src/shopee-push-process.ts`.
2. **Checagem periódica** (a cada 3 min): lista na Shopee os pedidos `READY_TO_SHIP` atualizados na janela e trata os que não têm registro, mais as falhas com nova tentativa marcada. No máximo 5 por rodada.

## Travas

- **Uma vez por pedido**: tabela `shopee_msg_pedido`, uma linha por `order_sn` (chave primária). Quem insere a linha é o único que envia; aguenta push repetido, dois pushes juntos e reinício.
- **Um envio de cada vez** (fila única no processo).
- **Limite diário**: por padrão não há (0 = sem limite, decisão do usuário em 03/12/2026). Se alguém puser um teto na tela, o pedido que passar dele fica como "pulado: limite do dia" e não recebe depois.
- **Pausa automática** depois de falhas de envio seguidas (padrão 3). Só volta com "Retomar o envio" na tela.
- **Nova tentativa** só quando é certo que nada sai em dobro (5 min, 30 min, 2 h). Se a Shopee não respondeu ao envio do texto, ou o servidor reiniciou no meio, **não** repete sozinho: fica como falha para alguém conferir a conversa.

O disparo único de teste (`DOCS/shopee-auto-greet.md`) continua existindo e só age com esta chave **desligada**.

## Rotas (`/api/atendimento/...`, sessão ou API key; o login de avaliação não alcança)

| Método | Caminho | O que faz |
|---|---|---|
| GET | `/mensagem-pedido?estado=enviado\|falhou\|pulado` | Chave, texto, limites, números do dia, última checagem e registro por pedido (100 mais recentes) |
| POST | `/mensagem-pedido/config` | `{ ligado?, texto?, limiteDiario?, falhasParaPausar?, idadeMaxHoras? }` |
| POST | `/mensagem-pedido/retomar` | Sai da pausa automática |
| POST | `/mensagem-pedido/checar` | Roda a checagem agora |
| POST | `/mensagem-pedido/:orderSn/enviar` | Envio pedido por uma pessoa, para linha que falhou ou foi pulada |

O `/api/atendimento/pulso` também traz `mensagemPedido: { ligado, pausado, enviadosHoje, limite }`.

O login `ia` (rotina da IA) alcança só a leitura `GET /mensagem-pedido`, para acompanhar o registro. Ligar, configurar, retomar, checar e enviar à mão continuam só com o login da loja ou a API key. A lista do que o login `ia` alcança no atendimento está em `IA_ATENDIMENTO` (`server/src/review-access.ts`).

## Registro

Cada pedido fica com `estado` (`enviado`, `falhou`, `pulado`, `processando`), `motivo` e `detalhe`:

- pulado: `cancelado`, `status`, `antigo`, `sem_familia`, `limite`
- falhou: `consulta`, `cartao`, `texto`, `interrompido` (o `detalhe` traz o erro da Shopee)

Eventos no `audit_log`: `msg_pedido.enviada`, `.falhou`, `.pulada`, `.pausada`, `.retomada`, `.config`, `.checagem`, `.checagem_falhou`, `.interrompidas`.

## Arquivos

- `server/src/shopee-mensagem-pedido.ts` — tabelas, configuração, envio, checagem.
- `server/src/routes/atendimento.ts` — rotas.
- `src/atendimento-mensagem-pedido.ts` — painel na tela de Atendimento.
