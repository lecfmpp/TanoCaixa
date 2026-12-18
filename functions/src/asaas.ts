/* ------------------------------------------------------------------ *
 * Asaas — assinatura mensal. Um plano pago só, o Pro (R$ 149/mês, 1 loja), e
 * a Expansão opcional (R$ 79/mês por loja além da primeira): o valor da
 * assinatura é Pro + Expansão (`totalMensalCentavos`), com o nº de lojas tirado
 * da rede no servidor, nunca do navegador.
 *
 * Conta de cobrança: a rede inteira paga numa assinatura só, guardada em
 * `assinaturas/{uid do dono da rede}` (o tenant da 1ª loja dele). Loja sem
 * rede paga em `assinaturas/{restauranteId}`. Rede ganhou/perdeu loja → o
 * gatilho `lojasDaRedeNaAssinatura` acerta o valor no Asaas.
 *
 * Estado (coleção só do servidor): `status`, `asaasCustomerId`,
 * `asaasSubscriptionId`, `asaasEventoEm`, `lojas`, `testeAte`. O painel lê por
 * `statusAssinatura` (teste, dias restantes, vencido); `situacaoDaAssinatura`
 * fica pra quem ainda está com o site antigo aberto.
 *
 * Teste grátis: DIAS_TESTE a partir da criação da loja (gatilho comecarTeste)
 * ou do 1º `statusAssinatura`, nunca antes de FIM_DO_TESTE. Teste vencido não
 * trava o painel: só aparece o aviso pra assinar.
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
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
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
  acessoDaConta,
  baseUrlAsaas,
  cpfCnpjValido,
  eventoAsaasEm,
  eventoEhMaisNovo,
  fimDoTeste,
  fimDoTesteDaConta,
  primeiroVencimento,
  situacaoDoPainel,
  situacaoPeloEventoAsaas,
  soDigitos,
  tokenConfere,
  totalMensalCentavos,
  urlSegura,
  MAX_LOJAS,
  type Situacao,
} from './assinatura'

const ASAAS_API_KEY = defineSecret('ASAAS_API_KEY')
const ASAAS_WEBHOOK_TOKEN = defineSecret('ASAAS_WEBHOOK_TOKEN')

/** Valor mensal (R$) para N lojas: Pro + Expansão. Preços em assinatura.ts e src/data/preco.ts. */
const valorMensal = (lojas: number) => totalMensalCentavos(lojas) / 100
const descricaoDoPlano = (lojas: number) =>
  lojas > 1 ? `Tá no Caixa Pro + Expansão (${lojas} lojas)` : 'Tá no Caixa Pro (1 loja)'

const db = getFirestore()

/** Quem paga por esta loja: a rede (pelo dono) ou a própria loja. E quantas lojas entram na conta. */
async function contaDeCobranca(restauranteId: string): Promise<{ contaId: string; lojas: number }> {
  const rest = (await db.doc(`restaurants/${restauranteId}`).get()).data() ?? {}
  const redeId = rest.redeId as string | undefined
  if (redeId) {
    const rede = (await db.doc(`redes/${redeId}`).get()).data()
    const donoUid = rede?.donoUid as string | undefined
    if (donoUid && (await db.doc(`restaurants/${donoUid}`).get()).exists) {
      return { contaId: donoUid, lojas: Math.max(1, (rede?.lojas as unknown[] | undefined)?.length ?? 1) }
    }
  }
  return { contaId: restauranteId, lojas: 1 }
}

/** Exige dono/gestão da loja pedida e devolve a conta que paga por ela (também exigindo dono/gestão lá). */
async function contaDoPedido(uid: string | undefined, rid: string | undefined): Promise<{ contaId: string; lojas: number }> {
  await exigirDonoOuGestao(uid, rid)
  const conta = await contaDeCobranca(rid!)
  await exigirDonoOuGestao(uid, conta.contaId)
  return conta
}

/**
 * Situação da conta pro painel: teste (com dias restantes), ativa, pagamento
 * que falhou ou vencido. Qualquer membro da loja consulta; o 1º acesso abre
 * o teste grátis. `responsavel` diz se quem pergunta pode assinar (dono/gestão
 * da conta que paga) — os outros só veem o aviso.
 */
export const statusAssinatura = onCall(async (req) => {
  const uid = req.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Faça login primeiro')
  const rid = (req.data as Record<string, string> | undefined)?.restauranteId
  if (!rid) throw new HttpsError('invalid-argument', 'restauranteId obrigatório')
  const membros = (await db.doc(`restaurants/${rid}`).get()).data()?.memberUids as string[] | undefined
  if (!membros?.includes(uid)) throw new HttpsError('permission-denied', 'Você não faz parte desta loja')

  const conta = await contaDeCobranca(rid)
  const ref = db.doc(`assinaturas/${conta.contaId}`)
  const dados = await db.runTransaction(async (tx) => {
    const atual = (await tx.get(ref)).data() ?? {}
    if (atual.testeAte) return atual
    const agora = new Date()
    const novo = { testeIniciadoEm: agora.toISOString(), testeAte: fimDoTeste(agora) }
    tx.set(ref, novo, { merge: true })
    return { ...atual, ...novo }
  })

  // Ninguém termina o teste antes de FIM_DO_TESTE; quem começou depois fica com os dias dele.
  const testeAte = fimDoTesteDaConta(dados.testeAte as string | undefined)
  const { acesso, diasRestantes } = acessoDaConta(dados.status as Situacao | undefined, testeAte, new Date())
  let responsavel = false
  try {
    await exigirDonoOuGestao(uid, conta.contaId)
    responsavel = true
  } catch {
    /* gerente de uma loja da rede: vê o aviso, quem assina é o dono */
  }
  return {
    acesso,
    diasRestantes,
    testeIniciadoEm: ((dados.testeIniciadoEm ?? dados.testeDesde) as string | undefined) ?? null,
    testeAte,
    lojas: conta.lojas,
    lojasAssinadas: (dados.status === 'ativa' ? (dados.lojas as number | undefined) : undefined) ?? null,
    contaId: conta.contaId,
    responsavel,
  }
})

/**
 * Versão anterior da consulta (barra de teste por loja). O painel novo usa
 * `statusAssinatura`; esta fica pra quem ainda está com o site antigo aberto.
 *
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
  // Começo do teste (gatilho comecarTeste ou migração): a barra usa pra desenhar o progresso.
  const testeDesde = (dados.testeDesde as string | undefined) ?? null
  return { situacao, diasRestantes, testeAte, testeDesde, ehDono: normalizarPapel(membro.data()?.papel as string | undefined) === 'dono' }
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
  // A rede paga numa conta só (a do dono), por todas as lojas cadastradas.
  const conta = await contaDoPedido(req.auth?.uid, d.restauranteId as string | undefined)
  const restauranteId = conta.contaId
  const lojas = Math.min(MAX_LOJAS, conta.lojas)
  const nome = String(d.nome ?? '').trim()
  if (nome.length < 3 || nome.length > 120) throw new HttpsError('invalid-argument', 'Informe o nome de quem vai pagar')
  if (!cpfCnpjValido(d.cpfCnpj as string | undefined)) throw new HttpsError('invalid-argument', 'CPF ou CNPJ inválido')
  const cpfCnpj = soDigitos(d.cpfCnpj as string)
  const email = String(d.email ?? '').trim() || undefined
  const valor = valorMensal(lojas)

  try {
    const ref = db.doc(`assinaturas/${restauranteId}`)
    const dados = (await ref.get()).data() ?? {}
    if (dados.status === 'ativa') throw new HttpsError('failed-precondition', 'Esta conta já tem assinatura ativa')

    // Já começou a assinar e não pagou? Reaproveita (e ajusta o nº de lojas).
    let subscriptionId = dados.asaasSubscriptionId as string | undefined
    if (subscriptionId) {
      const atual = await asaas<{ status?: string; value?: number }>('GET', `/subscriptions/${subscriptionId}`).catch(() => null)
      if (atual?.status !== 'ACTIVE') subscriptionId = undefined // inativa/removida: cria outra
      else if (atual.value !== valor) {
        await asaas('PUT', `/subscriptions/${subscriptionId}`, { value: valor, description: descricaoDoPlano(lojas), updatePendingPayments: true })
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
        description: descricaoDoPlano(lojas),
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
      { provedor: 'asaas', plano: 'pro', lojas, asaasCustomerId: customerId ?? dados.asaasCustomerId ?? null, asaasSubscriptionId: subscriptionId, atualizadoEm: new Date().toISOString() },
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
  const restauranteId = (await contaDoPedido(req.auth?.uid, (req.data as Json | undefined)?.restauranteId as string | undefined)).contaId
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
  const restauranteId = (await contaDoPedido(req.auth?.uid, (req.data as Json | undefined)?.restauranteId as string | undefined)).contaId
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

/**
 * Rede ganhou ou perdeu loja → acerta o valor da assinatura no Asaas (Pro +
 * Expansão), também nas cobranças ainda em aberto. Sem assinatura ainda, não
 * faz nada: o checkout já cobra pelas lojas cadastradas na hora de assinar.
 */
export const lojasDaRedeNaAssinatura = onDocumentWritten(
  { document: 'redes/{redeId}', secrets: [ASAAS_API_KEY] },
  async (event) => {
    const depois = event.data?.after.data()
    if (!depois) return
    const antes = event.data?.before.data()
    const lojas = Math.min(MAX_LOJAS, Math.max(1, (depois.lojas as unknown[] | undefined)?.length ?? 1))
    if (antes && ((antes.lojas as unknown[] | undefined)?.length ?? 1) === lojas) return
    const donoUid = depois.donoUid as string | undefined
    if (!donoUid) return
    const ref = db.doc(`assinaturas/${donoUid}`)
    const a = (await ref.get()).data()
    if (!a?.asaasSubscriptionId || a.status === 'cancelada' || a.lojas === lojas) return
    try {
      await asaas('PUT', `/subscriptions/${a.asaasSubscriptionId as string}`, {
        value: valorMensal(lojas),
        description: descricaoDoPlano(lojas),
        updatePendingPayments: true,
      })
      await ref.set({ lojas, atualizadoEm: new Date().toISOString() }, { merge: true })
      console.log(`assinatura ${donoUid}: ${lojas} loja(s), R$ ${valorMensal(lojas)}`)
    } catch (e) {
      console.error('lojasDaRedeNaAssinatura:', e instanceof Error ? e.message : e)
    }
  },
)
