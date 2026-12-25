import { test } from 'node:test'
import assert from 'node:assert/strict'
import { enviarUsuarioAoCrm } from './crm'

test('envia nome, e-mail e telefone, com o segredo no cabeçalho', async () => {
  let pedido: { url: string; init: RequestInit } | undefined
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    pedido = { url, init }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  assert.equal(await enviarUsuarioAoCrm({ nome: 'Ana', email: 'Ana@Example.com', celularWhatsapp: '11 9' }, 's3'), 'enviado')
  assert.deepEqual(JSON.parse(String(pedido?.init.body)), { name: 'Ana', email: 'ana@example.com', Entrada: 'Cadastro próprio', phone: '11 9' })
  assert.equal((pedido?.init.headers as Record<string, string>)['x-wisefunnel-secret'], 's3')
  assert.ok(!pedido?.url.includes('s3'))
})

test('sem e-mail não envia; falha não lança erro', async () => {
  globalThis.fetch = (async () => { throw new Error('rede') }) as unknown as typeof fetch
  assert.equal(await enviarUsuarioAoCrm({ nome: 'Ana' }, 's'), 'sem_email')
  assert.equal(await enviarUsuarioAoCrm({ email: 'a@example.com' }, 's'), 'falhou')
})
