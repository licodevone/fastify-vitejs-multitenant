import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createTaxRule, listTaxRules, reviewTaxRule, simulateTaxRule } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const writer = { id: 'registra', companyId: 'a', role: 'tax_rule_maker' };
const reviewer = { id: 'revisa', companyId: 'a', role: 'tax_rule_checker' };
const scope = { country: 'BR', jurisdiction: 'BR-SP', capability: 'taxDetermination', operation: 'goods', regime: 'synthetic' };
const rule = { ...scope, ruleKey: 'REGRA-ENSAIO', effectiveFrom: '2026-04-01', effectiveUntil: '2026-05-01',
  sourceReference: 'Cenário inteiramente hipotético', rateBasisPoints: 5000 };
const simulation = { ...scope, taxDate: '2026-04-01', baseMinor: '1' };

test('valida escopo, entradas exatas e ambiente de homologação antes de consultar o banco', async () => {
  await assert.rejects(listTaxRules(null, { ...writer, role: 'requester' }), { code: 'TAX_RULE_ACCESS_DENIED' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, environment: 'production' }), { code: 'INVALID_TAX_RULE_INPUT' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, country: 'PT' }), { code: 'INVALID_TAX_RULE_JURISDICTION' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, rateBasisPoints: 0.5 }), { code: 'INVALID_TAX_RULE_RATE' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, effectiveFrom: '2026-02-30' }), { code: 'INVALID_TAX_RULE_DATE' });
  await assert.rejects(simulateTaxRule(null, writer, randomUUID(), { ...simulation, baseMinor: 1 }), { code: 'INVALID_TAX_RULE_BASE' });
  await assert.rejects(simulateTaxRule(null, writer, randomUUID(), { ...simulation, environment: 'production' }), { code: 'INVALID_TAX_RULE_INPUT' });
});

test('seleciona versões aprovadas explicitamente e produz rastreio exato sem gravar efeitos fiscais', { skip: !testUrl }, async t => {
  const schema = `erp_tax_rule_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql', './025-tax-rule-versions.sql']) {
      await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B')");
  });
  const create = (input = rule) => transaction(db, client => createTaxRule(client, writer, input));
  const review = (who, id, decision) => transaction(db,
    client => reviewTaxRule(client, who, id, { decision, reason: 'Cenário revisado para homologação' }));
  const race = await Promise.allSettled([create(), create()]);
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'TAX_RULE_PENDING_VERSION');
  const v1 = race.find(result => result.status === 'fulfilled').value;
  assert.equal(v1.version, 1);
  assert.equal(v1.sourceKind, 'synthetic');
  assert.equal(v1.environment, 'sandbox');
  await assert.rejects(simulateTaxRule(db, writer, v1.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  await assert.rejects(review({ ...reviewer, id: writer.id }, v1.id, 'approve'), { code: 'TAX_RULE_SEGREGATION_REQUIRED' });
  await assert.rejects(review({ ...reviewer, companyId: 'b' }, v1.id, 'approve'), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  const approved = await review(reviewer, v1.id, 'approve');
  assert.equal(approved.status, 'APPROVED');
  await assert.rejects(review(reviewer, v1.id, 'reject'), { code: 'TAX_RULE_ALREADY_REVIEWED' });

  const trace = await simulateTaxRule(db, reviewer, v1.id, simulation);
  assert.deepEqual(trace.output, { baseMinor: '1', rateBasisPoints: 5000, synthetic: true, taxMinor: '1' });
  assert.equal(trace.ruleVersionId, v1.id);
  assert.equal(trace.simulation, true);
  assert.deepEqual(trace.rule.source, { kind: 'synthetic', reference: rule.sourceReference });
  assert.equal(trace.context.environment, 'sandbox');
  assert.equal(trace.rule.review.approvedBy, reviewer.id);
  await assert.rejects(simulateTaxRule(db, writer, v1.id, { ...simulation, taxDate: rule.effectiveUntil }), { code: 'LOCALIZATION_MISSING' });
  await assert.rejects(simulateTaxRule(db, writer, v1.id, { ...simulation, jurisdiction: 'BR-MG' }), { code: 'LOCALIZATION_MISSING' });
  await assert.rejects(simulateTaxRule(db, { ...writer, companyId: 'b' }, v1.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  await assert.rejects(create({ ...rule, operation: 'other' }), { code: 'IMMUTABLE_TAX_RULE_SCOPE' });

  const v2 = await create({ ...rule, rateBasisPoints: 10000 });
  await review(reviewer, v2.id, 'approve');
  const baseMinor = '999999999999999999999999999999';
  assert.equal((await simulateTaxRule(db, writer, v2.id, { ...simulation, baseMinor })).output.taxMinor, baseMinor);
  assert.deepEqual((await simulateTaxRule(db, reviewer, v1.id, simulation)).output, trace.output);
  const v3 = await create({ ...rule, rateBasisPoints: 1 });
  await review(reviewer, v3.id, 'reject');
  await assert.rejects(simulateTaxRule(db, writer, v3.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  assert.equal((await listTaxRules(db, { ...writer, companyId: 'b' })).rules.length, 0);
  assert.equal((await listTaxRules(db, writer, { ruleKey: rule.ruleKey })).rules.length, 3);
  assert.equal((await db.query('SELECT 1 FROM erp_ledger_entry')).rowCount, 0);
  await assert.rejects(db.query('DELETE FROM erp_tax_rule_version WHERE id = $1', [v1.id]), /append-only/);
});
