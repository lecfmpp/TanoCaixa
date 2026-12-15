/**
 * Chave de teste do Asaas (convive com o Stripe até validarmos). `?asaas=1` liga e
 * fica lembrado neste navegador (assim vale ao navegar pelo painel); `?asaas=0` desliga.
 */
const CHAVE = 'tnc_asaas_teste'

export function asaasEmTeste(): boolean {
  try {
    const q = new URLSearchParams(window.location.search).get('asaas')
    if (q === '1') localStorage.setItem(CHAVE, '1')
    else if (q === '0') localStorage.removeItem(CHAVE)
    return localStorage.getItem(CHAVE) === '1'
  } catch {
    return false
  }
}
