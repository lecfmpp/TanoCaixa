/* ------------------------------------------------------------------ *
 * Asaas — assinatura mensal: R$ 149 a primeira loja + R$ 79 cada loja extra da
 * rede (ver assinatura.ts). Antes disso, 14 dias de teste pra 1 loja
 * (gatilho comecarTeste). Estado em `assinaturas/{restauranteId}` (coleção só
 * do servidor): `status`, `asaasCustomerId`, `asaasSubscriptionId`,
 * `asaasEventoEm`; loja extra tem `pagadorId` (a loja que paga) e herda o
 * status dela pelo webhook. Quem lê o status pro painel é `situacaoDaAssinatura`.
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
import { FieldValue, getFirestore } from 'firebase-admin/firestore'
import { exigirDonoOuGestao } from './acesso'
import { normalizarPapel } from './papel'
import { emailDoEventoAsaas, montarEmailCobranca, type EmailCobranca } from './email/cobranca'
import { donosDaLoja } from './email/donos'
import { enviarUmaVez } from './email/enviarUmaVez'
import { EMAIL_TESTE_PARA, modoAtual, RESEND_API_KEY } from './email/params'
import { clienteResend } from './email/resend'
import {
  baseUrlAsaas,
  cpfCnpjValido,
  eventoAsaasEm,
  estaPago,
  eventoEhMaisNovo,
  fimDoTesteDaConta,
  totalMensalCentavos,
  MAX_LOJAS,
  type Situacao,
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

/** Valor mensal em reais: R$ 149 + R$ 79 por loja extra. Preços em assinatura.ts (e na landing, src/data/preco.ts). */
const valorMensal = (lojas: number) => totalMensalCentavos(lojas) / 100

const db = getFirestore()

/**
 * Situação da assinatura de UMA loja, pra barra do painel: em teste (até
 * quando e quantos dias faltam), ativa ou com pagamento falhando. Cada loja
 * tem a própria assinatura (loja extra da rede herda o status de quem paga). Qualquer membro pode perguntar; `ehDono` diz se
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
  // Começo do teste (gatilho comecarTeste ou migração): a barra usa pra desenhar o progresso.
  const testeDesde = (dados.testeDesde as string | undefined) ?? null
  const papel = normalizarPapel(membro.data()?.papel as string | undefined)
  // podePagar: dono ou gestão abrem a tela do plano (mesma regra de criarCheckoutAsaas).
  return { situacao, diasRestantes, testeAte, testeDesde, ehDono: papel === 'dono', podePagar: papel === 'dono' || papel === 'gestao' }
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

/* ------------------------------- Rede ----------------------------------- */

/** Lojas da rede que são de fato do dono: a rede lista, a loja aponta de volta pra rede
 * e o dono é membro. A lista da rede é gravada pelo app, então não basta ela sozinha. */
async function lojasDoDono(redeId: string, donoUid: string): Promise<string[]> {
  const rede = (await db.doc(`redes/${redeId}`).get()).data()
  if (!rede || rede.donoUid !== donoUid) return []
  const ids = ((rede.lojas ?? []) as { restauranteId: string }[]).map((l) => l.restauranteId)
  const docs = ids.length ? await db.getAll(...ids.map((id) => db.doc(`restaurants/${id}`))) : []
  return docs
    .filter((d) => d.exists && d.data()?.redeId === redeId && ((d.data()?.memberUids ?? []) as string[]).includes(donoUid))
    .map((d) => d.id)
}

/** Copia a situação da loja que paga pra todas as lojas extras dela. */
async function propagarParaExtras(pagadorId: string, status: Situacao, agora: string): Promise<void> {
  const extras = await db.collection('assinaturas').where('pagadorId', '==', pagadorId).get()
  if (extras.empty) return
  const lote = db.batch()
  extras.docs.forEach((d) => lote.set(d.ref, { status, atualizadoEm: agora }, { merge: true }))
  await lote.commit()
}

/** No 1º pagamento, as outras lojas que já estavam na rede (cobradas como extra) passam a ter `pagadorId`. */
async function adotarLojasDaRede(pagadorId: string, redeId: string, agora: string): Promise<void> {
  const dono = (await db.doc(`redes/${redeId}`).get()).data()?.donoUid as string | undefined
  const outras = dono ? (await lojasDoDono(redeId, dono)).filter((id) => id !== pagadorId) : []
  if (!outras.length) return
  const lote = db.batch()
  outras.forEach((id) => lote.set(db.doc(`assinaturas/${id}`), { pagadorId, atualizadoEm: agora }, { merge: true }))
  await lote.commit()
}

/** Lojas cobradas: saem da rede (no servidor), não do navegador. `donoUid` é quem responde pela rede. */
async function lojasCobradas(restauranteId: string, donoUid: string | undefined): Promise<{ lojas: number; redeId: string | null }> {
  const redeId = (await db.doc(`restaurants/${restauranteId}`).get()).data()?.redeId as string | undefined
  const daRede = redeId && donoUid ? await lojasDoDono(redeId, donoUid) : []
  const naRede = !!redeId && daRede.includes(restauranteId)
  return { lojas: Math.min(MAX_LOJAS, Math.max(1, naRede ? daRede.length : 1)), redeId: naRede ? redeId! : null }
}

/** Dono da rede da loja (pro link do responsável, que chega sem login). */
async function donoDaRede(restauranteId: string): Promise<string | undefined> {
  const redeId = (await db.doc(`restaurants/${restauranteId}`).get()).data()?.redeId as string | undefined
  return redeId ? ((await db.doc(`redes/${redeId}`).get()).data()?.donoUid as string | undefined) : undefined
}

interface DadosPagador {
  nome: string
  cpfCnpj: string
  email?: string
  sucessoUrl: string
}

/** Valida quem paga (nome e CPF/CNPJ). Mesmas regras pro painel e pro link do responsável. */
function validarPagador(d: Record<string, unknown>, sucessoUrl: string): DadosPagador {
  const nome = String(d.nome ?? '').trim()
  if (nome.length < 3 || nome.length > 120) throw new HttpsError('invalid-argument', 'Informe o nome de quem vai pagar')
  if (!cpfCnpjValido(d.cpfCnpj as string | undefined)) throw new HttpsError('invalid-argument', 'CPF ou CNPJ inválido')
  const email = String(d.email ?? '').trim() || undefined
  return { nome, cpfCnpj: soDigitos(d.cpfCnpj as string), email, sucessoUrl }
}

/**
 * Cria (ou reaproveita) a assinatura da loja no Asaas e devolve o link da fatura,
 * onde quem paga escolhe Pix, boleto ou cartão. Chamar de novo pra uma loja que
 * já começou a assinar reaproveita a assinatura (não duplica cobrança).
 */
async function iniciarAssinatura(restauranteId: string, donoUid: string | undefined, p: DadosPagador): Promise<string> {
  const { lojas, redeId } = await lojasCobradas(restauranteId, donoUid)
  const valor = valorMensal(lojas)
  const ref = db.doc(`assinaturas/${restauranteId}`)
  const dados = (await ref.get()).data() ?? {}
  if (dados.status === 'ativa') throw new HttpsError('failed-precondition', 'Esta loja já tem assinatura ativa')
  if (dados.pagadorId) throw new HttpsError('failed-precondition', 'Esta loja já entra na assinatura da loja principal da rede')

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
      description: `Tá no Caixa — ${lojas} ${lojas === 1 ? 'loja' : 'lojas'}`,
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
    { provedor: 'asaas', plano: 'pro', lojas, redeId, asaasCustomerId: customerId ?? dados.asaasCustomerId ?? null, asaasSubscriptionId: subscriptionId, atualizadoEm: new Date().toISOString() },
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
    return { url: await iniciarAssinatura(restauranteId, req.auth!.uid, pagador) }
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
  const { lojas } = await lojasCobradas(p.restauranteId, await donoDaRede(p.restauranteId))
  return { loja: (rest.data()?.nome as string | undefined) ?? 'sua loja', lojas, valor: valorMensal(lojas), ativa: assin.data()?.status === 'ativa' }
})

/** Responsável informa nome e CPF/CNPJ na página pública e vai pra fatura do Asaas. Sem login: o token é a autorização. */
export const pagarPorPedido = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const d = (req.data ?? {}) as Record<string, unknown>
  const p = await pedidoValido(d.token)
  const pagador = validarPagador(d, `${URL_SITE}/pagar/${d.token as string}?ok=1`)
  try {
    return { url: await iniciarAssinatura(p.restauranteId, await donoDaRede(p.restauranteId), pagador) }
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

/** E-mail de cobrança pros donos da loja (uma vez por evento e por dono). Nunca derruba o webhook. */
async function avisarDonos(rid: string, e: EmailCobranca) {
  try {
    const [loja, donos] = await Promise.all([db.doc(`restaurants/${rid}`).get(), donosDaLoja(db, rid)])
    const lojaNome = (loja.data()?.nome as string | undefined) ?? 'sua loja'
    const deps = { db, resend: clienteResend({ apiKey: RESEND_API_KEY.value() }), modo: modoAtual(), testePara: EMAIL_TESTE_PARA.value() }
    for (const dono of donos) {
      const email = montarEmailCobranca(e, { primeiroNome: dono.primeiroNome, lojaNome, rid })
      const r = await enviarUmaVez(
        { chave: `${e.chave}_${dono.uid}`, para: dono.email, email, tipo: `cobranca_${e.tipo}`, uid: dono.uid, restauranteId: rid },
        deps,
      )
      console.log(`cobrança ${e.tipo} ${rid}/${dono.uid}: ${r}`)
    }
  } catch (erro) {
    console.error(`e-mail de cobrança ${e.chave} (${rid}):`, erro instanceof Error ? erro.message : erro)
  }
}

/** Webhook do Asaas → grava o status em `assinaturas/{restauranteId}` e avisa os donos por e-mail. */
export const asaasWebhook = onRequest({ secrets: [ASAAS_WEBHOOK_TOKEN, RESEND_API_KEY] }, async (req, res) => {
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
        const gravado = (await assinaturaRef.get()).data()
        const gravadoEm = gravado?.asaasEventoEm as number | undefined
        const eventoEm = eventoAsaasEm(corpo.dateCreated as string | undefined)
        const maisNovo = eventoEhMaisNovo(eventoEm, gravadoEm)
        if (maisNovo) {
          const agora = new Date().toISOString()
          const primeira = situacao === 'ativa' && !gravado?.primeiraFaturaPagaEm ? { primeiraFaturaPagaEm: agora } : {}
          await assinaturaRef.set(
            { status: situacao, asaasEventoEm: eventoEm, atualizadoEm: agora, ...(situacao === 'ativa' ? { ultimaFaturaPagaEm: agora } : {}), ...primeira },
            { merge: true },
          )
          const redeId = (await assinaturaRef.get()).data()?.redeId as string | undefined
          if (situacao === 'ativa' && redeId) await adotarLojasDaRede(restauranteId, redeId, agora)
          await propagarParaExtras(restauranteId, situacao, agora)
        }
        // Fatura em aberto só avisa se não chegou coisa mais nova (ex.: já pagou).
        const email = emailDoEventoAsaas(evento, corpo, !!(gravado?.primeiraFaturaPagaEm ?? gravado?.ultimaFaturaPagaEm))
        if (email && (email.tipo !== 'falhou' || maisNovo)) await avisarDonos(restauranteId, email)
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

/* ---------------------------- Loja extra -------------------------------- */

/**
 * Abre uma loja nova na rede de quem já assina, somando + R$ 79/mês na assinatura
 * do Asaas (vale a partir da próxima fatura, inclusive a que estiver em aberto).
 * Sem o Pro pago, nada de loja. Cria o tenant com o básico; o app completa a
 * configuração (tetos, mês de abertura).
 */
export const abrirLojaExtra = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const uid = req.auth?.uid
  const { restauranteId: rid, nome, bairro, cidade, tipoNegocio } = (req.data ?? {}) as Record<string, string>
  const restauranteId = await exigirDonoOuGestao(uid, rid)
  const nomeLoja = (nome ?? '').trim().slice(0, 80)
  if (!nomeLoja) throw new HttpsError('invalid-argument', 'Dê um nome pra loja')

  const atual = (await db.doc(`restaurants/${restauranteId}`).get()).data()
  const redeId = atual?.redeId as string | undefined
  const rede = redeId ? (await db.doc(`redes/${redeId}`).get()).data() : undefined
  if (!redeId || !rede || rede.donoUid !== uid) throw new HttpsError('permission-denied', 'Só o dono da rede abre loja nova')

  // Quem paga: a própria loja, ou a loja principal se esta já é uma extra.
  const minha = (await db.doc(`assinaturas/${restauranteId}`).get()).data()
  const pagadorId = (minha?.pagadorId as string | undefined) ?? restauranteId
  const pagadorRef = db.doc(`assinaturas/${pagadorId}`)
  const pagador = pagadorId === restauranteId ? minha : (await pagadorRef.get()).data()
  const status = pagador?.status as Situacao | undefined
  const subscriptionId = pagador?.asaasSubscriptionId as string | undefined
  if (!estaPago(status) || !subscriptionId) {
    throw new HttpsError('failed-precondition', 'Loja extra precisa do Pro assinado. No teste é uma loja só.', { motivo: 'plano_pro' })
  }
  const lojasNaRede = ((rede.lojas ?? []) as unknown[]).length
  if (lojasNaRede >= MAX_LOJAS) throw new HttpsError('resource-exhausted', `A rede já tem ${MAX_LOJAS} lojas`)

  // 1. Ajusta o valor da assinatura: +1 loja extra.
  const lojas = Math.max(Number(pagador?.lojas ?? 1), lojasNaRede) + 1
  try {
    await asaas('PUT', `/subscriptions/${subscriptionId}`, {
      value: valorMensal(lojas),
      updatePendingPayments: true,
      description: `Tá no Caixa — ${lojas} lojas`,
    })
  } catch (e) {
    throw paraHttpsError(e, 'abrirLojaExtra')
  }

  // 2. Cria a loja. Daqui pra frente a assinatura já mudou: se algo falhar, fica no log.
  const slug = nomeLoja.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').slice(0, 24)
  const novoId = `${redeId}-${slug}-${Math.random().toString(36).slice(2, 6)}`
  const agora = new Date().toISOString()
  const loja = { restauranteId: novoId, nome: nomeLoja, bairro: (bairro ?? '').trim(), cidade: (cidade ?? '').trim() || 'Rio de Janeiro', propria: true }
  const lote = db.batch()
  lote.set(db.doc(`restaurants/${novoId}`), {
    nome: loja.nome,
    bairro: loja.bairro,
    cidade: loja.cidade,
    tipoOperacao: 'delivery_salao',
    tipoCozinha: '',
    cnpj: '',
    regimeTributario: 'simples',
    aliquotaImposto: 0.06,
    // Loja nova começa sem meta; o dono define no Plano do mês.
    metaFaturamento: 0,
    tipoNegocio: tipoNegocio === 'franqueada' ? 'franqueada' : 'multi_loja',
    redeId,
    bandeira: (rede.nome as string) ?? '',
    memberUids: [uid],
    criadoPor: uid,
  })
  lote.set(db.doc(`restaurants/${novoId}/membros/${uid}`), {
    nome: 'Franqueador',
    inicial: 'F',
    cor: '#7B6A8C',
    papel: 'franqueador',
    conviteStatus: 'ativo',
  })
  lote.set(db.doc(`assinaturas/${novoId}`), { status, pagadorId, criadoEm: agora, atualizadoEm: agora })
  lote.set(pagadorRef, { lojas, redeId, atualizadoEm: agora }, { merge: true })
  lote.set(db.doc(`redes/${redeId}`), { lojas: FieldValue.arrayUnion(loja) }, { merge: true })
  await lote.commit()
  return loja
})
