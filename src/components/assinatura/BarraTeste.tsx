import { Link } from 'react-router-dom'
import { Clock, CreditCard, AlertTriangle } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useAuth } from '@/auth/AuthContext'
import { useSituacaoAssinatura } from './situacao'

/** "25 de novembro", no fuso de Brasília. */
function diaDoFim(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', timeZone: 'America/Sao_Paulo' })
}

/**
 * Aviso no topo do painel pro DONO da loja aberta: está no teste grátis e até
 * quando. "Assinar plano" leva à tela do plano, onde se paga pelo Asaas
 * (Pix, boleto ou cartão) pra esta loja. Some quando a assinatura está ativa, na
 * demonstração e pra quem não é dono (quem paga é o dono).
 */
export function BarraTeste() {
  const { sessao } = useAuth()
  const ativo = !!sessao && !sessao.demo
  const q = useSituacaoAssinatura()

  const s = q.data
  // Teste acabou: quem cuida disso é a trava (modal), pra todo mundo da loja.
  if (!ativo || !s || !s.ehDono || s.situacao === 'ativa' || s.situacao === 'teste_acabou') return null

  const fim = diaDoFim(s.testeAte)
  const falhou = s.situacao === 'pagamento_falhou'
  const urgente = falhou || s.diasRestantes <= 3

  let titulo: string
  let apoio: string
  if (falhou) {
    titulo = 'O pagamento da assinatura não passou'
    apoio = 'Pague a fatura em aberto pra continuar usando o Tá no Caixa.'
  } else {
    titulo = `Você está no período de teste grátis até ${fim}`
    apoio =
      s.diasRestantes === 1
        ? 'Falta 1 dia. Assine pra não perder o acesso.'
        : `Faltam ${s.diasRestantes} dias. Assine pra não perder o acesso.`
  }

  return (
    <div
      role="status"
      className={cn(
        'flex flex-col gap-2 border-b px-4 py-2.5 text-sm cel:flex-row cel:items-center cel:gap-4 tab:px-7',
        urgente ? 'border-telha-alerta/25 bg-telha-alerta/10' : 'border-sol/40 bg-insight-fundo',
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className={cn('mt-0.5 shrink-0', urgente ? 'text-telha-alerta' : 'text-insight-rotulo')}>
          {falhou ? <AlertTriangle size={17} /> : <Clock size={17} />}
        </span>
        <p className="min-w-0 text-insight-texto">
          <b className="font-bold text-tinta">{titulo}.</b> <span className="text-tinta-2">{apoio}</span>
        </p>
      </div>
      <Link
        to="/painel/assinatura"
        className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-botao bg-telhado px-4 py-2 text-sm font-bold text-creme transition hover:brightness-95 cel:self-auto"
      >
        <CreditCard size={15} />
        {falhou ? 'Pagar fatura' : 'Assinar plano'}
      </Link>
    </div>
  )
}
