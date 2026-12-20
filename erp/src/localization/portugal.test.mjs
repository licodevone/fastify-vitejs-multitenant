import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatPortugueseVatId,
  isValidPortugueseNif,
  normalizePortugueseNif,
} from './portugal.mjs';

test('normaliza a forma nacional e a entrada com prefixo PT', () => {
  assert.equal(normalizePortugueseNif('500000018'), '500000018');
  assert.equal(normalizePortugueseNif('  pt 500000018  '), '500000018');
  assert.equal(normalizePortugueseNif('PT500000018'), '500000018');
  assert.equal(normalizePortugueseNif('500000019'), '500000019');
});

test('valida o dígito de controlo, incluindo os dois restos que produzem zero', () => {
  assert.equal(isValidPortugueseNif('500000018'), true);
  assert.equal(isValidPortugueseNif('500000019'), false);
  assert.equal(isValidPortugueseNif('500000000'), true);
  assert.equal(isValidPortugueseNif('500000050'), true);
  assert.equal(isValidPortugueseNif('pt 300000006'), true);
  assert.equal(isValidPortugueseNif('700000003'), true);
});

test('rejeita entradas com país diferente, máscara irregular ou tipo incorreto', () => {
  for (const value of [500000018, null, undefined, '', '000000000', 'PT50000018',
    'ES500000018', 'PT  500000018', '500.000.018', '5000000189', '５00000018',
    'PT\n500000018', '500000018\nES']) {
    assert.equal(normalizePortugueseNif(value), null, String(value));
    assert.equal(isValidPortugueseNif(value), false, String(value));
  }
});

test('formata o identificador estrutural com prefixo de IVA de Portugal', () => {
  assert.equal(formatPortugueseVatId('  pt 500000018 '), 'PT500000018');
  assert.equal(formatPortugueseVatId('500000019'), null);
});
