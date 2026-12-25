import { useQuery } from '@tanstack/react-query'
import { httpsCallable } from 'firebase/functions'
import { useSearchParams } from 'react-router-dom'
import { functions } from '@/lib/firebase'
import { useAuth } from '@/auth/AuthContext'
import { useTenant } from '@/data/hooks'

export type Situacao = 'ativa' | 'pagamento_falhou' | 'teste' | 'teste_acabou'

export interface RespostaSituacao {
  situacao: Situacao
  diasRestantes: number
  testeAte: string
  /** Começo do teste; sem ele, a barra conta com 14 dias. */
  testeDesde?: string | null
  ehDono: boolean
  /** Dono ou gestão: abre o checkout direto. Os demais pedem pra quem paga. */
  podePagar?: boolean
}

const situacaoFn = httpsCallable<{ restauranteId: string }, RespostaSituacao>(functions, 'situacaoDaAssinatura')

export const pedirPagamentoFn = httpsCallable<
  { restauranteId: string; canal: 'whatsapp' | 'email'; destino: string },
  { ok: boolean; waUrl?: string }
>(functions, 'pedirPagamentoAoResponsavel')

/** Página pública /pagar/{token}: dados do pedido e ida pra fatura do Asaas (sem login). */
export const verPedidoFn = httpsCallable<{ token: string }, { loja: string; lojas: number; valor: number; ativa: boolean }>(functions, 'verPedidoPagamento')
export const pagarPorPedidoFn = httpsCallable<
  { token: string; nome: string; cpfCnpj: string; email?: string },
  { url: string }
>(functions, 'pagarPorPedido')

/** Voltou do pagamento no Asaas (?assinatura=ok): o webhook pode levar alguns segundos. */
export function useVoltouDoPagamento(): boolean {
  const [busca] = useSearchParams()
  return busca.get('assinatura') === 'ok'
}

/**
 * Situação da assinatura da loja aberta. Mesma chave pra barra e pra trava,
 * então é uma chamada só. Enquanto a loja está travada, confere de novo de
 * tempos em tempos (e ao voltar pra aba): quando o responsável paga em outro
 * aparelho, o painel libera sozinho. Logo depois do checkout, confere a cada 4s.
 */
export function useSituacaoAssinatura() {
  const { sessao } = useAuth()
  const tenant = useTenant()
  const voltou = useVoltouDoPagamento()
  const ativo = !!sessao && !sessao.demo
  return useQuery({
    queryKey: [tenant, 'situacao-assinatura'],
    queryFn: async () => (await situacaoFn({ restauranteId: tenant })).data,
    enabled: ativo,
    staleTime: 5 * 60_000,
    retry: 1,
    refetchOnWindowFocus: true,
    refetchInterval: (q) => {
      const d = q.state.data
      if (!d || d.situacao === 'ativa') return false
      if (voltou) return 4_000
      return d.situacao === 'teste_acabou' ? 30_000 : false
    },
  })
}
