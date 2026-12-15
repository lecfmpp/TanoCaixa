# Integração financeira — Cloud Functions (iFood)

Puxa **faturamento, taxas, pedidos, repasses e preços de cardápio** do iFood e
grava no Firestore do Tá no Caixa. O iFood é a única plataforma integrada.

## O que faz

| Função | Gatilho | O que grava |
|---|---|---|
| `syncDiario` | cron `0 6 * * *` (São Paulo) | por loja do iFood conectada: `receita_dia` (bruto/taxa/pedidos), `despesas` (comissão em `taxas_app`), `atividades`, atualiza `integracoes/{provedor}`; e sincroniza o cardápio |
| `listarLojasIFood` | callable | lista as lojas do iFood liberadas para o app |
| `conectarIntegracao` | callable | confere a loja no iFood e salva o `merchantId` em `restaurants/{id}/integracoes/ifood` |
| `sincronizarIFoodAgora` | callable | sincroniza estado da loja e cardápio na hora (botão no painel) |
| `ifoodWebhook` | HTTP | recebe eventos de pedido (assinatura `X-IFood-Signature` validada) |

Módulo portável: `src/ifood/` — `auth` (token), `client` (chamadas HTTP),
`mapper` (API → nosso schema), `sync` (orquestração) e `EscritorFirestore`.

> Documentos antigos em `integracoes/` de outros provedores (ex.: `rappi`) são
> ignorados pelo `syncDiario`.

## Pré-requisitos

1. **Plano Blaze** no Firebase (Cloud Functions exige billing; tem tier grátis).
2. **App registrado**:
   - [Portal do iFood](https://developer.ifood.com.br) (Centralizado) — módulos
     Financial, Order, Catalog, Merchant → `clientId`/`clientSecret` (passa por homologação).
3. Segredos:
   ```bash
   firebase functions:secrets:set IFOOD_CLIENT_ID
   firebase functions:secrets:set IFOOD_CLIENT_SECRET
   ```

## Deploy

```bash
cd functions
npm install
firebase deploy --only functions
```

Registre a URL de `ifoodWebhook` no Portal do iFood para receber eventos.

## Endpoints usados

**iFood** (`merchant-api.ifood.com.br`)
- Auth: `POST /authentication/v1.0/oauth/token` (`grantType=client_credentials`)
- Financial: `GET /financial/v3.0/merchants/{id}/sales` · `.../settlements`
- Order: `GET /order/v1.0/events:polling` · `.../orders/{id}` · `POST .../events/acknowledgment`
- Catalog: `GET /catalog/v2.0/merchants/{id}/catalogs` · `.../sellableItems`

> Os nomes de campo foram modelados a partir da doc pública; confira contra o
> payload real na homologação e ajuste em `src/ifood/mapper.ts`.

## Despesa que se repete todo mês

O interruptor "Isso se repete todo mês" do lançamento de despesa só gravava `recorrente`;
nada lia o campo. Agora `repetirDespesasRecorrentes` (todo dia, 00h10 de São Paulo) gera a
despesa do mês que acabou de virar. Regras em `src/recorrentes.ts`, gravação em
`src/recorrentesDb.ts`, ambas testadas (`npm test`).

- **Série:** lançamentos com o mesmo `serieId`. Lançamento antigo marcado como recorrente (sem
  `serieId`) é agrupado por fornecedor + conta, pra não gerar uma cópia por mês de histórico.
- **Vale o último lançamento da série:** se ele continua recorrente e é de um mês anterior ao
  atual, gera o do mês atual: mesmo valor, mesmo dia (31 em fevereiro cai no 28 e volta ao 31),
  vencimento deslocado pela mesma distância, **a pagar**. Corrigir o valor nele vale pros próximos.
- **Parar de repetir:** desligar o interruptor no último lançamento da série.
- **Só conta da casa** (aluguel, luz, folha…): compra de mercadoria (nota de fornecedor, conta de CMV) nunca se repete.
- **Só o mês atual:** não preenche meses que ficaram pra trás.
- **Idempotente:** id fixo `{serieId}_{AAAA-MM}` e `create`. Cada repetição grava também um
  marcador em `restaurants/{id}/recorrencias/{mesmo id}` no mesmo lote: se a pessoa apagar a do
  mês, ela não volta no dia seguinte.
- Restaurantes de demonstração são ignorados.

Publicar: `firebase deploy --only functions:repetirDespesasRecorrentes`. Para rodar já, sem
esperar a madrugada: Cloud Scheduler → `firebase-schedule-repetirDespesasRecorrentes-us-central1` → Forçar execução.

## Asaas (assinaturas) — em teste, em paralelo ao Stripe

`functions/src/asaas.ts` expõe `criarCheckoutAsaas`, `faturaAsaas`, `cancelarAssinaturaAsaas` e
`asaasWebhook`. Não substitui nada do Stripe: as duas convivem em `assinaturas/{restauranteId}`
(campos `asaasCustomerId`, `asaasSubscriptionId`, `asaasEventoEm`; o `status` é comum).
No painel, o botão do Asaas só aparece em `/painel/assinatura?asaas=1`.

1. Segredos: `firebase functions:secrets:set ASAAS_API_KEY --project tanocaixa` (chave de
   **sandbox** `$aact_hmlg_…` aponta sozinha para o sandbox; chave de produção, para produção) e
   `ASAAS_WEBHOOK_TOKEN` (string aleatória de 32+ caracteres; ler com
   `firebase functions:secrets:access ASAAS_WEBHOOK_TOKEN --project tanocaixa`).
2. `firebase deploy --only functions:criarCheckoutAsaas,functions:faturaAsaas,functions:cancelarAssinaturaAsaas,functions:asaasWebhook`
3. Asaas → Integrações → Webhooks: URL `https://us-central1-tanocaixa.cloudfunctions.net/asaasWebhook`
   (ou `/api/asaas-webhook` pelo Hosting), **Token de autenticação** = `ASAAS_WEBHOOK_TOKEN`,
   eventos de **cobranças** e de **assinaturas**. Sandbox e produção têm webhooks separados.
4. Eventos tratados: `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` → ativa; `PAYMENT_OVERDUE`,
   `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED` →
   pagamento falhou; `SUBSCRIPTION_DELETED`/`INACTIVATED` → cancelada. Os demais são ignorados.
   Eventos repetidos (entrega "pelo menos uma vez") são descartados por `asaasEventos/{hash do id}`.
5. O Asaas não tem portal do cliente: `faturaAsaas` devolve o link da fatura (ver, pagar,
   comprovante) e `cancelarAssinaturaAsaas` cancela.

## Stripe (assinaturas)

`src/stripe.ts` expõe `criarCheckoutAssinatura`, `portalAssinatura` e
`stripeWebhook`. Usa Billing (subscriptions), Tax (automatic_tax) e Customer
Portal. Integração multi-tenant: cada restaurante é um customer Stripe.

### Setup passo a passo

#### 1. Criar Products e Prices (modo test primeiro)

Acesse [dashboard.stripe.com](https://dashboard.stripe.com) → modo test.

**Produto 1: Cozinha só**
- Dashboard → Products → **New** → "Cozinha só"
- Pricing → **Recurring** → Monthly, R$ 79,00 BRL
- Copie o Price ID (`price_xxx`).

**Produto 2: Casa cheia**
- Dashboard → Products → **New** → "Casa cheia"
- Pricing → **Recurring** → Monthly, R$ 149,00 BRL
- Copie o Price ID.

**Produto 3: Mais de uma casa**
- Dashboard → Products → **New** → "Mais de uma casa"
- Pricing → **Recurring** → Monthly, R$ 299,00 BRL
- Copie o Price ID.

#### 2. Guardar as chaves do Stripe

Você precisa de:
- **STRIPE_SECRET_KEY**: Dashboard → Developers → API Keys → Secret key (começa com `sk_test_` em test, `sk_live_` em produção)
- **STRIPE_WEBHOOK_SECRET**: gerado após registrar webhook (próximo passo)
- **STRIPE_PRICE_COZINHA**: `price_xxx` do primeiro produto
- **STRIPE_PRICE_CASA**: `price_xxx` do segundo
- **STRIPE_PRICE_REDE**: `price_xxx` do terceiro

Rodando **localmente** (para testar antes de deploy):
```bash
firebase functions:secrets:set STRIPE_SECRET_KEY
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
firebase functions:secrets:set STRIPE_PRICE_COZINHA
firebase functions:secrets:set STRIPE_PRICE_CASA
firebase functions:secrets:set STRIPE_PRICE_REDE
```

Depois do deploy para produção, você pode editar via:
```bash
firebase functions:secrets:set STRIPE_SECRET_KEY --project tanocaixa
```

#### 3. Registrar o Webhook

Após fazer `firebase deploy --only functions`, copie a URL de `stripeWebhook`:
```
https://us-central1-tanocaixa.cloudfunctions.net/stripeWebhook
```

Dashboard → Developers → Webhooks → **Add endpoint** →
- URL: `https://us-central1-tanocaixa.cloudfunctions.net/stripeWebhook`
- Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`
- Copie o **Signing secret** (começa com `whsec_`) e salve como `STRIPE_WEBHOOK_SECRET`

#### 4. Configurar o Customer Portal

Dashboard → Settings → Billing Portal → **Activate portal**
- Selecione que clientes podem fazer upgrade/downgrade, cancelar, atualizar
  pagamento, ver invoices.
- Use as configurações padrão ou customize com seu branding.

#### 5. Completar onboarding da conta

Dashboard → Settings → Account (abas) → **Business profile** →
- Product description: "SaaS de gestão financeira para restaurantes"
- Support phone: seu número
- Support URL: seu site
- Aceite os termos legais.

Sem isso, `charges_enabled` fica `false` e cobranças reais não funcionam.

#### 6. Deploy

```bash
cd functions
npm install
firebase deploy --only functions
```

### Frontend

A página `/painel/assinatura` mostra os 3 planos. Ao clicar "Contratar", chama
`criarCheckoutAssinatura` que retorna uma URL Stripe Checkout — o cliente é
redirecionado para `checkout.stripe.com` (hosted, feito pelo Stripe).

### Notas

- Em **modo test**, use cartões como `4242 4242 4242 4242` para testar.
- Em **modo live**, ative a chave de live (`sk_live_xxx`) antes de ir para
  produção; Stripe cobra 2.9% + R$ 0,30 por transação + % de tax/pix.
- **Tax**: `automatic_tax: { enabled: true }` no checkout — Stripe calcula
  impostos conforme localização e tipo de serviço. NF-e/NFS-e é externa.
- **Reconciliação**: webhook grava `restaurants/{id}/faturamento/assinatura`
  com status, plano, `customerId`, `subscriptionId` — sincroniza em tempo
  real.
- **Invoicing**: Stripe emite invoice automaticamente em cada ciclo (grava em
  `invoice.paid` webhook).
- **Portal**: `portalAssinatura` abre `billing.stripe.com` — cliente gerencia
  upgrade/downgrade/cancelamento/pagamento. Depende da config do portal estar
  ativa (passo 4).

## Avisos no WhatsApp (Green-API)

Avisa o grupo do Tá no Caixa — mesma instância Green-API do RetroFoot (plano
Developer, até 3 conversas; este grupo é a 2ª). Código em `src/whatsapp.ts`.

| Função | Gatilho | Mensagem |
|---|---|---|
| `avisoAtividade` | cria doc em `restaurants/{id}/atividades` | nota fiscal lançada · contagem de estoque feita · vendas do dia lançadas (fluxo de caixa) · caixa do PDV fechado |
| `resumoDoDia` | cron 21:30 (São Paulo) | por restaurante: nº de vendas no PDV, entrada do fluxo de caixa, notas/despesas do dia; lista quem não lançou nada |
| `lembretes` | cron 09:00 (São Paulo) | contagem de estoque nos dias 1 e 28; dica de uso toda segunda |

Contas `demo-*` / `rede-demo*` e atividades de integração (iFood/Rappi) não geram aviso.

### Configurar (uma vez)

Os segredos do **Firebase** são separados dos do GitHub — as Cloud Functions não leem
os secrets do repositório. Os valores vêm de console.green-api.com → instância → `apiUrl`,
`idInstance`, `apiTokenInstance`:

```bash
firebase functions:secrets:set GREEN_API_URL
firebase functions:secrets:set GREEN_API_ID
firebase functions:secrets:set GREEN_API_TOKEN
```

O `chatId` do grupo (termina em `@g.us`) vai em `functions/.env` (não é segredo):

```
WHATSAPP_GRUPO=1203630xxxxxxxxx@g.us
```

Para descobrir o chatId, com a instância já no grupo:
`curl "$GREEN_API_URL/waInstance$GREEN_API_ID/getContacts/$GREEN_API_TOKEN"` e procure o
item com `"type":"group"` e o nome do grupo.
Depois: `firebase deploy --only functions`. Sem segredos ou sem grupo, a função só
escreve no log e não envia nada.

## E-mail de boas-vindas (Resend)

`boasVindas` (`src/boasVindasTrigger.ts`) é um gatilho Firestore em `users/{uid}`
(criado uma única vez, no fim do primeiro cadastro) que envia o e-mail de
boas-vindas por `https://api.resend.com/emails`, remetente
`Tá no Caixa <ola@tanocaixa.com>`. Idempotência: documento
`emails_enviados/{uid}_boas_vindas` (criado com `create()`) + `Idempotency-Key`
no Resend. Se o Resend falhar, o cadeado é liberado (não há retry automático).

Segredo (nunca no código): `firebase functions:secrets:set RESEND_API_KEY`

Teste sem rede: `cd functions && npm test` (fetch e Firestore simulados).

## Publicar pela nuvem

Publicar não depende do computador de ninguém: abra o GitHub -> aba **Actions** -> escolha o workflow -> **Run workflow**. Nunca roda sozinho por push.

- **Publicar o site** (`deploy-hosting.yml`): build + `firebase deploy --only hosting`.
- **Publicar function boasVindas** (`deploy-functions.yml`): build, testes, grava `RESEND_API_KEY` no Firebase e faz deploy só de `functions:boasVindas`.

Configuração única (GitHub -> Settings -> Secrets and variables -> Actions):

1. **Variables** (valores do Console do Firebase -> app Web): `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`. Sem elas o build falha de propósito (evita a tela branca).
2. **Secret** `FIREBASE_SERVICE_ACCOUNT`: conteúdo inteiro do JSON de uma conta de serviço do projeto `tanocaixa` com os papéis Firebase Admin (ou Firebase Hosting Admin + Cloud Functions Admin + Service Account User + Secret Manager Admin). Se a organização bloquear chaves JSON, use Workload Identity Federation: crie as **Variables** `GCP_WIF_PROVIDER` e `GCP_SERVICE_ACCOUNT` (mesmo padrão do repositório wiseleads) e dispense o secret.
3. **Secret** `RESEND_API_KEY`: a chave da API do Resend (só para o workflow das functions).
