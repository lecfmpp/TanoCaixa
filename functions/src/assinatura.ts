/* ------------------------------------------------------------------ *
 * Regras puras da assinatura (sem Firebase e sem rede), para testar sem rede.
 * ------------------------------------------------------------------ */
import { timingSafeEqual } from 'node:crypto'

/** Situação guardada em `assinaturas/{restauranteId}`. */
export type Situacao = 'ativa' | 'pagamento_falhou' | 'pendente' | 'cancelada' | 'teste'

const ORIGENS_PERMITIDAS = ['https://tanocaixa.com', 'https://www.tanocaixa.com', 'https://tanocaixa.web.app']

/** Só volta para o nosso site: URL de outra origem (ou inválida) cai no padrão. Evita redirecionar o cliente para fora. */
export function urlSegura(url: string | undefined, padrao: string): string {
  if (!url) return padrao
  try {
    const u = new URL(url)
    return ORIGENS_PERMITIDAS.includes(u.origin) ? u.toString() : padrao
  } catch {
    return padrao
  }
}

/** Webhooks podem chegar fora de ordem: só vale o que é mais novo que o já gravado. */
export function eventoEhMaisNovo(eventoEm: number, gravadoEm: number | undefined): boolean {
  return gravadoEm === undefined || eventoEm >= gravadoEm
}

/* ---------------------------- Teste grátis ---------------------------- */

/** Dias de uso grátis antes de exigir a assinatura. Espelho em src/data/assinatura.ts. */
export const DIAS_TESTE = 14
const DIA_MS = 24 * 60 * 60 * 1000

/** Fim do teste a partir de quando ele começou (conta nova, ou o 1º acesso depois desta regra existir). */
export function fimDoTeste(inicio: Date): string {
  return new Date(inicio.getTime() + DIAS_TESTE * DIA_MS).toISOString()
}

export type Acesso = 'ativa' | 'pagamento_falhou' | 'teste' | 'vencido'

/**
 * O que a conta pode fazer agora. Assinatura ativa libera; pagamento que falhou
 * segue liberado (o Asaas ainda tenta cobrar) mas com aviso; sem assinatura,
 * vale o teste até `testeAte`; depois dele a conta fica 'vencido' — o painel
 * segue funcionando e só avisa pra assinar (não trava).
 */
export function acessoDaConta(situacao: Situacao | undefined | null, testeAte: string | undefined, agora: Date): { acesso: Acesso; diasRestantes: number } {
  if (situacao === 'ativa') return { acesso: 'ativa', diasRestantes: 0 }
  if (situacao === 'pagamento_falhou') return { acesso: 'pagamento_falhou', diasRestantes: 0 }
  const fim = testeAte ? Date.parse(testeAte) : NaN
  if (!Number.isFinite(fim)) return { acesso: 'vencido', diasRestantes: 0 }
  const resta = fim - agora.getTime()
  if (resta <= 0) return { acesso: 'vencido', diasRestantes: 0 }
  return { acesso: 'teste', diasRestantes: Math.ceil(resta / DIA_MS) }
}

/* ------------------------- Pro + Expansão ------------------------- */

/** Pro: R$ 149/mês, com 1 loja. Espelho em src/data/preco.ts. */
export const PRECO_PRO_CENTAVOS = 14900
/** Expansão (opcional): R$ 79/mês por loja além da primeira. */
export const PRECO_EXPANSAO_CENTAVOS = 7900
export const MAX_LOJAS = 50

/** Quanto de cada item a assinatura cobra para N lojas: o Pro sempre 1; a Expansão só se houver loja a mais. */
export function itensDaAssinatura(lojas: number): { pro: 1; expansao: number } {
  const n = Math.min(MAX_LOJAS, Math.max(1, Math.floor(lojas) || 1))
  return { pro: 1, expansao: n - 1 }
}

/** Total mensal em centavos para N lojas. */
export function totalMensalCentavos(lojas: number): number {
  const { expansao } = itensDaAssinatura(lojas)
  return PRECO_PRO_CENTAVOS + expansao * PRECO_EXPANSAO_CENTAVOS
}

/**
 * Fim do teste grátis igual pra todas as contas: 25/11/2026, 23:59 no horário
 * de Brasília (= 02:59 UTC do dia 26). Conta que já tinha um teste mais longo
 * guardado fica com o dela.
 */
export const FIM_DO_TESTE = '2026-11-26T02:59:59.000Z'

export function fimDoTesteDaConta(gravado: string | undefined): string {
  const g = gravado ? Date.parse(gravado) : NaN
  return Number.isFinite(g) && g > Date.parse(FIM_DO_TESTE) ? new Date(g).toISOString() : FIM_DO_TESTE
}

/** O que a barra do painel mostra: assinatura em dia, pagamento com problema ou teste (com dias que faltam). */
export type SituacaoDoPainel = 'ativa' | 'pagamento_falhou' | 'teste' | 'teste_acabou'

export function situacaoDoPainel(
  status: string | undefined,
  testeAte: string,
  agora: Date,
): { situacao: SituacaoDoPainel; diasRestantes: number } {
  if (status === 'ativa') return { situacao: 'ativa', diasRestantes: 0 }
  if (status === 'pagamento_falhou') return { situacao: 'pagamento_falhou', diasRestantes: 0 }
  const resta = Date.parse(testeAte) - agora.getTime()
  if (resta <= 0) return { situacao: 'teste_acabou', diasRestantes: 0 }
  return { situacao: 'teste', diasRestantes: Math.ceil(resta / 86_400_000) }
}

/* ------------------------------------------------------------------ *
 * Asaas — regras puras (sem rede). O uso está em asaas.ts.
 * ------------------------------------------------------------------ */

/** Evento de webhook do Asaas → situação que guardamos. `null` = evento que não muda nada. */
export function situacaoPeloEventoAsaas(evento: string | undefined): Situacao | null {
  switch (evento) {
    case 'PAYMENT_CONFIRMED': // cartão aprovado (saldo ainda não liberado)
    case 'PAYMENT_RECEIVED': // Pix/boleto compensado, ou cartão já liquidado
      return 'ativa'
    case 'PAYMENT_OVERDUE':
    case 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED':
    case 'PAYMENT_REFUNDED':
    case 'PAYMENT_CHARGEBACK_REQUESTED':
      return 'pagamento_falhou'
    case 'SUBSCRIPTION_INACTIVATED':
    case 'SUBSCRIPTION_DELETED':
      return 'cancelada'
    default:
      return null // PAYMENT_CREATED, *_VIEWED, SUBSCRIPTION_UPDATED… não liberam nem bloqueiam nada
  }
}

/** `dateCreated` do evento ("2024-06-12 16:45:03", horário de Brasília) em ms. Inválido vira "agora". */
export function eventoAsaasEm(dateCreated: string | undefined, agora = Date.now()): number {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec((dateCreated ?? '').trim())
  const ms = m ? Date.parse(`${m[1]}T${m[2]}-03:00`) : NaN
  return Number.isFinite(ms) ? ms : agora
}

/** Chave de sandbox começa com `$aact_hmlg_`; qualquer outra vai para produção. */
export function baseUrlAsaas(chave: string): string {
  return chave.trim().startsWith('$aact_hmlg_') ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3'
}

/** Compara o token do header `asaas-access-token` sem vazar tempo de resposta. */
export function tokenConfere(recebido: string | undefined, esperado: string): boolean {
  if (!recebido || !esperado) return false
  const a = Buffer.from(recebido)
  const b = Buffer.from(esperado)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const soDigitos = (v: string | undefined): string => (v ?? '').replace(/\D/g, '')

function digitoVerificador(base: string, pesos: number[]): number {
  const soma = base.split('').reduce((acc, d, i) => acc + Number(d) * pesos[i], 0)
  const r = soma % 11
  return r < 2 ? 0 : 11 - r
}

/** CPF (11) ou CNPJ (14) com dígitos verificadores corretos. Aceita pontuação. */
export function cpfCnpjValido(valor: string | undefined): boolean {
  const d = soDigitos(valor)
  if (/^(\d)\1+$/.test(d)) return false
  if (d.length === 11) {
    const p1 = digitoVerificador(d.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2])
    const p2 = digitoVerificador(d.slice(0, 9) + p1, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
    return d.endsWith(`${p1}${p2}`)
  }
  if (d.length === 14) {
    const p1 = digitoVerificador(d.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])
    const p2 = digitoVerificador(d.slice(0, 12) + p1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])
    return d.endsWith(`${p1}${p2}`)
  }
  return false
}

/** 1º vencimento (AAAA-MM-DD, dia de Brasília): o fim do teste, ou hoje se o teste já acabou. */
export function primeiroVencimento(testeAte: string, agora: Date): string {
  const alvo = Math.max(Date.parse(testeAte) || 0, agora.getTime())
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(alvo))
}
