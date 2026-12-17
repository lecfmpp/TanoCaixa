import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Minus, Plus } from 'lucide-react'
import { httpsCallable } from 'firebase/functions'
import { useAuth } from '@/auth/AuthContext'
import { useTenant } from '@/data/hooks'
import { functions } from '@/lib/firebase'
import { SectionHeader } from '@/components/layout/SectionHeader'
import { Cartao } from '@/components/ui/Cartao'
import { Campo } from '@/components/ui/Campo'
import { Button } from '@/components/ui/Button'
import { SeloEmBreve } from '@/components/ui/SeloEmBreve'
import { DESCONTO_LOJA, PRECO_LOJA, PRECO_LOJA_CHEIO } from '@/data/preco'
import { brlInteiro } from '@/lib/format'
import { useUI } from '@/ui/UIProvider'

const INCLUI = [
  'Lançamento do dia, foto da nota e compras',
  'Dashboard, metas e caminho até o equilíbrio',
  'DRE, despesas, estoque e produtos',
  'Rede e franquias, com a visão de cada loja',
  'Recado semanal por e-mail',
]
const EM_BREVE = ['PDV (frente de caixa e KDS)', 'CMV por ficha técnica']
const MAX_LOJAS = 50

type Situacao = 'ativa' | 'pagamento_falhou' | 'teste' | 'teste_acabou'

// Mesma consulta da barra do topo (BarraTeste): o React Query divide o resultado.
const situacaoFn = httpsCallable<{ restauranteId: string }, { situacao: Situacao; ehDono: boolean }>(functions, 'situacaoDaAssinatura')

/** Assinatura: um plano só, R$ 149 por loja/mês, cobrado pelo Asaas (Pix, boleto ou cartão). */
export function Plano() {
  const { sessao } = useAuth()
  // A loja aberta agora (quem tem várias troca no seletor), não a do login.
  const tenant = useTenant()
  const { adicionarToast } = useUI()
  const qc = useQueryClient()
  const [lojas, setLojas] = useState(1)
  const [ocupado, setOcupado] = useState(false)
  const [nomePagador, setNomePagador] = useState('')
  const [cpfCnpj, setCpfCnpj] = useState('')

  const ativo = !!sessao && !sessao.demo
  const q = useQuery({
    queryKey: [tenant, 'situacao-assinatura'],
    queryFn: async () => (await situacaoFn({ restauranteId: tenant })).data,
    enabled: ativo,
    staleTime: 5 * 60_000,
    retry: 1,
  })
  const situacao = q.data?.situacao
  const jaAssina = situacao === 'ativa' || situacao === 'pagamento_falhou'

  /** Roda uma função da assinatura; se ela devolver `url`, abre a página. Erro vira aviso. */
  async function chamar(nome: string, dados: Record<string, unknown>, titulo: string): Promise<boolean> {
    setOcupado(true)
    try {
      const res = await httpsCallable(functions, nome)({ restauranteId: tenant, ...dados })
      const { url } = (res.data ?? {}) as { url?: string }
      if (url) {
        window.location.href = url
        return true // segue "ocupado" até a página trocar
      }
      return true
    } catch (e) {
      console.error(`Erro em ${nome}:`, e)
      adicionarToast({ tipo: 'erro', titulo, texto: (e as { message?: string }).message || 'Tente de novo em instantes.' })
      setOcupado(false)
      return false
    }
  }

  function contratar() {
    if (!sessao) return
    void chamar(
      'criarCheckoutAsaas',
      { lojas, nome: nomePagador, cpfCnpj, email: sessao.usuario.email, sucessoUrl: `${window.location.origin}/painel?assinatura=ok` },
      'Não abriu o pagamento',
    )
  }

  function verFatura() {
    void chamar('faturaAsaas', {}, 'Não abriu a fatura')
  }

  async function cancelar() {
    if (!window.confirm('Cancelar a assinatura? O acesso continua até o fim do que já foi pago, e você pode assinar de novo quando quiser.')) return
    if (await chamar('cancelarAssinaturaAsaas', {}, 'Não cancelou')) {
      adicionarToast({ tipo: 'sucesso', titulo: 'Assinatura cancelada', texto: 'O status do painel atualiza em instantes.' })
      void qc.invalidateQueries({ queryKey: [tenant, 'situacao-assinatura'] })
      setOcupado(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader titulo="Assinatura" subtitulo="Um plano só, cobrado por loja" semMes />
      <Cartao className="mx-auto w-full max-w-xl p-7">
        <div className="flex items-end gap-2">
          <span className="mono text-tinta-4 line-through" style={{ fontSize: 20 }}>R$ {PRECO_LOJA_CHEIO}</span>
          <span className="mono text-tinta" style={{ fontSize: 44, fontWeight: 700, letterSpacing: '-0.03em' }}>R$ {PRECO_LOJA}</span>
          <span className="mb-2 text-sm text-tinta-4">/loja/mês</span>
        </div>
        <p className="mt-1 text-sm font-semibold text-mata">R$ {DESCONTO_LOJA} de desconto por enquanto.</p>

        <ul className="mt-5 flex flex-col gap-2.5">
          {INCLUI.map((t) => (
            <li key={t} className="flex items-start gap-2.5 text-sm text-tinta-2">
              <Check size={16} className="mt-0.5 shrink-0 text-mata" strokeWidth={3} />{t}
            </li>
          ))}
          {EM_BREVE.map((t) => (
            <li key={t} className="flex items-start gap-2.5 text-sm text-tinta-3">
              <span className="mt-0.5 w-4 shrink-0 text-center text-tinta-4">·</span>
              <span>{t} <SeloEmBreve className="ml-1" /></span>
            </li>
          ))}
        </ul>

        {jaAssina ? (
          <div className="mt-6 flex flex-col gap-3 rounded-cartao bg-preenchimento/50 p-4">
            <div className="text-sm font-bold text-tinta">
              {situacao === 'ativa' ? 'Sua assinatura está ativa.' : 'Há uma fatura em aberto.'}
            </div>
            <p className="text-sm text-tinta-3">
              {situacao === 'ativa'
                ? 'Veja faturas e comprovantes pelo botão abaixo.'
                : 'Pague a fatura (Pix, boleto ou cartão) pra continuar usando o Tá no Caixa.'}
            </p>
            <Button variante="lancar" bloco className="py-3" onClick={verFatura} disabled={ocupado}>
              {ocupado ? 'Abrindo…' : situacao === 'ativa' ? 'Ver fatura' : 'Pagar fatura'}
            </Button>
            <Button variante="secundario" bloco onClick={cancelar} disabled={ocupado}>Cancelar assinatura</Button>
          </div>
        ) : (
          <>
            <div className="mt-6 flex items-center justify-between rounded-cartao bg-preenchimento/50 p-4">
              <div>
                <div className="text-sm font-bold text-tinta">Quantas lojas?</div>
                <div className="mono mt-0.5 text-sm text-tinta-3">{lojas} × R$ {PRECO_LOJA} = {brlInteiro(lojas * PRECO_LOJA)}/mês</div>
              </div>
              <div className="flex items-center gap-3">
                <Button variante="secundario" aria-label="Menos uma loja" disabled={lojas <= 1} onClick={() => setLojas((n) => Math.max(1, n - 1))} className="px-2.5"><Minus size={16} /></Button>
                <span className="mono w-6 text-center text-lg font-bold text-tinta">{lojas}</span>
                <Button variante="secundario" aria-label="Mais uma loja" disabled={lojas >= MAX_LOJAS} onClick={() => setLojas((n) => Math.min(MAX_LOJAS, n + 1))} className="px-2.5"><Plus size={16} /></Button>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-3">
              <Campo rotulo="Nome de quem paga" value={nomePagador} onChange={(e) => setNomePagador(e.target.value)} autoComplete="name" />
              <Campo rotulo="CPF ou CNPJ" value={cpfCnpj} onChange={(e) => setCpfCnpj(e.target.value)} inputMode="numeric" />
            </div>

            <Button
              variante="lancar"
              bloco
              className="mt-5 py-3"
              onClick={contratar}
              disabled={ocupado || nomePagador.trim().length < 3 || cpfCnpj.replace(/\D/g, '').length < 11}
            >
              {ocupado ? 'Abrindo o pagamento…' : 'Assinar agora'}
            </Button>
          </>
        )}
        <p className="mt-3 text-center text-xs text-tinta-4">
          Pagamento seguro pelo Asaas, com Pix, boleto ou cartão. Cancela quando quiser, sem multa. Faturas e comprovantes no botão "Ver fatura".
        </p>
      </Cartao>
    </div>
  )
}
