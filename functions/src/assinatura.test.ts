import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acessoDaConta,
  eventoEhMaisNovo,
  fimDoTeste,
  fimDoTesteDaConta,
  itensDaAssinatura,
  situacaoDoPainel,
  totalMensalCentavos,
  urlSegura,
  FIM_DO_TESTE,
  situacaoPeloEventoAsaas, eventoAsaasEm, baseUrlAsaas, tokenConfere, cpfCnpjValido, primeiroVencimento,
} from './assinatura'

test('URLs de retorno: só o nosso site; qualquer outra coisa cai no padrão', () => {
  const padrao = 'https://tanocaixa.web.app/painel/assinatura'
  assert.equal(urlSegura('https://tanocaixa.com/painel?assinatura=ok', padrao), 'https://tanocaixa.com/painel?assinatura=ok')
  assert.equal(urlSegura('https://tanocaixa.web.app/painel/assinatura', padrao), 'https://tanocaixa.web.app/painel/assinatura')
  assert.equal(urlSegura('https://evil.com/phishing', padrao), padrao)
  assert.equal(urlSegura('https://tanocaixa.com.evil.com/x', padrao), padrao)
  assert.equal(urlSegura('javascript:alert(1)', padrao), padrao)
  assert.equal(urlSegura('não é url', padrao), padrao)
  assert.equal(urlSegura(undefined, padrao), padrao)
})

test('evento antigo não sobrescreve o mais novo', () => {
  assert.equal(eventoEhMaisNovo(100, undefined), true)
  assert.equal(eventoEhMaisNovo(200, 100), true)
  assert.equal(eventoEhMaisNovo(100, 100), true)
  assert.equal(eventoEhMaisNovo(50, 100), false)
})

test('teste grátis: conta os dias que faltam e bloqueia quando acaba', () => {
  const inicio = new Date('2026-10-01T12:00:00Z')
  const ate = fimDoTeste(inicio)
  assert.equal(ate, '2026-10-15T12:00:00.000Z')
  assert.deepEqual(acessoDaConta(undefined, ate, inicio), { acesso: 'teste', diasRestantes: 14 })
  assert.deepEqual(acessoDaConta(null, ate, new Date('2026-10-15T11:00:00Z')), { acesso: 'teste', diasRestantes: 1 })
  assert.deepEqual(acessoDaConta('pendente', ate, new Date('2026-10-15T12:00:00Z')), { acesso: 'bloqueada', diasRestantes: 0 })
  assert.deepEqual(acessoDaConta('cancelada', ate, new Date('2026-11-01T00:00:00Z')), { acesso: 'bloqueada', diasRestantes: 0 })
  assert.deepEqual(acessoDaConta(undefined, undefined, inicio), { acesso: 'bloqueada', diasRestantes: 0 })
})

test('assinatura ativa libera mesmo depois do teste; pagamento falho segue liberado com aviso', () => {
  const depois = new Date('2027-01-01T00:00:00Z')
  assert.equal(acessoDaConta('ativa', '2026-10-15T12:00:00.000Z', depois).acesso, 'ativa')
  assert.equal(acessoDaConta('pagamento_falhou', '2026-10-15T12:00:00.000Z', depois).acesso, 'pagamento_falhou')
})

test('Pro cobre 1 loja; Expansão só entra a partir da segunda', () => {
  assert.deepEqual(itensDaAssinatura(1), { pro: 1, expansao: 0 })
  assert.deepEqual(itensDaAssinatura(3), { pro: 1, expansao: 2 })
  assert.deepEqual(itensDaAssinatura(0), { pro: 1, expansao: 0 })
  assert.deepEqual(itensDaAssinatura(999), { pro: 1, expansao: 49 })
  assert.equal(totalMensalCentavos(1), 14900)
  assert.equal(totalMensalCentavos(3), 14900 + 2 * 7900)
})

test('teste grátis vai até 25/11 (Brasília) pra todo mundo; teste mais longo fica', () => {
  assert.equal(fimDoTesteDaConta(undefined), FIM_DO_TESTE)
  assert.equal(fimDoTesteDaConta('2026-11-12T05:12:41.139Z'), FIM_DO_TESTE)
  assert.equal(fimDoTesteDaConta('lixo'), FIM_DO_TESTE)
  assert.equal(fimDoTesteDaConta('2026-12-04T10:00:00.000Z'), '2026-12-04T10:00:00.000Z')
  // 25/11 23:59 em Brasília ainda é dia 25
  assert.equal(new Date(FIM_DO_TESTE).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }), '25/11/2026')
})

test('situação da barra: ativa some, pagamento falhou avisa, teste conta os dias', () => {
  const agora = new Date('2026-11-06T15:00:00.000Z')
  assert.deepEqual(situacaoDoPainel('ativa', FIM_DO_TESTE, agora), { situacao: 'ativa', diasRestantes: 0 })
  assert.deepEqual(situacaoDoPainel('pagamento_falhou', FIM_DO_TESTE, agora), { situacao: 'pagamento_falhou', diasRestantes: 0 })
  assert.deepEqual(situacaoDoPainel('teste', FIM_DO_TESTE, agora), { situacao: 'teste', diasRestantes: 20 })
  assert.deepEqual(situacaoDoPainel(undefined, FIM_DO_TESTE, agora), { situacao: 'teste', diasRestantes: 20 })
  assert.deepEqual(situacaoDoPainel('cancelada', FIM_DO_TESTE, new Date('2026-11-27T00:00:00.000Z')), { situacao: 'teste_acabou', diasRestantes: 0 })
})

test('Asaas: pagamento libera, atraso/estorno avisa, remoção cancela, o resto não muda nada', () => {
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_CONFIRMED'), 'ativa')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_RECEIVED'), 'ativa')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_OVERDUE'), 'pagamento_falhou')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_CREDIT_CARD_CAPTURE_REFUSED'), 'pagamento_falhou')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_REFUNDED'), 'pagamento_falhou')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_CHARGEBACK_REQUESTED'), 'pagamento_falhou')
  assert.equal(situacaoPeloEventoAsaas('SUBSCRIPTION_DELETED'), 'cancelada')
  assert.equal(situacaoPeloEventoAsaas('SUBSCRIPTION_INACTIVATED'), 'cancelada')
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_CREATED'), null)
  assert.equal(situacaoPeloEventoAsaas('PAYMENT_CHECKOUT_VIEWED'), null)
  assert.equal(situacaoPeloEventoAsaas('EVENTO_NOVO_QUE_NAO_CONHECEMOS'), null)
  assert.equal(situacaoPeloEventoAsaas(undefined), null)
})

test('Asaas: data do evento é horário de Brasília; inválida vira "agora"', () => {
  assert.equal(eventoAsaasEm('2024-06-12 16:45:03'), Date.parse('2024-06-12T19:45:03.000Z'))
  assert.equal(eventoAsaasEm('lixo', 123), 123)
  assert.equal(eventoAsaasEm(undefined, 456), 456)
  assert.ok(eventoAsaasEm('2024-06-12 16:45:04') > eventoAsaasEm('2024-06-12 16:45:03'))
})

test('Asaas: chave de sandbox usa o sandbox; o resto vai para produção', () => {
  assert.equal(baseUrlAsaas('$aact_hmlg_abc'), 'https://api-sandbox.asaas.com/v3')
  assert.equal(baseUrlAsaas('  $aact_hmlg_abc\n'), 'https://api-sandbox.asaas.com/v3')
  assert.equal(baseUrlAsaas('$aact_prod_abc'), 'https://api.asaas.com/v3')
})

test('Asaas: token do webhook só confere se for idêntico', () => {
  assert.equal(tokenConfere('abc123', 'abc123'), true)
  assert.equal(tokenConfere('abc124', 'abc123'), false)
  assert.equal(tokenConfere('abc12', 'abc123'), false)
  assert.equal(tokenConfere(undefined, 'abc123'), false)
  assert.equal(tokenConfere('', ''), false)
})

test('CPF/CNPJ: confere dígitos verificadores, aceita pontuação, rejeita repetidos', () => {
  assert.equal(cpfCnpjValido('529.982.247-25'), true)
  assert.equal(cpfCnpjValido('52998224725'), true)
  assert.equal(cpfCnpjValido('52998224726'), false)
  assert.equal(cpfCnpjValido('111.111.111-11'), false)
  assert.equal(cpfCnpjValido('11.222.333/0001-81'), true)
  assert.equal(cpfCnpjValido('11.222.333/0001-82'), false)
  assert.equal(cpfCnpjValido('123'), false)
  assert.equal(cpfCnpjValido(undefined), false)
})

test('1º vencimento: fim do teste se ainda não passou; hoje (Brasília) se já passou', () => {
  assert.equal(primeiroVencimento(FIM_DO_TESTE, new Date('2026-11-01T12:00:00Z')), '2026-11-25') // 02:59Z do dia 26 = 23:59 do dia 25 em Brasília
  assert.equal(primeiroVencimento(FIM_DO_TESTE, new Date('2026-12-15T12:00:00Z')), '2026-12-15')
  assert.equal(primeiroVencimento(FIM_DO_TESTE, new Date('2026-12-16T01:00:00Z')), '2026-12-15') // ainda é dia 15 à noite em Brasília
})
