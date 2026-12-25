import { Suspense, useEffect, useState } from 'react'
import { Outlet, useSearchParams } from 'react-router-dom'
import { Menu, X } from 'lucide-react'
import { Sidebar } from './Sidebar'
import { AbasDeLojas } from './AbasDeLojas'
import { BarraTeste } from '@/components/assinatura/BarraTeste'
import { TravaAssinatura } from '@/components/assinatura/TravaAssinatura'
import { Logo } from '@/components/ui/Logo'
import { cn } from '@/lib/cn'
import { useLojasAcessiveis, usePlanoContas, useTenant } from '@/data/hooks'
import { definirLojaAtiva } from '@/data/lojaAtiva'
import { useAuth } from '@/auth/AuthContext'
import { useVigiaAcesso } from '@/auth/vigiaAcesso'
import { useMesRef } from '@/ui/periodo'
import { useUI, type TipoGaveta } from '@/ui/UIProvider'

/** Gavetas que um link de lembrete (?acao=…) pode abrir direto. */
const ACOES_POR_LINK: TipoGaveta[] = ['despesa', 'compra', 'produto', 'estoque', 'fechamento']

/**
 * Estrutura do painel: barra lateral fixa (>1100px) + conteúdo com scroll.
 * Abaixo de 1100px a barra vira gaveta acionada pelo topo.
 * (O modo "só ícones" 700–1100 fica pra Fase 8 — acabamento responsivo.)
 */
export function AppShell() {
  // Carrega o plano de contas da loja antes de qualquer tela renderizar: é ele
  // que diz quais contas existem no DRE, nos filtros e nas gavetas.
  usePlanoContas()
  // Perdeu o acesso à loja aberta ou o papel mudou → desloga explicando o motivo.
  useVigiaAcesso()
  const [gaveta, setGaveta] = useState(false)
  // Trocar o mês refaz a página inteira: os números leem o mês na hora de renderizar.
  const mes = useMesRef()

  // Link do lembrete de WhatsApp: /painel/compras?acao=compra abre a tela com a gaveta já aberta.
  const { abrirGaveta } = useUI()
  const [busca, setBusca] = useSearchParams()
  const acao = busca.get('acao')
  useEffect(() => {
    if (!acao) return
    if ((ACOES_POR_LINK as string[]).includes(acao)) abrirGaveta(acao as TipoGaveta)
    const resto = new URLSearchParams(busca)
    resto.delete('acao')
    setBusca(resto, { replace: true })
  }, [acao, abrirGaveta, busca, setBusca])

  // Link de e-mail com ?loja={id}: abre o painel daquela loja (só se a pessoa tem acesso a ela).
  const { sessao } = useAuth()
  const tenant = useTenant()
  const acessiveis = useLojasAcessiveis()
  const lojaDoLink = busca.get('loja')
  useEffect(() => {
    if (!sessao || sessao.demo || !lojaDoLink || lojaDoLink === tenant) return
    if (lojaDoLink !== sessao.tenantId && !acessiveis.some((l) => l.restauranteId === lojaDoLink)) return
    definirLojaAtiva(lojaDoLink === sessao.tenantId ? null : lojaDoLink)
  }, [sessao, lojaDoLink, tenant, acessiveis])

  return (
    <div className="flex h-dvh overflow-hidden bg-fundo-app">
      {/* Teste acabou e a loja não assinou: trava o painel com o modal de ativar o plano */}
      <TravaAssinatura />
      {/* Sidebar fixa no desktop */}
      <div className="hidden tab:block">
        <Sidebar />
      </div>

      {/* Gaveta no mobile/tablet */}
      {gaveta && (
        <div className="fixed inset-0 z-50 tab:hidden">
          <div
            className="absolute inset-0 bg-noite/50"
            onClick={() => setGaveta(false)}
          />
          <div className="absolute left-0 top-0 h-full shadow-gaveta">
            <Sidebar aoNavegar={() => setGaveta(false)} />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Aviso do teste grátis pro dono, acima de tudo */}
        <BarraTeste />

        {/* Topo só no mobile/tablet */}
        <header className="flex items-center justify-between border-b border-divisoria bg-superficie px-4 py-3 tab:hidden">
          <Logo tom="escuro" tamanho={20} href="/painel" />
          <button
            onClick={() => setGaveta((v) => !v)}
            className="grid h-9 w-9 place-items-center rounded-botao text-tinta-2 hover:bg-preenchimento"
            aria-label="Abrir menu"
          >
            {gaveta ? <X size={20} /> : <Menu size={20} />}
          </button>
        </header>

        {/* Topo no desktop: as lojas que a pessoa pode abrir, uma aba cada */}
        <AbasDeLojas />

        <main className={cn('scroll-fina flex-1 overflow-y-auto', 'px-5 py-5 tab:px-7 tab:py-6')}>
          <div className="mx-auto max-w-[1180px]">
            <Suspense fallback={null}><Outlet key={mes} /></Suspense>
          </div>
        </main>
      </div>
    </div>
  )
}
