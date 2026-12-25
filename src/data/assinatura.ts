/* ------------------------------------------------------------------ *
 * Convite do gestor de cada loja (Cloud Function `convidarGestor`).
 * A assinatura e o teste grátis moram em ./planos e
 * components/assinatura/situacao.ts.
 * ------------------------------------------------------------------ */

import { httpsCallable } from 'firebase/functions'
import { functions } from '@/lib/firebase'

const convidarGestorFn = httpsCallable<{ restauranteId: string; email: string }, { url: string; enviado: boolean }>(
  functions,
  'convidarGestor',
)

/** Cadastra o gestor da loja: o convite vai pro e-mail e só ele aceita. */
export async function convidarGestor(restauranteId: string, email: string) {
  return (await convidarGestorFn({ restauranteId, email: email.trim().toLowerCase() })).data
}

export const emailValido = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim())
