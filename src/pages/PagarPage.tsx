import { useEffect, useState, type FormEvent } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { CheckCircle2, Loader2, ShieldCheck } from 'lucide-react'
import { FirebaseError } from 'firebase/app'
import { AuthLayout } from '@/pages/auth/AuthLayout'
import { Campo } from '@/components/ui/Campo'
import { Button } from '@/components/ui/Button'
import { pagarPorPedidoFn, verPedidoFn } from '@/components/assinatura/situacao'

type Estado = { tipo: 'carregando' } | { tipo: 'erro'; texto: string } | { tipo: 'ok'; loja: string; valor: number; lojas: number; ativa: boolean }

function mensagem(e: unknown, padrao: string): string {
  if (e instanceof FirebaseError && e.message && !/internal/i.test(e.code)) return e.message
  return padrao
}

/**
 * Página pública do link "pedir pra quem paga" (/pagar/{token}). Quem cuida do
 * pagamento abre sem login, informa nome e CPF/CNPJ (o Asaas exige) e vai pra
 * fatura, onde escolhe Pix, boleto ou cartão. Ao pagar, o painel da loja libera
 * sozinho pelo webhook do Asaas.
 */
export function PagarPage() {
  const { token = '' } = useParams<{ token: string }>()
  const [busca] = useSearchParams()
  const voltouPago = busca.get('ok') === '1'
  const [estado, setEstado] = useState<Estado>({ tipo: 'carregando' })
  const [nome, setNome] = useState('')
  const [cpfCnpj, setCpfCnpj] = useState('')
  const [email, setEmail] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  useEffect(() => {
    verPedidoFn({ token })
      .then(({ data }) => setEstado({ tipo: 'ok', ...data }))
      .catch((e) => setEstado({ tipo: 'erro', texto: mensagem(e, 'Não encontramos este link.') }))
  }, [token])

  async function pagar(ev: FormEvent) {
    ev.preventDefault()
    setErro(null)
    setEnviando(true)
    try {
      const { data } = await pagarPorPedidoFn({ token, nome: nome.trim(), cpfCnpj, email: email.trim() || undefined })
      window.location.href = data.url
    } catch (e) {
      setErro(mensagem(e, 'Não abriu o pagamento. Tente de novo em instantes.'))
      setEnviando(false)
    }
  }

  return (
    <AuthLayout>
      {estado.tipo === 'carregando' && (
        <div className="flex justify-center py-10 text-mar"><Loader2 className="animate-spin" /></div>
      )}

      {estado.tipo === 'erro' && (
        <div className="flex flex-col gap-2">
          <h1 className="text-tinta" style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em' }}>Ops, link indisponível</h1>
          <p className="text-sm text-tinta-2">{estado.texto}</p>
        </div>
      )}

      {estado.tipo === 'ok' && (estado.ativa || voltouPago) && (
        <div className="flex flex-col items-start gap-3">
          <CheckCircle2 size={32} className="text-mata" />
          <h1 className="text-tinta" style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em' }}>
            {estado.ativa ? 'Tudo certo, plano ativo!' : 'Obrigado!'}
          </h1>
          <p className="text-sm text-tinta-2">
            {estado.ativa
              ? `O Tá no Caixa de ${estado.loja} já está liberado.`
              : `Assim que o Asaas confirmar o pagamento, o Tá no Caixa de ${estado.loja} libera sozinho. Com Pix é na hora; boleto pode levar até 3 dias úteis.`}
          </p>
        </div>
      )}

      {estado.tipo === 'ok' && !estado.ativa && !voltouPago && (
        <form onSubmit={pagar} className="flex flex-col gap-4">
          <div>
            <h1 className="text-tinta" style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em' }}>
              Ativar o Tá no Caixa de {estado.loja}
            </h1>
            <p className="mt-1.5 text-sm text-tinta-2">
              Os números da loja estão guardados. Falta só ativar o plano:{' '}
              <b className="text-tinta">R$ {estado.valor}/mês</b>
              {estado.lojas > 1 ? ` (${estado.lojas} lojas)` : ''}.
            </p>
          </div>
          <Campo rotulo="Nome de quem paga" value={nome} onChange={(e) => setNome(e.target.value)} autoComplete="name" />
          <Campo rotulo="CPF ou CNPJ" value={cpfCnpj} onChange={(e) => setCpfCnpj(e.target.value)} inputMode="numeric" />
          <Campo rotulo="E-mail para a fatura (opcional)" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          {erro && <p className="text-sm font-semibold text-telha-alerta">{erro}</p>}
          <Button
            type="submit"
            variante="lancar"
            bloco
            className="py-3"
            disabled={enviando || nome.trim().length < 3 || cpfCnpj.replace(/\D/g, '').length < 11}
          >
            {enviando ? 'Abrindo pagamento…' : 'Ir para o pagamento'}
          </Button>
          <p className="flex items-center justify-center gap-1.5 text-xs text-tinta-4">
            <ShieldCheck size={13} /> Pix, boleto ou cartão, pelo Asaas
          </p>
        </form>
      )}
    </AuthLayout>
  )
}
