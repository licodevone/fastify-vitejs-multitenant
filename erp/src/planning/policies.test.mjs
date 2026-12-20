import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { migrate, transaction } from '../platform/store.mjs';
import { planMaterialRequirements } from './index.mjs';
import { listMaterialPolicies, resolveMaterialPolicies, saveMaterialPolicy } from './policies.mjs';

const database = process.env.ERP_TEST_DATABASE_URL;
const manager = { id: 'manager', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'manufacturing_manager' };
const planner = { ...manager, id: 'planner', role: 'manufacturing_planner' };

test('políticas de materiais validam perfil e indicadores antes da persistência', async () => {
  await assert.rejects(listMaterialPolicies(null, { ...manager, role: 'warehouse' }), { statusCode: 403 });
  await assert.rejects(saveMaterialPolicy(null, planner, {}), { statusCode: 403 });
  await assert.rejects(saveMaterialPolicy(null, manager, {
    sku: 'CX-01', version: 0, effectiveFrom: '2026-12-10', safetyStock: 1.5, leadTimeDays: 0, reason: 'Parâmetros iniciais',
  }), { statusCode: 400 });
});

test('políticas guardam histórico, isolam filiais e selecionam versões vigentes por cenário', { skip: !database }, async t => {
  const schema = `erp_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: database });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}`, max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await migrate(pool);
  await pool.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'CX-01', 'Caixa', 'UN'), ('horizonte', 'CX-02', 'Caixa 2', 'UN')");

  const initial = { sku: 'CX-01', version: 0, effectiveFrom: '2026-12-10', safetyStock: 4, leadTimeDays: 3, reason: 'Parâmetros iniciais' };
  const save = (actor, input) => transaction(pool, client => saveMaterialPolicy(client, actor, input));
  const first = await save(manager, initial);
  assert.equal(first.version, 1);
  assert.equal(first.actorId, manager.id);
  const otherBranch = { ...manager, branchId: 'horizonte-mg' };
  await save(otherBranch, { ...initial, safetyStock: 40 });
  await save(manager, { ...initial, sku: 'CX-02' });
  assert.equal((await listMaterialPolicies(pool, otherBranch)).policies[0].safetyStock, 40);

  const sameVersion = { ...initial, version: 1, safetyStock: 8, reason: 'Revisão da meta' };
  const concurrent = await Promise.allSettled([save(manager, sameVersion), save(manager, sameVersion)]);
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'MATERIAL_POLICY_VERSION_CONFLICT');
  const retired = await save(manager, { ...sameVersion, version: 2, active: false, effectiveFrom: '2026-12-16' });
  assert.deepEqual((await listMaterialPolicies(pool, planner, { sku: 'CX-01' })).policies.map(row => row.version), [3, 2, 1]);

  const asOf = '2026-12-11';
  const demands = [{ sku: 'CX-01', quantity: 2, dueDate: '2026-12-15' }];
  const resolved = await resolveMaterialPolicies(pool, planner, { asOf, skus: ['CX-01'] });
  assert.deepEqual(resolved.policyVersions.map(row => row.version), [2]);
  const plan = planMaterialRequirements({ asOf, demands, policies: resolved.policies });
  assert.equal(plan.suggestions[0].quantity, 8);
  assert.ok(plan.suggestions.every(suggestion => suggestion.sku === 'CX-01'));

  const override = [{ sku: 'CX-01', safetyStock: 0, leadTimeDays: 0 }];
  const overridden = await resolveMaterialPolicies(pool, planner, { asOf, skus: ['CX-01'], policies: override });
  assert.deepEqual(overridden, { policies: override, policyVersions: [] });
  const afterRetirement = await resolveMaterialPolicies(pool, planner, { asOf: '2026-12-16', skus: ['CX-01'] });
  assert.deepEqual(afterRetirement, { policies: [], policyVersions: [retired] });
});
