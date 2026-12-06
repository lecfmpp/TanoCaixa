/* ------------------------------------------------------------------ *
 * Stripe — assinaturas (Billing) + portal do cliente. Invoicing acontece
 * automaticamente a cada ciclo da assinatura (Stripe Billing gera 1
 * invoice por período). NÃO usamos Stripe Tax: a conta é do Brasil e o
 * Stripe Tax ainda não cobre o país (a API retorna erro se tentarmos
 * habilitar automatic_tax) — os preços dos planos já devem sair com
 * imposto embutido, e NF-e/NFS-e é emitida fora do Stripe (emissor local).
 *
 * Plano único do Tá no Caixa: R$ 149 por loja/mês (sem PDV e CMV, que ainda
 * estão em breve). O preço "de" R$ 249 é só âncora de comunicação na landing
 * — o Stripe cobra 149. O valor entra como `price_data` no checkout (moeda,
 * valor e recorrência vivem em PRECO_LOJA_CENTAVOS abaixo), então não há
 * Price ID pra criar/guardar. A quantidade da assinatura é o nº de lojas.
 *
 * PRÉ-REQUISITOS: plano Blaze + segredos (ver functions/README.md):
 *   firebase functions:secrets:set STRIPE_SECRET_KEY
 *   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
 *
 * Registre o endpoint do webhook (URL do `stripeWebhook` publicado) no
 * Dashboard do Stripe, ouvindo: checkout.session.completed,
 * customer.subscription.created/updated/deleted, invoice.paid,
 * invoice.payment_failed. Configure também o Customer Portal em
 * https://dashboard.stripe.com/settings/billing/portal (o que o cliente
 * pode trocar/cancelar) — sem isso, portalAssinatura falha.
 * ------------------------------------------------------------------ */
import Stripe from 'stripe'
import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https'
import { defineSecret } from 'firebase-functions/params'
import { getFirestore } from 'firebase-admin/firestore'
import { exigirDonoOuGestao } from './acesso'
import { eventoEhMaisNovo, fimDoTesteDaConta, situacaoDoPainel, statusDoStripe, urlSegura } from './assinatura'
import { normalizarPapel } from './papel'
import { cabeMaisUm, emailDoPedido, emailValido, normalizarWhatsapp, textoDoPedido, type Canal } from './pedidoPagamento'
import { REMETENTE, RESPONDER_PARA } from './boasVindas'

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY')
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET')
const RESEND_API_KEY = defineSecret('RESEND_API_KEY')

/** R$ 149,00 por loja/mês. Mudou o preço? Mude aqui e na landing (Preco). */
const PRECO_LOJA_CENTAVOS = 14900
const MAX_LOJAS = 50

/** STRIPE_SECRET_KEY é uma Organization API key (várias contas na mesma
 * organização Stripe) — toda chamada v1 precisa dizer qual conta é o alvo,
 * via header Stripe-Context (o SDK só injeta esse header sozinho pra API v2). */
const STRIPE_ACCOUNT_ID = 'acct_1TyFRi0l2nAKb92b'
// `additionalHeaders` existe em runtime (ver stripe/cjs/utils.js) mas não está
// nos tipos das chamadas v1 — daí o cast via unknown.
const comContexto = {
  additionalHeaders: { 'Stripe-Context': STRIPE_ACCOUNT_ID },
} as unknown as Stripe.RequestOptions

const db = getFirestore()
const cliente = () => new Stripe(STRIPE_SECRET_KEY.value())

/**
 * Situação da assinatura de UMA loja, pra barra do painel: em teste (até
 * quando e quantos dias faltam), ativa ou com pagamento falhando. Cada loja
 * tem a própria assinatura. Qualquer membro pode perguntar; `ehDono` diz se
 * quem pergunta é quem paga (só o dono vê o botão de assinar).
 */
export const situacaoDaAssinatura = onCall(async (req) => {
  const uid = req.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Faça login primeiro')
  const rid = (req.data as Record<string, string> | undefined)?.restauranteId
  if (!rid) throw new HttpsError('invalid-argument', 'restauranteId obrigatório')
  const [rest, membro, assin] = await Promise.all([
    db.doc(`restaurants/${rid}`).get(),
    db.doc(`restaurants/${rid}/membros/${uid}`).get(),
    db.doc(`assinaturas/${rid}`).get(),
  ])
  const membros = rest.data()?.memberUids as string[] | undefined
  if (!membros?.includes(uid)) throw new HttpsError('permission-denied', 'Você não faz parte desta loja')
  const dados = assin.data() ?? {}
  const testeAte = fimDoTesteDaConta(dados.testeAte as string | undefined)
  const { situacao, diasRestantes } = situacaoDoPainel(dados.status as string | undefined, testeAte, new Date())
  const papel = normalizarPapel(membro.data()?.papel as string | undefined)
  // podePagar: dono ou gestão abrem o checkout direto (mesma regra de criarCheckoutAssinatura).
  return { situacao, diasRestantes, testeAte, ehDono: papel === 'dono', podePagar: papel === 'dono' || papel === 'gestao' }
})

/** URL pública da função que confirma o checkout e devolve a pessoa pro site. */
const URL_CONFIRMAR = 'https://us-central1-tanocaixa.cloudfunctions.net/confirmarPagamento'

/** success_url passa por confirmarPagamento: libera a loja na hora, mesmo que o webhook atrase ou falhe. */
function sucessoComConfirmacao(volta: string): string {
  return `${URL_CONFIRMAR}?session_id={CHECKOUT_SESSION_ID}&volta=${encodeURIComponent(volta)}`
}

/**
 * Confere a sessão de checkout direto no Stripe e, se o pagamento passou,
 * grava a assinatura como ativa. Não confia em nada do navegador além do id
 * da sessão (que é impossível de adivinhar): loja, status e cliente vêm do Stripe.
 */
async function confirmarSessao(sessionId: string): Promise<boolean> {
  const sessao = await cliente().checkout.sessions.retrieve(sessionId, { expand: ['subscription'] }, comContexto)
  const rid = sessao.metadata?.restauranteId
  if (!rid || sessao.status !== 'complete' || sessao.payment_status !== 'paid') return false
  const sub = typeof sessao.subscription === 'object' ? sessao.subscription : null
  const status = sub ? statusDoStripe(sub.status) : 'ativa'
  await db.doc(`assinaturas/${rid}`).set(
    {
      status,
      plano: sessao.metadata?.plano ?? null,
      lojas: Number(sessao.metadata?.lojas) || null,
      customerId: typeof sessao.customer === 'string' ? sessao.customer : sessao.customer?.id ?? null,
      subscriptionId: sub?.id ?? (typeof sessao.subscription === 'string' ? sessao.subscription : null),
      // "Agora" no relógio do Stripe (segundos): evento de webhook mais velho que isto
      // (ex.: subscription.created ainda "incomplete") não desfaz a liberação.
      eventoEm: Math.floor(Date.now() / 1000),
      confirmadoPeloCheckoutEm: new Date().toISOString(),
      atualizadoEm: new Date().toISOString(),
    },
    { merge: true },
  )
  return status === 'ativa'
}

/** Volta do checkout do Stripe: confirma o pagamento e redireciona pro nosso site. */
export const confirmarPagamento = onRequest({ secrets: [STRIPE_SECRET_KEY] }, async (req, res) => {
  const sid = String(req.query.session_id ?? '')
  const volta = urlSegura(String(req.query.volta ?? ''), 'https://tanocaixa.com/?assinatura=ok')
  if (/^cs_(live|test)_[A-Za-z0-9]+$/.test(sid)) {
    try {
      const ok = await confirmarSessao(sid)
      console.log(`confirmarPagamento: ${ok ? 'liberou' : 'ainda não pago'}`)
    } catch (e) {
      // Não trava a volta da pessoa: o webhook ainda pode confirmar depois.
      console.error('confirmarPagamento:', e)
    }
  }
  res.redirect(303, volta)
})

/** Sessão de checkout da assinatura (R$ 149 × lojas). A metadata `restauranteId` é o que o webhook usa pra liberar a loja. */
async function criarSessaoCheckout(p: {
  restauranteId: string
  lojas: number
  email?: string
  sucessoUrl: string
  cancelUrl: string
  origem: string
}): Promise<Stripe.Checkout.Session> {
  const meta = { restauranteId: p.restauranteId, plano: 'loja', lojas: String(p.lojas), origem: p.origem }
  return cliente().checkout.sessions.create({
    mode: 'subscription',
    // Assinatura recorrente só aceita cartão; fixar evita o erro "No valid payment method types"
    // quando a conta não tem métodos ativos no painel para BRL.
    payment_method_types: ['card'],
    line_items: [{
      quantity: p.lojas,
      price_data: {
        currency: 'brl',
        unit_amount: PRECO_LOJA_CENTAVOS,
        recurring: { interval: 'month' },
        product_data: { name: 'Tá no Caixa — por loja', description: 'Gestão financeira do restaurante. Sem PDV e CMV (em breve).' },
      },
    }],
    allow_promotion_codes: true,
    customer_email: p.email || undefined,
    subscription_data: { metadata: meta },
    metadata: meta,
    success_url: sucessoComConfirmacao(p.sucessoUrl),
    cancel_url: p.cancelUrl,
  }, comContexto)
}

/** Inicia o checkout de assinatura (R$ 149/loja). Retorna a URL do Stripe. */
export const criarCheckoutAssinatura = onCall(
  { secrets: [STRIPE_SECRET_KEY] },
  async (req) => {
    const { restauranteId: rid, email, sucessoUrl, cancelUrl } = (req.data ?? {}) as Record<string, string>
    const restauranteId = await exigirDonoOuGestao(req.auth?.uid, rid)
    const lojas = Math.floor(Number((req.data as Record<string, unknown>)?.lojas ?? 1))
    if (!Number.isFinite(lojas) || lojas < 1 || lojas > MAX_LOJAS) {
      throw new HttpsError('invalid-argument', `lojas deve ficar entre 1 e ${MAX_LOJAS}`)
    }
    const session = await criarSessaoCheckout({
      restauranteId,
      lojas,
      email,
      sucessoUrl: urlSegura(sucessoUrl, 'https://tanocaixa.web.app/painel?assinatura=ok'),
      cancelUrl: urlSegura(cancelUrl, 'https://tanocaixa.web.app/painel/assinatura'),
      origem: 'painel',
    })
    return { url: session.url }
  },
)

/**
 * "Pedir pra quem paga": qualquer membro da loja gera um link de pagamento
 * (checkout do Stripe, vale 24h) e manda pro responsável. E-mail sai daqui
 * (Resend); WhatsApp volta pro navegador abrir o wa.me já com a mensagem,
 * do próprio WhatsApp de quem pediu (não depende de instância de API).
 * Limite de envios por hora por loja, guardado em coleção só do servidor.
 */
export const pedirPagamentoAoResponsavel = onCall(
  { secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] },
  async (req) => {
    const uid = req.auth?.uid
    if (!uid) throw new HttpsError('unauthenticated', 'Faça login primeiro')
    const { restauranteId: rid, canal, destino } = (req.data ?? {}) as { restauranteId?: string; canal?: Canal; destino?: string }
    if (!rid) throw new HttpsError('invalid-argument', 'restauranteId obrigatório')
    if (canal !== 'whatsapp' && canal !== 'email') throw new HttpsError('invalid-argument', 'canal deve ser whatsapp ou email')

    const whats = canal === 'whatsapp' ? normalizarWhatsapp(destino) : null
    if (canal === 'whatsapp' && !whats) throw new HttpsError('invalid-argument', 'Confira o WhatsApp: precisa do DDD e do número.')
    const email = (destino ?? '').trim()
    if (canal === 'email' && !emailValido(email)) throw new HttpsError('invalid-argument', 'Confira o e-mail digitado.')

    const [rest, usuario] = await Promise.all([db.doc(`restaurants/${rid}`).get(), db.doc(`users/${uid}`).get()])
    const membros = rest.data()?.memberUids as string[] | undefined
    if (!membros?.includes(uid)) throw new HttpsError('permission-denied', 'Você não faz parte desta loja')

    // Limite por hora (transação: dois cliques ao mesmo tempo não furam o limite).
    const limiteRef = db.doc(`pedidosPagamento/${rid}`)
    const agora = Date.now()
    await db.runTransaction(async (t) => {
      const envios = ((await t.get(limiteRef)).data()?.envios as number[] | undefined) ?? []
      const { cabe, recentes } = cabeMaisUm(envios, agora)
      if (!cabe) throw new HttpsError('resource-exhausted', 'Já mandamos alguns pedidos agora há pouco. Tente de novo daqui a pouco.')
      t.set(limiteRef, { envios: [...recentes, agora], ultimoCanal: canal, ultimoPorUid: uid }, { merge: true })
    })

    const lojas = Math.max(1, Number((await db.doc(`assinaturas/${rid}`).get()).data()?.lojas) || 1)
    const session = await criarSessaoCheckout({
      restauranteId: rid,
      lojas,
      email: canal === 'email' ? email : undefined,
      sucessoUrl: 'https://tanocaixa.com/?assinatura=ok',
      cancelUrl: 'https://tanocaixa.com/',
      origem: `pedido-${canal}`,
    })
    if (!session.url) throw new HttpsError('internal', 'Não deu pra gerar o link de pagamento')

    const dados = {
      quem: (usuario.data()?.nome as string | undefined) ?? (req.auth?.token.name as string | undefined),
      loja: rest.data()?.nome as string | undefined,
      url: session.url,
    }

    if (canal === 'whatsapp') {
      const texto = textoDoPedido(dados)
      return { ok: true, waUrl: `https://wa.me/${whats}?text=${encodeURIComponent(texto)}` }
    }

    const { assunto, html, text } = emailDoPedido(dados)
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY.value()}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `pedido-pagamento/${session.id}`,
      },
      body: JSON.stringify({ from: REMETENTE, to: [email], reply_to: RESPONDER_PARA, subject: assunto, html, text }),
    })
    if (!resp.ok) {
      console.error(`pedirPagamentoAoResponsavel: resend http ${resp.status} (${rid})`)
      throw new HttpsError('unavailable', 'O e-mail não saiu agora. Tente de novo em instantes.')
    }
    return { ok: true }
  },
)

/** Abre o portal de cobrança (trocar cartão, ver faturas, cancelar). O cliente do Stripe vem do
 * servidor (`assinaturas/{restauranteId}`), nunca do navegador. */
export const portalAssinatura = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (req) => {
  const { restauranteId: rid, returnUrl } = (req.data ?? {}) as Record<string, string>
  const restauranteId = await exigirDonoOuGestao(req.auth?.uid, rid)
  const customerId = (await db.doc(`assinaturas/${restauranteId}`).get()).data()?.customerId as string | undefined
  if (!customerId) throw new HttpsError('failed-precondition', 'Este restaurante ainda não tem assinatura')
  const portal = await cliente().billingPortal.sessions.create({
    customer: customerId,
    return_url: urlSegura(returnUrl, 'https://tanocaixa.web.app/painel'),
  }, comContexto)
  return { url: portal.url }
})

/** Metadata de `restauranteId` vem no objeto direto (session/subscription) ou,
 * para eventos de invoice, em `subscription_details.metadata` (snapshot da
 * assinatura no momento em que a invoice foi gerada). */
function metaDoEvento(tipo: string, obj: Record<string, unknown>): Record<string, string> {
  if (tipo.startsWith('invoice.')) {
    // API até 2025-02 (acacia): invoice.subscription_details. Da 2025-03 (basil) em diante:
    // invoice.parent.subscription_details. A versão vem do endpoint no Dashboard, não do SDK.
    const pai = (obj.parent ?? {}) as Record<string, unknown>
    const detalhes = (obj.subscription_details ?? pai.subscription_details ?? {}) as Record<string, unknown>
    return (detalhes.metadata ?? {}) as Record<string, string>
  }
  return (obj.metadata ?? {}) as Record<string, string>
}

/** Webhook do Stripe → grava o status da assinatura em `assinaturas/{restauranteId}`. */
export const stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET] },
  async (req, res) => {
    const s = cliente()
    let evento: Stripe.Event
    try {
      evento = s.webhooks.constructEvent(
        req.rawBody,
        req.headers['stripe-signature'] as string,
        STRIPE_WEBHOOK_SECRET.value(),
      )
    } catch (e) {
      res.status(400).send(`Webhook inválido: ${(e as Error).message}`)
      return
    }

    // Stripe reenvia eventos em retries — evita processar duas vezes.
    const eventoRef = db.doc(`stripeEventos/${evento.id}`)
    if ((await eventoRef.get()).exists) {
      res.status(200).send('ok (duplicado)')
      return
    }

    const obj = evento.data.object as unknown as Record<string, unknown>
    const meta = metaDoEvento(evento.type, obj)
    const restauranteId = meta.restauranteId

    if (restauranteId) {
      // Coleção só do servidor (nenhuma regra do app a libera): quem é membro do restaurante
      // consegue escrever em restaurants/{id}/**, então o status não pode morar lá.
      const assinaturaRef = db.doc(`assinaturas/${restauranteId}`)
      const gravadoEm = (await assinaturaRef.get()).data()?.eventoEm as number | undefined
      const eventoEm = evento.created
      if (eventoEhMaisNovo(eventoEm, gravadoEm)) {
        const agora = new Date().toISOString()
        if (evento.type === 'checkout.session.completed') {
          // `status` da sessão é "complete" (não da assinatura): só guarda quem é o cliente.
          await assinaturaRef.set(
            {
              plano: meta.plano ?? null,
              lojas: Number(meta.lojas) || null,
              customerId: (obj.customer as string) ?? null,
              subscriptionId: (obj.subscription as string) ?? null,
              // Cartão aprovado no checkout = primeira fatura paga: já libera, sem esperar
              // os eventos de assinatura/fatura (que confirmam logo depois).
              ...(obj.payment_status === 'paid' ? { status: 'ativa', eventoEm } : {}),
              atualizadoEm: agora,
            },
            { merge: true },
          )
        } else if (evento.type.startsWith('customer.subscription')) {
          await assinaturaRef.set(
            {
              status: evento.type === 'customer.subscription.deleted' ? 'cancelada' : statusDoStripe(obj.status as string | undefined),
              plano: meta.plano ?? null,
              lojas: Number(meta.lojas) || null,
              customerId: (obj.customer as string) ?? null,
              subscriptionId: (obj.id as string) ?? null,
              eventoEm,
              atualizadoEm: agora,
            },
            { merge: true },
          )
        } else if (evento.type === 'invoice.paid') {
          await assinaturaRef.set({ status: 'ativa', ultimaFaturaPagaEm: agora, eventoEm }, { merge: true })
        } else if (evento.type === 'invoice.payment_failed') {
          await assinaturaRef.set({ status: 'pagamento_falhou', atualizadoEm: agora, eventoEm }, { merge: true })
        }
      }
    }

    await eventoRef.set({ tipo: evento.type, recebidoEm: new Date().toISOString() })
    res.status(200).send('ok')
  },
)
