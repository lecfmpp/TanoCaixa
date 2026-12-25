/* Envio de um usuário ao CRM do WiseFunnel. Sem Firebase aqui, para poder testar. Nunca lança erro. */
const URL_CRM =
  'https://iwvlmpgeodctctmaacja.supabase.co/functions/v1/external-lead-webhook?funnel_id=199f912d-63af-436f-8bb6-df8a3f32c51c'

const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export async function enviarUsuarioAoCrm(
  dados: Record<string, unknown> | undefined,
  segredo: string,
): Promise<'enviado' | 'sem_email' | 'falhou'> {
  const email = texto(dados?.email).toLowerCase()
  if (!email) return 'sem_email'
  const lead: Record<string, string> = {
    name: texto(dados?.nome) || email,
    email,
    Entrada: dados?.acessos ? 'Convite de equipe' : 'Cadastro próprio',
  }
  const telefone = texto(dados?.celularWhatsapp)
  if (telefone) lead.phone = telefone
  try {
    const res = await fetch(URL_CRM, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wisefunnel-secret': segredo },
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return 'enviado'
  } catch (e) {
    console.error('crm falhou:', (e as Error)?.message ?? e)
    return 'falhou'
  }
}
