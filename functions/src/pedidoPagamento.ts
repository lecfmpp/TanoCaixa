/* ------------------------------------------------------------------ *
 * "Pedir pra quem paga": quem está usando o Tá no Caixa (dono, gerente,
 * caixa…) manda o link de pagamento da assinatura pro responsável, por
 * WhatsApp ou e-mail. Regras puras (sem Firebase, sem Asaas, sem rede),
 * pra testar sem nada ligado. O tom é leve: nada de "cobrança".
 * ------------------------------------------------------------------ */

export type Canal = 'whatsapp' | 'email'

/** Quantos pedidos uma loja pode mandar por hora (evita usar o envio como spam). */
export const LIMITE_POR_HORA = 6

/**
 * WhatsApp brasileiro → só dígitos com DDI 55 (formato do wa.me). Aceita
 * "(11) 98888-7777", "11988887777", "+55 11 98888-7777". Devolve null se
 * não parecer um celular/fixo do Brasil (10 ou 11 dígitos depois do 55).
 */
export function normalizarWhatsapp(entrada: string | undefined): string | null {
  let d = (entrada ?? '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2)
  if (d.length !== 10 && d.length !== 11) return null
  if (d[0] === '0') return null // DDD não começa com 0
  return `55${d}`
}

export function emailValido(e: string | undefined): boolean {
  const s = (e ?? '').trim()
  return s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)
}

/** Janela de 1h: devolve os envios ainda dentro dela e se cabe mais um. */
export function cabeMaisUm(envios: number[], agora: number): { cabe: boolean; recentes: number[] } {
  const recentes = envios.filter((t) => agora - t < 3_600_000)
  return { cabe: recentes.length < LIMITE_POR_HORA, recentes }
}

function primeiro(nome: string | undefined): string {
  return (nome ?? '').trim().split(/\s+/)[0] ?? ''
}

/** Texto da mensagem (WhatsApp e corpo do e-mail em texto). */
export function textoDoPedido(p: { quem?: string; loja?: string; url: string }): string {
  const quem = primeiro(p.quem)
  const loja = (p.loja ?? '').trim() || 'a loja'
  return [
    `Oi! ${quem ? `Aqui é ${quem}, ` : ''}tudo bem?`,
    '',
    `O período de teste do Tá no Caixa de ${loja} terminou. Tá tudo certo e os números estão guardados, nada se perdeu.`,
    '',
    'Pra gente continuar usando, falta só ativar o plano por este link (Pix, boleto ou cartão):',
    p.url,
    '',
    'Valeu! 🙌',
  ].join('\n')
}

function escapaHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

export function emailDoPedido(p: { quem?: string; loja?: string; url: string }): { assunto: string; html: string; text: string } {
  const quem = primeiro(p.quem)
  const loja = (p.loja ?? '').trim() || 'a loja'
  const assunto = `Tá no Caixa de ${loja}: falta só ativar o plano`
  const text = textoDoPedido(p)
  const paragrafos = [
    `Oi! ${quem ? `Aqui é ${quem}, ` : ''}tudo bem?`,
    `O período de teste do Tá no Caixa de ${loja} terminou. Tá tudo certo e os números estão guardados, nada se perdeu.`,
    'Pra gente continuar usando, falta só ativar o plano pelo botão abaixo. Dá pra pagar com Pix, boleto ou cartão, pelo Asaas.',
  ]
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1d2b2a;max-width:520px">` +
    paragrafos.map((l) => `<p>${escapaHtml(l)}</p>`).join('') +
    `<p><a href="${escapaHtml(p.url)}" style="display:inline-block;background:#2E5F73;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold">Ativar o plano</a></p>` +
    `<p style="font-size:13px;color:#5b6b6a">O link vale por 7 dias. Se expirar, é só pedir outro pelo Tá no Caixa.</p>` +
    `<p>Valeu!</p></div>`
  return { assunto, html, text }
}
