import { useEffect, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { CreditCard, Loader2, Mail, MessageCircle, RefreshCw, ShieldCheck, Smile } from 'lucide-react'
import { FirebaseError } from 'firebase/app'
import { cn } from '@/lib/cn'
import { useAuth } from '@/auth/AuthContext'
import { useTenant } from '@/data/hooks'
import { PRECO_LOJA } from '@/data/preco'
import { useUI } from '@/ui/UIProvider'
import { checkoutFn, pedirPagamentoFn, useSituacaoAssinatura, useVoltouDoPagamento } from './situacao'

type Canal = 'whatsapp' | 'email'

/** Quanto tempo esperar o webhook do Stripe depois do checkout antes de voltar a mostrar a trava. */
const ESPERA_CONFIRMACAO_MS = 90_000

/** "(11) 98888-7777" enquanto digita. */
function mascaraWhatsapp(v: string): string {
  const d = v.replace(/\D/g, '').slice(0, 11)
  if (d.length <= 2) return d
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
}

function mensagemDoErro(e: unknown): string {
  if (e instanceof FirebaseError && e.message && !/internal/i.test(e.code)) return e.message
  return 'Não deu certo agora. Tente de novo em instantes.'
}

/**
 * Trava do painel quando o teste grátis acabou e a loja ainda não assinou.
 * Tom leve, sem cobrança: os números estão guardados, falta só ativar o plano.
 * Quem pode pagar (dono/gestão) abre o checkout; qualquer pessoa da loja pode
 * mandar o link pro responsável por WhatsApp ou e-mail. Some sozinha assim
 * que o webhook do Stripe marca a assinatura como ativa.
 */
export function TravaAssinatura() {
  const { sessao, sair } = useAuth()
  const tenant = useTenant()
  const { adicionarToast } = useUI()
  const q = useSituacaoAssinatura()
  const voltou = useVoltouDoPagamento()
  const [busca, setBusca] = useSearchParams()

  const [abrindo, setAbrindo] = useState(false)
  const [canal, setCanal] = useState<Canal>('whatsapp')
  const [whats, setWhats] = useState('')
  const [email, setEmail] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [enviadoPara, setEnviadoPara] = useState<string | null>(null)
  const [linkWhats, setLinkWhats] = useState<string | null>(null)
  const [esperaAcabou, setEsperaAcabou] = useState(false)

  const s = q.data
  const ativa = s?.situacao === 'ativa'

  // Voltou do checkout: dá um tempo pro webhook; liberou → avisa e limpa a URL.
  useEffect(() => {
    if (!voltou) return
    if (ativa) {
      adicionarToast({ tipo: 'sucesso', titulo: 'Plano ativo!', texto: 'Obrigado. Bora pros números.' })
      const resto = new URLSearchParams(busca)
      resto.delete('assinatura')
      setBusca(resto, { replace: true })
      return
    }
    const t = setTimeout(() => setEsperaAcabou(true), ESPERA_CONFIRMACAO_MS)
    return () => clearTimeout(t)
  }, [voltou, ativa, adicionarToast, busca, setBusca])

  if (!sessao || sessao.demo || !s || s.situacao !== 'teste_acabou') return null

  const confirmando = voltou && !esperaAcabou
  const podePagar = s.podePagar ?? s.ehDono

  async function pagar() {
    if (!sessao) return
    setAbrindo(true)
    try {
      const { data } = await checkoutFn({
        restauranteId: tenant,
        lojas: 1,
        email: sessao.usuario.email,
        sucessoUrl: `${window.location.origin}/painel?assinatura=ok`,
        cancelUrl: `${window.location.origin}/painel`,
      })
      if (!data.url) throw new Error('checkout sem URL')
      window.location.href = data.url
    } catch (e) {
      console.error('checkout:', e)
      adicionarToast({ tipo: 'erro', titulo: 'Não abriu o pagamento', texto: 'Tente de novo em instantes.' })
      setAbrindo(false)
    }
  }

  async function enviar(ev: FormEvent) {
    ev.preventDefault()
    setErro(null)
    const destino = canal === 'whatsapp' ? whats : email.trim()
    if (canal === 'whatsapp' && destino.replace(/\D/g, '').length < 10) {
      setErro('Coloque o WhatsApp com DDD.')
      return
    }
    if (canal === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(destino)) {
      setErro('Confira o e-mail digitado.')
      return
    }
    // Abre a aba já no clique (depois do await o navegador bloquearia o pop-up).
    const aba = canal === 'whatsapp' ? window.open('', '_blank') : null
    setEnviando(true)
    try {
      const { data } = await pedirPagamentoFn({ restauranteId: tenant, canal, destino })
      if (canal === 'whatsapp' && data.waUrl) {
        if (aba) aba.location.href = data.waUrl
        setLinkWhats(data.waUrl)
      } else {
        aba?.close()
      }
      setEnviadoPara(destino)
    } catch (e) {
      aba?.close()
      setErro(mensagemDoErro(e))
    } finally {
      setEnviando(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center overflow-y-auto bg-noite/60 p-4 backdrop-blur-[2px] cel:items-center">
      <div
        role="dialog"
        aria-modal
        aria-labelledby="trava-titulo"
        className="w-full max-w-[460px] overflow-hidden rounded-cartao-g bg-superficie shadow-modal"
      >
        <div className="h-1.5 w-full bg-mata" />
        <div className="p-6">
          {confirmando ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center">
              <Loader2 size={28} className="animate-spin text-mar" />
              <h2 id="trava-titulo" className="text-tinta" style={{ fontSize: 20, fontWeight: 800, letterSpacing: '-0.02em' }}>
                Confirmando seu pagamento…
              </h2>
              <p className="pretty text-sm text-tinta-2">Leva só alguns segundos. O painel libera sozinho assim que o Stripe avisar.</p>
            </div>
          ) : (
            <>
              <span className="grid h-11 w-11 place-items-center rounded-full bg-mata/10 text-mata">
                <Smile size={22} />
              </span>
              <h2 id="trava-titulo" className="mt-3 text-tinta" style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>
                Tá tudo tranquilo por aqui
              </h2>
              <p className="pretty mt-2 text-sm text-tinta-2">
                O período de teste terminou, e seus números estão guardados, do jeitinho que você deixou.
                Pra continuar usando o Tá no Caixa, é só ativar o plano.
              </p>

              {podePagar && (
                <>
                  <button
                    onClick={pagar}
                    disabled={abrindo}
                    className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-botao bg-telhado px-4 py-3 text-sm font-bold text-creme shadow-telhado transition hover:brightness-95 disabled:opacity-60"
                  >
                    {abrindo ? <Loader2 size={16} className="animate-spin" /> : <CreditCard size={16} />}
                    {abrindo ? 'Abrindo pagamento…' : `Ativar o plano · R$ ${PRECO_LOJA}/mês`}
                  </button>
                  <p className="mt-2 flex items-center justify-center gap-1.5 text-xs text-tinta-4">
                    <ShieldCheck size={13} /> Pagamento com cartão, pelo Stripe
                  </p>
                </>
              )}

              <div className="mt-5 rounded-cartao bg-preenchimento/60 p-4">
                <p className="text-sm font-bold text-tinta">
                  {podePagar ? 'Quem cuida do pagamento é outra pessoa?' : 'Peça pra quem cuida do pagamento'}
                </p>
                <p className="mt-0.5 text-xs text-tinta-3">Mande o link pra ela. Quando pagar, o painel libera aqui sozinho.</p>

                {enviadoPara ? (
                  <div className="mt-3 rounded-campo bg-superficie p-3 text-sm text-tinta-2">
                    <b className="text-tinta">Pronto!</b>{' '}
                    {canal === 'whatsapp' ? (
                      <>
                        A mensagem abriu no seu WhatsApp, é só tocar em enviar.{' '}
                        {linkWhats && (
                          <a href={linkWhats} target="_blank" rel="noreferrer" className="font-bold text-mar underline">
                            Não abriu? Toque aqui
                          </a>
                        )}
                      </>
                    ) : (
                      <>Mandamos o link pra {enviadoPara}.</>
                    )}
                    <button
                      onClick={() => { setEnviadoPara(null); setLinkWhats(null) }}
                      className="mt-2 block text-xs font-bold text-tinta-3 underline hover:text-tinta"
                    >
                      Mandar pra outra pessoa
                    </button>
                  </div>
                ) : (
                  <form onSubmit={enviar} className="mt-3 flex flex-col gap-2.5">
                    <div role="tablist" className="inline-flex self-start rounded-botao bg-superficie p-1">
                      {([
                        { id: 'whatsapp', rotulo: 'WhatsApp', Icone: MessageCircle },
                        { id: 'email', rotulo: 'E-mail', Icone: Mail },
                      ] as const).map(({ id, rotulo, Icone }) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={canal === id}
                          onClick={() => { setCanal(id); setErro(null) }}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-sm font-bold transition',
                            canal === id ? 'bg-mar text-creme' : 'text-tinta-3 hover:text-tinta',
                          )}
                        >
                          <Icone size={14} /> {rotulo}
                        </button>
                      ))}
                    </div>
                    {canal === 'whatsapp' ? (
                      <input
                        type="tel"
                        inputMode="tel"
                        autoComplete="tel"
                        placeholder="WhatsApp do responsável, com DDD"
                        aria-label="WhatsApp do responsável pelo pagamento"
                        value={whats}
                        onChange={(e) => setWhats(mascaraWhatsapp(e.target.value))}
                        className="rounded-campo border border-[rgba(46,95,115,0.14)] bg-superficie px-3.5 py-2.5 text-sm text-tinta outline-none focus:border-mar focus:ring-2 focus:ring-mar/15"
                      />
                    ) : (
                      <input
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        placeholder="E-mail do responsável"
                        aria-label="E-mail do responsável pelo pagamento"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        className="rounded-campo border border-[rgba(46,95,115,0.14)] bg-superficie px-3.5 py-2.5 text-sm text-tinta outline-none focus:border-mar focus:ring-2 focus:ring-mar/15"
                      />
                    )}
                    {erro && <p className="text-xs font-semibold text-telha-alerta">{erro}</p>}
                    <button
                      type="submit"
                      disabled={enviando}
                      className="inline-flex items-center justify-center gap-2 rounded-botao bg-mar px-4 py-2.5 text-sm font-bold text-creme transition hover:bg-mar-escuro disabled:opacity-60"
                    >
                      {enviando ? <Loader2 size={15} className="animate-spin" /> : canal === 'whatsapp' ? <MessageCircle size={15} /> : <Mail size={15} />}
                      {enviando ? 'Preparando…' : canal === 'whatsapp' ? 'Enviar no WhatsApp' : 'Enviar por e-mail'}
                    </button>
                  </form>
                )}
              </div>
            </>
          )}

          <div className="mt-5 flex items-center justify-between text-xs">
            <button
              onClick={() => q.refetch()}
              disabled={q.isFetching}
              className="inline-flex items-center gap-1.5 font-bold text-tinta-3 hover:text-tinta disabled:opacity-60"
            >
              <RefreshCw size={13} className={cn(q.isFetching && 'animate-spin')} /> Já pagou? Conferir de novo
            </button>
            <button onClick={() => sair()} className="font-bold text-tinta-4 hover:text-tinta">
              Sair
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
