/* Copia cada usuário novo para o CRM do WiseFunnel (formulário "Tá no Caixa – Users").
 * O documento users/{uid} nasce no fim do cadastro, já com nome e e-mail (ver boasVindasTrigger.ts).
 * Melhor esforço: se o CRM falhar, só registra no log; o cadastro não depende disto.
 * Segredo: firebase functions:secrets:set WISEFUNNEL_WEBHOOK_SECRET */
import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import { defineSecret } from 'firebase-functions/params'
import { enviarUsuarioAoCrm } from './crm'

const WISEFUNNEL_WEBHOOK_SECRET = defineSecret('WISEFUNNEL_WEBHOOK_SECRET')

export const crmUsuario = onDocumentCreated(
  { document: 'users/{uid}', secrets: [WISEFUNNEL_WEBHOOK_SECRET] },
  async (event) => {
    const r = await enviarUsuarioAoCrm(event.data?.data(), WISEFUNNEL_WEBHOOK_SECRET.value())
    console.log(`crm ${event.params.uid}: ${r}`)
  },
)
