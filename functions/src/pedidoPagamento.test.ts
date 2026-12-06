import test from 'node:test'
import assert from 'node:assert/strict'
import { cabeMaisUm, emailDoPedido, emailValido, LIMITE_POR_HORA, normalizarWhatsapp, textoDoPedido } from './pedidoPagamento'

test('WhatsApp do Brasil vira 55 + DDD + número', () => {
  assert.equal(normalizarWhatsapp('(11) 98888-7777'), '5511988887777')
  assert.equal(normalizarWhatsapp('+55 11 98888-7777'), '5511988887777')
  assert.equal(normalizarWhatsapp('5511988887777'), '5511988887777')
  assert.equal(normalizarWhatsapp('11 3333-4444'), '551133334444')
  assert.equal(normalizarWhatsapp('0055 21 99999-0000'), '5521999990000')
  assert.equal(normalizarWhatsapp('98888-7777'), null) // sem DDD
  assert.equal(normalizarWhatsapp('011988887777'), null)
  assert.equal(normalizarWhatsapp(''), null)
  assert.equal(normalizarWhatsapp(undefined), null)
})

test('e-mail', () => {
  assert.ok(emailValido('ana@loja.com.br'))
  assert.ok(!emailValido('ana@loja'))
  assert.ok(!emailValido('ana loja@x.com'))
  assert.ok(!emailValido(''))
})

test('limite por hora', () => {
  const agora = 10_000_000
  const cheio = Array.from({ length: LIMITE_POR_HORA }, (_, i) => agora - i * 1000)
  assert.equal(cabeMaisUm(cheio, agora).cabe, false)
  const velhos = cheio.map((t) => t - 3_600_000)
  const r = cabeMaisUm(velhos, agora)
  assert.equal(r.cabe, true)
  assert.equal(r.recentes.length, 0)
})

test('mensagem leve, com link, sem cara de cobrança', () => {
  const t = textoDoPedido({ quem: 'Ana Souza', loja: 'Kebab Store', url: 'https://checkout.stripe.com/x' })
  assert.match(t, /Aqui é Ana,/)
  assert.match(t, /Kebab Store/)
  assert.match(t, /números estão guardados/)
  assert.match(t, /https:\/\/checkout\.stripe\.com\/x/)
  assert.doesNotMatch(t, /cobran|d[ée]bito|atras/i)
  const e = emailDoPedido({ loja: '<b>X</b>', url: 'https://checkout.stripe.com/x?a=1&b=2' })
  assert.doesNotMatch(e.html, /<b>X<\/b>/) // escapado
  assert.match(e.html, /a=1&amp;b=2/)
})
