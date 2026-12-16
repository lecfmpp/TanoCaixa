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
import { createHash } from 'node:crypto'
import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https'
import { defineSecret } from 'firebase-functions/params'
import { getFirestore } from 'firebase-admin/firestore'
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
  eventoEhMaisNovo,
  fimDoTesteDaConta,
  primeiroVencimento,
  situacaoDoPainel,
  situacaoPeloEventoAsaas,
  soDigitos,
  tokenConfere,
  urlSegura,
} from './assinatura'

const ASAAS_API_KEY = defineSecret('ASAAS_API_KEY')
const ASAAS_WEBHOOK_TOKEN = defineSecret('ASAAS_WEBHOOK_TOKEN')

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
  return { situacao, diasRestantes, testeAte, ehDono: normalizarPapel(membro.data()?.papel as string | undefined) === 'dono' }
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
export const criarCheckoutAsaas = onCall({ secrets: [ASAAS_API_KEY] }, async (req) => {
  const d = (req.data ?? {}) as Record<string, unknown>
  const restauranteId = await exigirDonoOuGestao(req.auth?.uid, d.restauranteId as string | undefined)

  const lojas = Math.floor(Number(d.lojas ?? 1))
  if (!Number.isFinite(lojas) || lojas < 1 || lojas > MAX_LOJAS) {
    throw new HttpsError('invalid-argument', `lojas deve ficar entre 1 e ${MAX_LOJAS}`)
  }
  const nome = String(d.nome ?? '').trim()
  if (nome.length < 3 || nome.length > 120) throw new HttpsError('invalid-argument', 'Informe o nome de quem vai pagar')
  if (!cpfCnpjValido(d.cpfCnpj as string | undefined)) throw new HttpsError('invalid-argument', 'CPF ou CNPJ inválido')
  const cpfCnpj = soDigitos(d.cpfCnpj as string)
  const email = String(d.email ?? '').trim() || undefined
  const valor = lojas * PRECO_LOJA_REAIS

  try {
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
        const c = await asaas<{ id: string }>('POST', '/customers', { name: nome, cpfCnpj, email, externalReference: restauranteId })
        customerId = c.id
      }
      const sucessoUrl = urlSegura(d.sucessoUrl as string | undefined, 'https://tanocaixa.web.app/painel?assinatura=ok')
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
        subscriptionId = (await asaas<{ id: string }>('POST', '/subscriptions', { ...nova, callback: { successUrl: sucessoUrl, autoRedirect: true } })).id
      } catch (e) {
        // `callback` exige que o domínio esteja cadastrado na conta Asaas; sem ele a assinatura sai igual.
        if (!(e instanceof AsaasErro && e.status === 400)) throw e
        subscriptionId = (await asaas<{ id: string }>('POST', '/subscriptions', nova)).id
      }
    }

    await ref.set(
      { provedor: 'asaas', plano: 'loja', lojas, asaasCustomerId: customerId ?? dados.asaasCustomerId ?? null, asaasSubscriptionId: subscriptionId, atualizadoEm: new Date().toISOString() },
      { merge: true },
    )

    const fatura = faturaRelevante(await cobrancasDaAssinatura(subscriptionId!))
    if (!fatura?.invoiceUrl) throw new HttpsError('unavailable', 'A cobrança ainda está sendo gerada. Tente de novo em alguns segundos.')
    return { url: fatura.invoiceUrl }
  } catch (e) {
    throw paraHttpsError(e, 'criarCheckoutAsaas')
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
