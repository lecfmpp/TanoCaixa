import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { httpsCallable } from 'firebase/functions'
import { useAuth } from '@/auth/AuthContext'
import { functions } from '@/lib/firebase'
import { SectionHeader } from '@/components/layout/SectionHeader'
import { Cartao } from '@/components/ui/Cartao'
import { Campo } from '@/components/ui/Campo'
import { Button } from '@/components/ui/Button'
import { SeloEmBreve } from '@/components/ui/SeloEmBreve'
import { usePlano, useRede, useTenant } from '@/data/hooks'
import { DESCONTO_LOJA, DIAS_TESTE, PRECO_LOJA, PRECO_LOJA_CHEIO, PRECO_LOJA_EXTRA } from '@/data/preco'
import { brlInteiro } from '@/lib/format'
import { useUI } from '@/ui/UIProvider'

const INCLUI = [
  'Lançamento do dia, foto da nota e compras',
  'Dashboard, metas e caminho até o equilíbrio',
  'DRE, despesas, estoque e produtos',
  'Rede e franquias, com a visão de cada loja',
  'Lembretes no WhatsApp e recado semanal por e-mail',
]
const EM_BREVE = ['PDV (frente de caixa e KDS)', 'CMV por ficha técnica']

/**
 * Assinatura: plano único. 14 dias de teste pra 1 loja; depois R$ 149 + R$ 79 por
 * loja extra, por mês, cobrado pelo Asaas (Pix, boleto ou cartão).
 */
export function Plano() {
  const { sessao } = useAuth()
  // A loja aberta agora (quem tem várias troca no seletor), não a do login.
  const t = useTenant()
  const { adicionarToast } = useUI()
  const qc = useQueryClient()
  const { acesso, pago, diasDeTeste, assinatura, carregando } = usePlano()
  const rede = useRede().data
  const [ocupado, setOcupado] = useState(false)
  const [nomePagador, setNomePagador] = useState('')
  const [cpfCnpj, setCpfCnpj] = useState('')

  // Quem já tem rede paga as lojas que já existem: a principal + as extras. O servidor confere.
  const lojas = pago ? Math.max(1, assinatura?.lojas ?? 1) : Math.max(1, rede?.lojas.length ?? 1)
  const extras = lojas - 1
  const total = PRECO_LOJA + extras * PRECO_LOJA_EXTRA
  const falhou = assinatura?.status === 'pagamento_falhou'

  const situacao = carregando
    ? 'Carregando…'
    : pago
      ? falhou
        ? 'Há uma fatura em aberto'
        : 'Sua assinatura está ativa'
      : acesso === 'teste'
        ? diasDeTeste === null
          ? `Teste grátis de ${DIAS_TESTE} dias`
          : `Teste grátis: ${diasDeTeste === 0 ? 'acaba hoje' : `faltam ${diasDeTeste} ${diasDeTeste === 1 ? 'dia' : 'dias'}`}`
        : 'Seu teste acabou'

  /** Roda uma função da assinatura; se ela devolver `url`, abre a página. Erro vira aviso. */
  async function chamar(nome: string, dados: Record<string, unknown>, titulo: string): Promise<boolean> {
    setOcupado(true)
    try {
      const res = await httpsCallable(functions, nome)({ restauranteId: t, ...dados })
      const { url } = (res.data ?? {}) as { url?: string }
      if (url) window.location.href = url // segue "ocupado" até a página trocar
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
      { nome: nomePagador, cpfCnpj, email: sessao.usuario.email, sucessoUrl: `${window.location.origin}/painel?assinatura=ok` },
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
      void qc.invalidateQueries({ queryKey: [t, 'situacao-assinatura'] })
      void qc.invalidateQueries({ queryKey: [t, 'assinatura'] })
      setOcupado(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader titulo="Assinatura" subtitulo={situacao} semMes />
      <Cartao className="mx-auto w-full max-w-xl p-7">
        <div className="flex items-end gap-2">
          <span className="mono text-tinta-4 line-through" style={{ fontSize: 20 }}>R$ {PRECO_LOJA_CHEIO}</span>
          <span className="mono text-tinta" style={{ fontSize: 44, fontWeight: 700, letterSpacing: '-0.03em' }}>R$ {PRECO_LOJA}</span>
          <span className="mb-2 text-sm text-tinta-4">/mês</span>
        </div>
        <p className="mt-1 text-sm font-semibold text-mata">R$ {DESCONTO_LOJA} de desconto por enquanto.</p>
        <p className="mt-1 text-sm text-tinta-3">
          + R$ {PRECO_LOJA_EXTRA}/mês por loja extra da rede. Os {DIAS_TESTE} dias de teste valem pra uma loja, com tudo liberado.
        </p>

        <ul className="mt-5 flex flex-col gap-2.5">
          {INCLUI.map((item) => (
            <li key={item} className="flex items-start gap-2.5 text-sm text-tinta-2">
              <Check size={16} className="mt-0.5 shrink-0 text-mata" strokeWidth={3} />{item}
            </li>
          ))}
          {EM_BREVE.map((item) => (
            <li key={item} className="flex items-start gap-2.5 text-sm text-tinta-3">
              <span className="mt-0.5 w-4 shrink-0 text-center text-tinta-4">·</span>
              <span>{item} <SeloEmBreve className="ml-1" /></span>
            </li>
          ))}
        </ul>

        <div className="mt-6 rounded-cartao bg-preenchimento/50 p-4">
          <div className="text-sm font-bold text-tinta">{lojas === 1 ? '1 loja' : `${lojas} lojas`}</div>
          <div className="mono mt-0.5 text-sm text-tinta-3">
            R$ {PRECO_LOJA}
            {extras > 0 && ` + ${extras} × R$ ${PRECO_LOJA_EXTRA}`} = {brlInteiro(total)}/mês
          </div>
          {!pago && extras > 0 && <p className="mt-1 text-xs text-tinta-4">As lojas que já estão na sua rede entram juntas.</p>}
        </div>

        {pago ? (
          <div className="mt-5 flex flex-col gap-3">
            {falhou && <p className="text-sm text-tinta-3">Pague a fatura (Pix, boleto ou cartão) pra continuar usando o Tá no Caixa.</p>}
            <Button variante="lancar" bloco className="py-3" onClick={verFatura} disabled={ocupado}>
              {ocupado ? 'Abrindo…' : falhou ? 'Pagar fatura' : 'Ver fatura'}
            </Button>
            <Button variante="secundario" bloco onClick={cancelar} disabled={ocupado}>Cancelar assinatura</Button>
          </div>
        ) : (
          <>
            <div className="mt-4 flex flex-col gap-3">
              <Campo rotulo="Nome de quem paga" value={nomePagador} onChange={(e) => setNomePagador(e.target.value)} autoComplete="name" />
              <Campo rotulo="CPF ou CNPJ" value={cpfCnpj} onChange={(e) => setCpfCnpj(e.target.value)} inputMode="numeric" />
            </div>
            <Button
              variante="lancar"
              bloco
              className="mt-5 py-3"
              onClick={contratar}
              disabled={ocupado || carregando || nomePagador.trim().length < 3 || cpfCnpj.replace(/\D/g, '').length < 11}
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
