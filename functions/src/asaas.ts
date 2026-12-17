/* ------------------------------------------------------------------ *
 * Asaas — assinatura mensal (R$ 149 por loja). Estado em
 * `assinaturas/{restauranteId}` (coleção só do servidor): `status`,
 * `asaasCustomerId`, `asaasSubscriptionId`, `asaasEventoEm`. Quem lê o status
 * pro painel é `situacaoDaAssinatura`, aqui embaixo.
 *
 * Fluxo: criarCheckoutAsaas cria o cliente + a assinatura (billingType
 * UNDEFINED: quem paga escolhe Pix, boleto ou cartão na fatura do Asaas) e
 * devolve o link da 1ª fatura. O webhook (asaasWebhook) confirma o pagamento.
 *
 * PRÉ-REQUISITOS (ver functions/README.md):
 *   firebase functions:secrets:set ASAAS_API_KEY
 *   firebase functions:secrets:set ASAAS_WEBHOOK_TOKEN
 * A chave de sandbox (`$aact_hmlg_…`) aponta sozinha para api-sandbox.asaas.com;
 * qualquer outra vai para produção. Trocar de ambiente = trocar o secret.
 *
 * Webhook no Asaas (Integrações → Webhooks): URL do `asaasWebhook`, token =
 * valor de ASAAS_WEBHOOK_TOKEN, eventos de cobrança e de assinatura.
 * ------------------------------------------------------------------ */
import { createHash, randomBytes } from 'node:crypto'
import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https'
import { defineSecret } from 'firebase-functions/params'
import { getFirestore } from 'firebase-admin/firestore'
import { exigirDonoOuGestao } from './acesso'
import { normalizarPapel } from './papel'
import {
  baseUrlAsaas,
  cpfCnpjValido,
  eventoAsaasEm,
  eventoEhMaisNovo,
  fimDoTesteDaConta,
  primeiroVencimento,
  situacaoDoPainel,
  situacaoPeloEventoAsaas,
  soDigitos,
  tokenConfere,
  urlSegura,
} from './assinatura'
import { cabeMaisUm, emailDoPedido, emailValido, normalizarWhatsapp, textoDoPedido, type Canal } from './pedidoPagamento'
import { REMETENTE, RESPONDER_PARA } from './boasVindas'

const ASAAS_API_KEY = defineSecret('ASAAS_API_KEY')
const ASAAS_WEBHOOK_TOKEN = defineSecret('ASAAS_WEBHOOK_TOKEN')
const RESEND_API_KEY = defineSecret('RESEND_API_KEY')

/** R$ 149,00 por loja/mês. Mudou o preço? Mude aqui e na landing (src/data/preco.ts). */
const PRECO_LOJA_REAIS = 149
const MAX_LOJAS = 50

const db = getFirestore()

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
  // podePagar: dono ou gestão abrem a tela do plano (mesma regra de criarCheckoutAsaas).
  return { situacao, diasRestantes, testeAte, ehDono: papel === 'dono', podePagar: papel === 'dono' || papel === 'gestao' }
})

class AsaasErro extends Error {
  constructor(readonly status: number, readonly descricao: string) {
    super(`Asaas ${status}: ${descricao}`)
  }
}

type Json = Record<string, unknown>

/** Chamada à API v3. Nunca loga a chave nem o corpo (tem CPF/CNPJ). */
async function asaas<T = Json>(metodo: 'GET' | 'POST' | 'PUT' | 'DELETE', caminho: string, corpo?: Json): Promise<T> {
  const chave = ASAAS_API_KEY.value().trim()
  const res = await fetch(baseUrlAsaas(chave) + caminho, {
    method: metodo,
    headers: { 'content-type': 'application/json', access_token: chave, 'user-agent': 'TaNoCaixa' },
    body: corpo ? JSON.stringify(corpo) : undefined,
  })
  const texto = await res.text()
  let json: Json = {}
  try {
    json = texto ? (JSON.parse(texto) as Json) : {}
  } catch {
    /* corpo não-JSON: cai no erro genérico abaixo */
  }
  if (!res.ok) {
    const erros = json.errors as Array<{ description?: string }> | undefined
    throw new AsaasErro(res.status, erros?.[0]?.description ?? (texto.slice(0, 200) || 'sem detalhe'))
  }
  return json as T
}

/** Erro do Asaas → erro que o app mostra, sem expor detalhe interno. */
function paraHttpsError(e: unknown, quando: string): HttpsError {
  if (e instanceof HttpsError) return e
  console.error(`Asaas (${quando}):`, e instanceof Error ? e.message : e)
  if (e instanceof AsaasErro && e.status === 400) return new HttpsError('invalid-argument', e.descricao)
  return new HttpsError('unavailable', 'Não foi possível falar com o Asaas agora. Tente de novo em instantes.')
}

interface Cobranca {
  id: string
  status: string
  invoiceUrl?: string
}

/** Cobranças já geradas da assinatura (a 1ª nasce junto com ela). */
async function cobrancasDaAssinatura(subscriptionId: string): Promise<Cobranca[]> {
  const r = await asaas<{ data?: Cobranca[] }>('GET', `/subscriptions/${subscriptionId}/payments?limit=10`)
  return r.data ?? []
}

/** A fatura que importa agora: a que está em aberto; senão, a mais recente. */
function faturaRelevante(cobrancas: Cobranca[]): Cobranca | undefined {
  return cobrancas.find((c) => c.status === 'PENDING' || c.status === 'OVERDUE') ?? cobrancas[0]
}

/**
 * Inicia a assinatura no Asaas e devolve o link da fatura (onde a pessoa escolhe
 * Pix, boleto ou cartão). O Asaas exige nome e CPF/CNPJ de quem paga.
 * Chamar de novo para uma loja que já começou a assinar reaproveita a assinatura
 * (não duplica cobrança).
 */
interface DadosPagador {
  lojas: number
  nome: string
  cpfCnpj: string
  email?: string
  sucessoUrl: string
}

/** Valida quem paga (nome, CPF/CNPJ, nº de lojas). Mesmas regras pro painel e pro link do responsável. */
function validarPagador(d: Record<string, unknown>, sucessoUrl: string): DadosPagador {
  const lojas = Math.floor(Number(d.lojas ?? 1))
  if (!Number.isFinite(lojas) || lojas < 1 || lojas > MAX_LOJAS) {
    throw new HttpsError('invalid-argument', `lojas deve ficar entre 1 e ${MAX_LOJAS}`)
  }
  const nome = String(d.nome ?? '').trim()
  if (nome.length < 3 || nome.length > 120) throw new HttpsError('invalid-argument', 'Informe o nome de quem vai pagar')
  if (!cpfCnpjValido(d.cpfCnpj as string | undefined)) throw new HttpsError('invalid-argument', 'CPF ou CNPJ inválido')
  const email = String(d.email ?? '').trim() || undefined
  return { lojas, nome, cpfCnpj: soDigitos(d.cpfCnpj as string), email, sucessoUrl }
}

/**
 * Cria (ou reaproveita) a assinatura da loja no Asaas e devolve o link da fatura,
 * onde quem paga escolhe Pix, boleto ou cartão. Chamar de novo pra uma loja que
 * já começou a assinar reaproveita a assinatura (não duplica cobrança).
 */
async function iniciarAssinatura(restauranteId: string, p: DadosPagador): Promise<string> {
  const valor = p.lojas * PRECO_LOJA_REAIS
  const ref = db.doc(`assinaturas/${restauranteId}`)
  const dados = (await ref.get()).data() ?? {}
  if (dados.status === 'ativa') throw new HttpsError('failed-precondition', 'Esta loja já tem assinatura ativa')

  // Já começou a assinar e não pagou? Reaproveita (e ajusta o nº de lojas).
  let subscriptionId = dados.asaasSubscriptionId as string | undefined
  if (subscriptionId) {
    const atual = await asaas<{ status?: string; value?: number }>('GET', `/subscriptions/${subscriptionId}`).catch(() => null)
    if (atual?.status !== 'ACTIVE') subscriptionId = undefined // inativa/removida: cria outra
    else if (atual.value !== valor) {
      await asaas('PUT', `/subscriptions/${subscriptionId}`, { value: valor, updatePendingPayments: true })
    }
  }

  let customerId = dados.asaasCustomerId as string | undefined
  if (!subscriptionId) {
    if (!customerId) {
      const c = await asaas<{ id: string }>('POST', '/customers', { name: p.nome, cpfCnpj: p.cpfCnpj, email: p.email, externalReference: restauranteId })
      customerId = c.id
    }
    const nova: Json = {
      customer: customerId,
      billingType: 'UNDEFINED', // quem paga escolhe Pix, boleto ou cartão
      value: valor,
      cycle: 'MONTHLY',
      nextDueDate: primeiroVencimento(fimDoTesteDaConta(dados.testeAte as string | undefined), new Date()),
      description: `Tá no Caixa — ${p.lojas} ${p.lojas === 1 ? 'loja' : 'lojas'}`,
      externalReference: restauranteId,
    }
    try {
      subscriptionId = (await asaas<{ id: string }>('POST', '/subscriptions', { ...nova, callback: { successUrl: p.sucessoUrl, autoRedirect: true } })).id
    } catch (e) {
      // `callback` exige que o domínio esteja cadastrado na conta Asaas; sem ele a assinatura sai igual.
      if (!(e instanceof AsaasErro && e.status === 400)) throw e
      subscriptionId = (await asaas<{ id: string }>('POST', '/subscriptions', nova)).id
    }
  }

  await ref.set(
    { provedor: 'asaas', plano: 'loja', lojas: p.lojas, asaasCustomerId: customerId ?? dados.asaasCustomerId ?? null, asaasSubscriptionId: subscriptionId, atualizadoEm: new Date().toISOString() },
    { merge: true },
  )

  const fatura = faturaRelevante(await cobrancasDaAssinatura(subscriptionId!))
  if (!fatura?.invoiceUrl) throw new HttpsError('unavailable', 'A cobrança ainda está sendo gerada. Tente de novo em alguns segundos.')
  return fatura.invoiceUrl
}

/**
 * Inicia a assinatura no Asaas e devolve o link da fatura (onde a pessoa escolhe
 * Pix, boleto ou cartão). O Asaas exige nome e CPF/CNPJ de quem paga.
 */
export const criarCheckoutAsaas = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const d = (req.data ?? {}) as Record<string, unknown>
  const restauranteId = await exigirDonoOuGestao(req.auth?.uid, d.restauranteId as string | undefined)
  const pagador = validarPagador(d, urlSegura(d.sucessoUrl as string | undefined, 'https://tanocaixa.web.app/painel?assinatura=ok'))
  try {
    return { url: await iniciarAssinatura(restauranteId, pagador) }
  } catch (e) {
    throw paraHttpsError(e, 'criarCheckoutAsaas')
  }
})

/* ------------- "Pedir pra quem paga" (link por WhatsApp ou e-mail) ------------- *
 * Qualquer membro da loja gera um link /pagar/{token} e manda pro responsável.
 * Na página pública o responsável informa nome e CPF/CNPJ (o Asaas exige) e cai
 * na fatura. Pedidos em `pedidosPagamento/{token}` e o limite por hora em
 * `pedidosPagamentoLimite/{restauranteId}` — coleções só do servidor.
 * ------------------------------------------------------------------------------ */

const URL_SITE = 'https://tanocaixa.com'
const VALIDADE_PEDIDO_MS = 7 * 86_400_000

interface Pedido {
  restauranteId: string
  criadoEm: number
}

async function pedidoValido(token: unknown): Promise<Pedido> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HttpsError('not-found', 'Link inválido')
  const p = (await db.doc(`pedidosPagamento/${token}`).get()).data() as Pedido | undefined
  if (!p) throw new HttpsError('not-found', 'Link inválido')
  if (Date.now() - p.criadoEm > VALIDADE_PEDIDO_MS) throw new HttpsError('deadline-exceeded', 'Este link expirou. Peça um novo pelo Tá no Caixa.')
  return p
}

export const pedirPagamentoAoResponsavel = onCall({ secrets: [RESEND_API_KEY] }, async (req) => {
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
  const limiteRef = db.doc(`pedidosPagamentoLimite/${rid}`)
  const agora = Date.now()
  await db.runTransaction(async (t) => {
    const envios = ((await t.get(limiteRef)).data()?.envios as number[] | undefined) ?? []
    const { cabe, recentes } = cabeMaisUm(envios, agora)
    if (!cabe) throw new HttpsError('resource-exhausted', 'Já mandamos alguns pedidos agora há pouco. Tente de novo daqui a pouco.')
    t.set(limiteRef, { envios: [...recentes, agora] }, { merge: true })
  })

  const token = randomBytes(24).toString('base64url')
  await db.doc(`pedidosPagamento/${token}`).set({ restauranteId: rid, criadoEm: agora, criadoPorUid: uid, canal })
  const dados = {
    quem: (usuario.data()?.nome as string | undefined) ?? (req.auth?.token.name as string | undefined),
    loja: rest.data()?.nome as string | undefined,
    url: `${URL_SITE}/pagar/${token}`,
  }

  if (canal === 'whatsapp') {
    return { ok: true, waUrl: `https://wa.me/${whats}?text=${encodeURIComponent(textoDoPedido(dados))}` }
  }

  const { assunto, html, text } = emailDoPedido(dados)
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY.value()}`, 'Content-Type': 'application/json', 'Idempotency-Key': `pedido-pagamento/${token}` },
    body: JSON.stringify({ from: REMETENTE, to: [email], reply_to: RESPONDER_PARA, subject: assunto, html, text }),
  })
  if (!resp.ok) {
    console.error(`pedirPagamentoAoResponsavel: resend http ${resp.status} (${rid})`)
    throw new HttpsError('unavailable', 'O e-mail não saiu agora. Tente de novo em instantes.')
  }
  return { ok: true }
})

/** Página pública /pagar/{token}: nome da loja, valor e se já está paga. Sem login. */
export const verPedidoPagamento = onCall(async (req) => {
  const p = await pedidoValido((req.data as Json | undefined)?.token)
  const [rest, assin] = await Promise.all([db.doc(`restaurants/${p.restauranteId}`).get(), db.doc(`assinaturas/${p.restauranteId}`).get()])
  const lojas = Math.max(1, Number(assin.data()?.lojas) || 1)
  return { loja: (rest.data()?.nome as string | undefined) ?? 'sua loja', lojas, valor: lojas * PRECO_LOJA_REAIS, ativa: assin.data()?.status === 'ativa' }
})

/** Responsável informa nome e CPF/CNPJ na página pública e vai pra fatura do Asaas. Sem login: o token é a autorização. */
export const pagarPorPedido = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const d = (req.data ?? {}) as Record<string, unknown>
  const p = await pedidoValido(d.token)
  const lojas = Math.max(1, Number((await db.doc(`assinaturas/${p.restauranteId}`).get()).data()?.lojas) || 1)
  const pagador = validarPagador({ ...d, lojas }, `${URL_SITE}/pagar/${d.token as string}?ok=1`)
  try {
    return { url: await iniciarAssinatura(p.restauranteId, pagador) }
  } catch (e) {
    throw paraHttpsError(e, 'pagarPorPedido')
  }
})

/** Link da fatura atual (ver, pagar, baixar comprovante). O Asaas não tem portal do cliente. */
export const faturaAsaas = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const restauranteId = await exigirDonoOuGestao(req.auth?.uid, (req.data as Json | undefined)?.restauranteId as string | undefined)
  const subscriptionId = (await db.doc(`assinaturas/${restauranteId}`).get()).data()?.asaasSubscriptionId as string | undefined
  if (!subscriptionId) throw new HttpsError('failed-precondition', 'Este restaurante ainda não tem assinatura no Asaas')
  try {
    const fatura = faturaRelevante(await cobrancasDaAssinatura(subscriptionId))
    if (!fatura?.invoiceUrl) throw new HttpsError('not-found', 'Nenhuma fatura encontrada')
    return { url: fatura.invoiceUrl }
  } catch (e) {
    throw paraHttpsError(e, 'faturaAsaas')
  }
})

/** Cancela a assinatura no Asaas. O status vira "cancelada" quando o webhook chegar. */
export const cancelarAssinaturaAsaas = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const restauranteId = await exigirDonoOuGestao(req.auth?.uid, (req.data as Json | undefined)?.restauranteId as string | undefined)
  const subscriptionId = (await db.doc(`assinaturas/${restauranteId}`).get()).data()?.asaasSubscriptionId as string | undefined
  if (!subscriptionId) throw new HttpsError('failed-precondition', 'Este restaurante ainda não tem assinatura no Asaas')
  try {
    await asaas('DELETE', `/subscriptions/${subscriptionId}`)
    return { ok: true }
  } catch (e) {
    throw paraHttpsError(e, 'cancelarAssinaturaAsaas')
  }
})

/** Descobre de qual restaurante é o evento: externalReference da assinatura, ou busca pelo id dela. */
async function restauranteDoEvento(corpo: Json): Promise<string | undefined> {
  const assinatura = corpo.subscription as Json | undefined
  const cobranca = corpo.payment as Json | undefined
  const subscriptionId = (assinatura?.id ?? cobranca?.subscription) as string | undefined
  const ref = (assinatura?.externalReference as string | undefined) || undefined
  if (ref) return ref
  if (!subscriptionId) return undefined // cobrança avulsa, não é nossa assinatura
  const q = await db.collection('assinaturas').where('asaasSubscriptionId', '==', subscriptionId).limit(1).get()
  return q.docs[0]?.id
}

/** Webhook do Asaas → grava o status em `assinaturas/{restauranteId}`. */
export const asaasWebhook = onRequest({ secrets: [ASAAS_WEBHOOK_TOKEN] }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Método não permitido')
    return
  }
  if (!tokenConfere(req.headers['asaas-access-token'] as string | undefined, ASAAS_WEBHOOK_TOKEN.value().trim())) {
    res.status(401).send('Token inválido')
    return
  }

  const corpo = (req.body ?? {}) as Json
  const eventoId = corpo.id as string | undefined
  const evento = corpo.event as string | undefined
  if (!eventoId || !evento) {
    res.status(400).send('Evento sem id/event')
    return
  }

  try {
    // Asaas entrega "pelo menos uma vez": o mesmo evento pode chegar de novo.
    const eventoRef = db.doc(`asaasEventos/${createHash('sha256').update(eventoId).digest('hex')}`)
    if ((await eventoRef.get()).exists) {
      res.status(200).json({ received: true, duplicado: true })
      return
    }

    const situacao = situacaoPeloEventoAsaas(evento)
    if (situacao) {
      const restauranteId = await restauranteDoEvento(corpo)
      if (restauranteId) {
        const assinaturaRef = db.doc(`assinaturas/${restauranteId}`)
        const gravadoEm = (await assinaturaRef.get()).data()?.asaasEventoEm as number | undefined
        const eventoEm = eventoAsaasEm(corpo.dateCreated as string | undefined)
        if (eventoEhMaisNovo(eventoEm, gravadoEm)) {
          const agora = new Date().toISOString()
          await assinaturaRef.set(
            { status: situacao, asaasEventoEm: eventoEm, atualizadoEm: agora, ...(situacao === 'ativa' ? { ultimaFaturaPagaEm: agora } : {}) },
            { merge: true },
          )
        }
      }
    }

    await eventoRef.set({ tipo: evento, recebidoEm: new Date().toISOString() })
    res.status(200).json({ received: true })
  } catch (e) {
    // 500 faz o Asaas tentar de novo (15 falhas seguidas pausam a fila — por isso o log).
    console.error('asaasWebhook falhou:', e instanceof Error ? e.message : e)
    res.status(500).send('erro')
  }
})
