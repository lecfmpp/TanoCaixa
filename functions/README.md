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

## Asaas (assinaturas)

`functions/src/asaas.ts` expõe `statusAssinatura` (o que o painel lê), `criarCheckoutAsaas`,
`faturaAsaas`, `cancelarAssinaturaAsaas`, `asaasWebhook`, `lojasDaRedeNaAssinatura` (gatilho em
`redes/{id}`) e `situacaoDaAssinatura` (só pro site antigo); `src/testeTrigger.ts` expõe
`comecarTeste`. Estado em `assinaturas/{conta}` (coleção só do servidor: `status`, `testeDesde`,
`testeAte`, `lojas`, `asaasCustomerId`, `asaasSubscriptionId`, `asaasEventoEm`).

**Conta que paga**: loja sozinha paga em `assinaturas/{restauranteId}`; a rede inteira paga numa
assinatura só, em `assinaturas/{uid do dono da rede}`.

**Pro + Expansão** (`src/assinatura.ts`, espelhado em `src/data/preco.ts` do app):
- **Teste**: 14 dias, sem cartão, com quantas lojas a rede tiver (dá pra cadastrar todas já no
  onboarding). Começa quando o restaurante nasce (`comecarTeste`) ou no 1º `statusAssinatura`,
  nunca antes de `FIM_DO_TESTE`. Vencido **não trava nada**: o painel só mostra o aviso pra assinar.
- **Pro**: R$ 149/mês com 1 loja. **Expansão** (opcional): + R$ 79/mês por loja a mais. O checkout
  conta as lojas da rede no servidor; depois de assinado, `lojasDaRedeNaAssinatura` acerta o valor
  no Asaas (`updatePendingPayments`) quando a rede ganha ou perde loja.
- **Migração** (14 dias a partir de agora pra quem já existe): `node scripts/migrar-teste-14-dias.cjs`
  (só mostra) e `--aplicar` (grava).

1. Segredos: `firebase functions:secrets:set ASAAS_API_KEY --project tanocaixa` (chave de
   **sandbox** `$aact_hmlg_…` aponta sozinha para o sandbox; chave de produção, para produção) e
   `ASAAS_WEBHOOK_TOKEN` (string aleatória de 32+ caracteres; ler com
   `firebase functions:secrets:access ASAAS_WEBHOOK_TOKEN --project tanocaixa`).
2. `firebase deploy --only functions:criarCheckoutAsaas,functions:faturaAsaas,functions:cancelarAssinaturaAsaas,functions:asaasWebhook,functions:statusAssinatura,functions:lojasDaRedeNaAssinatura,functions:comecarTeste`
3. Asaas → Integrações → Webhooks: URL `https://us-central1-tanocaixa.cloudfunctions.net/asaasWebhook`
   (ou `/api/asaas-webhook` pelo Hosting), **Token de autenticação** = `ASAAS_WEBHOOK_TOKEN`,
   eventos de **cobranças** e de **assinaturas**. Sandbox e produção têm webhooks separados.
4. Eventos tratados: `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` → ativa; `PAYMENT_OVERDUE`,
   `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED` →
   pagamento falhou; `SUBSCRIPTION_DELETED`/`INACTIVATED` → cancelada. Os demais são ignorados.
   Eventos repetidos (entrega "pelo menos uma vez") são descartados por `asaasEventos/{hash do id}`.
5. O Asaas não tem portal do cliente: `faturaAsaas` devolve o link da fatura (ver, pagar,
   comprovante) e `cancelarAssinaturaAsaas` cancela.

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

## E-mails pelo Resend: contatos, fim do teste e cobrança (`src/email/`)

Todo e-mail sai pelo Resend, do domínio `tanocaixa.com`. O Firebase Auth não envia e-mail.

| Função | Quando roda | O que faz |
| --- | --- | --- |
| `contatoResendUsuario` / `Membro` / `Loja` / `Assinatura` | Escrita em `users/{uid}`, `restaurants/{rid}/membros/{uid}`, `restaurants/{rid}` (memberUids), `assinaturas/{rid}` | Atualiza o contato da pessoa no Resend: propriedades e segmentos `TNC · …` |
| `conferirContatosResend` | Todo dia, 6h (Brasília) | Passa por todos os usuários (pega teste vencido e dias sem lançar). A 1ª execução é a carga inicial. |
| `lembretesFimDoTeste` | Todo dia, 9h (Brasília) | D-7, D-2, D-0 e D+1 do fim do teste, só pro dono de loja sem assinatura (isentas e demos ficam de fora) |
| `asaasWebhook` | Eventos do Asaas | Além do status: e-mail de assinatura ativa (1ª fatura paga), fatura em aberto (vencida ou cartão recusado) e cancelamento |

Regras puras e testadas em `contato.ts`, `lembretesTeste.ts` e `cobranca.ts`. O Firestore guarda
`contatos_resend/{uid}` (id do contato e impressão da última sincronização, que serve para não chamar a API à toa)
e `emails_enviados/{chave}` (cadeado de envio único). As duas coleções são só do servidor.

Chaves (params; o padrão é seguro, então publicar não manda nada para cliente):

| Param | Padrão | Valores |
| --- | --- | --- |
| `EMAILS_MODO` | `teste` | `desligado`: não envia. `teste`: tudo vai para `EMAIL_TESTE_PARA`, com o destino real no assunto. `ativo`: envia para quem deve receber. |
| `EMAIL_TESTE_PARA` | `ola@tanocaixa.com` | Caixa que recebe os testes |
| `SINCRONIZAR_CONTATOS` | `false` | `true` liga a sincronização com o Resend (cria os segmentos e as propriedades na 1ª vez) |

Para mudar: crie `functions/.env.tanocaixa` (fica fora do git) com, por exemplo,
`EMAILS_MODO=ativo` e `SINCRONIZAR_CONTATOS=true`, e publique de novo.
Carga inicial dos contatos: depois de ligar `SINCRONIZAR_CONTATOS`, rode o job uma vez:
`gcloud scheduler jobs run firebase-schedule-conferirContatosResend-us-central1 --location us-central1 --project tanocaixa`.

Os links dos e-mails abrem `tanocaixa.com/painel/assinatura?assinar=1&loja={id}`, que chama
`criarCheckoutAssinatura` sozinho (é o mesmo checkout do "Assinar plano"), e `?portal=1&loja={id}`, que abre o portal do Stripe.
Faturas e comprovantes ficam no Asaas (botão "Ver fatura" na tela Assinatura).

### Fases 2 a 4 (catálogo, acesso, convites, uso, recado)

- **Catálogo** (`src/email/catalogo.ts`): os 39 e-mails num lugar só. Cada um vira um template `tnc-<id>` no Resend, editável no painel.
  O envio vai pelo template e, se ele recusar, manda o mesmo texto montado no código.
  Para criar ou atualizar os templates: `RESEND_API_KEY="$(gcloud secrets versions access latest --secret RESEND_API_KEY --project tanocaixa)" node scripts/emails-resend.mjs publicar`.
  Para receber todos de amostra, com o segmento no assunto: `… node scripts/emails-resend.mjs teste voce@exemplo.com`.
- **Acesso** (`enviarEmailDeAcesso`): senha, verificação e troca de e-mail pelo Resend, com o link em `tanocaixa.com/conta/acao`.
  O Firebase Auth não envia mais nada. Limite de 3 pedidos por hora por e-mail. Saem mesmo no modo `teste`, porque a própria pessoa pediu.
- **Convites** (`conviteEmailCriado`, `conviteEmailAceito`, `lembrarConvites` às 11h): só quando o convite tem e-mail. O campo é opcional em Ajustes › Equipe.
- **Uso por papel** (`emailsDeUso`, 10h): sequência do papel principal, limite de 1 a cada 3 dias, pausa na última semana do teste e inatividade (7 e 21 dias).
  Só a partir de `USO_A_PARTIR` (padrão `2026-12-07`).
- **Recado de segunda** (`recadoDeSegunda`, 8h): a semana da loja (dono/gestão) ou da rede (franqueador).
- **Descadastro** (`descadastrarEmail`): link assinado em `tanocaixa.com/emails`. As preferências ficam em `users/{uid}.emails`
  (dicas e recado ligados por padrão; novidades só com aceite) e aparecem em Ajustes › E-mails que recebo.

## Publicar pela nuvem

Publicar não depende do computador de ninguém: abra o GitHub -> aba **Actions** -> escolha o workflow -> **Run workflow**. Nunca roda sozinho por push.

- **Publicar o site** (`deploy-hosting.yml`): build + `firebase deploy --only hosting`.
- **Publicar function boasVindas** (`deploy-functions.yml`): build, testes, grava `RESEND_API_KEY` no Firebase e faz deploy só de `functions:boasVindas`.

Configuração única (GitHub -> Settings -> Secrets and variables -> Actions):

1. **Variables** (valores do Console do Firebase -> app Web): `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`. Sem elas o build falha de propósito (evita a tela branca).
2. **Secret** `FIREBASE_SERVICE_ACCOUNT`: conteúdo inteiro do JSON de uma conta de serviço do projeto `tanocaixa` com os papéis Firebase Admin (ou Firebase Hosting Admin + Cloud Functions Admin + Service Account User + Secret Manager Admin). Se a organização bloquear chaves JSON, use Workload Identity Federation: crie as **Variables** `GCP_WIF_PROVIDER` e `GCP_SERVICE_ACCOUNT` (mesmo padrão do repositório wiseleads) e dispense o secret.
3. **Secret** `RESEND_API_KEY`: a chave da API do Resend (só para o workflow das functions).
