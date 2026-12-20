import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { planMaterialRequirements } from './index.mjs';
import { createReplenishmentProposal, listReplenishmentProposals, reviewReplenishmentProposal } from './proposals.mjs';

const database = process.env.ERP_TEST_DATABASE_URL;
const planner = { id: 'planner', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'manufacturing_planner' };
const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };
const input = {
  reference: 'REPO-1', reason: 'Reposição calculada para o pico de demanda', asOf: '2026-12-20',
  demands: [{ sku: 'CAIXA', dueDate: '2026-12-23', quantity: 12 }],
};

test('propostas recusam autoenvio gerencial e resultados declarados pelo operador', async () => {
  await assert.rejects(createReplenishmentProposal(null, manager, input), { statusCode: 403 });
  await assert.rejects(createReplenishmentProposal(null, planner, { ...input, plan: { suggestions: [] } }),
    { code: 'INVALID_REPLENISHMENT_PROPOSAL' });
  await assert.rejects(createReplenishmentProposal(null, planner, { ...input, demands: [{ ...input.demands[0], extra: 'inválido' }] }),
    { code: 'INVALID_REPLENISHMENT_PROPOSAL' });
  await assert.rejects(reviewReplenishmentProposal(null, planner, randomUUID(), { decision: 'approve', reason: 'Sem alçada' }),
    { statusCode: 403 });
});

test('congela sugestões, separa revisão, isola filiais e grava exatamente uma decisão concorrente', { skip: !database }, async t => {
  const schema = `erp_replenishment_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: database });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}`, max: 5 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await transaction(pool, async client => {
    for (const migration of ['../platform/001-initial.sql', './036-replenishment-proposals.sql']) {
      await client.query(await readFile(new URL(migration, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('horizonte', 'Empresa de teste')");
    await client.query("INSERT INTO erp_branch VALUES ('horizonte', 'horizonte-sp', 'São Paulo', 'BR-SP'), ('horizonte', 'horizonte-mg', 'Minas Gerais', 'BR-MG')");
  });

  let onHand = 3;
  async function calculatePlan(_client, _actor, scenario) {
    return planMaterialRequirements({ ...scenario, stock: [{ sku: 'CAIXA', onHand }] });
  }
  const create = (actor, payload) => transaction(pool, client => createReplenishmentProposal(client, actor, payload, calculatePlan));
  const review = (actor, id, decision) => transaction(pool,
    client => reviewReplenishmentProposal(client, actor, id, { decision, reason: 'Conferência feita na filial' }));

  const original = await create(planner, input);
  assert.equal(original.plan.suggestions[0].quantity, 9);
  assert.equal(original.plan.suggestions[0].action, 'PURCHASE');
  assert.equal(original.plan.suggestions[0].sources[0].quantity, 12);
  assert.equal(original.status, 'PENDING');
  await assert.rejects(create(planner, { ...input, reference: 'repo-1' }), { code: 'REPLENISHMENT_REFERENCE_CONFLICT' });
  const remote = { ...manager, branchId: 'horizonte-mg' };
  await assert.rejects(review(remote, original.id, 'approve'), { statusCode: 404 });
  await assert.rejects(review({ ...manager, id: planner.id }, original.id, 'approve'), { code: 'REPLENISHMENT_INDEPENDENT_REVIEW' });

  onHand = 12;
  await assert.rejects(create(planner, { ...input, reference: 'COBERTO' }), { code: 'REPLENISHMENT_EMPTY_PLAN' });
  const decisions = await Promise.allSettled([review(manager, original.id, 'approve'), review(manager, original.id, 'reject')]);
  const success = decisions.find(result => result.status === 'fulfilled');
  const conflict = decisions.find(result => result.status === 'rejected');
  assert.equal(conflict.reason.code, 'REPLENISHMENT_ALREADY_REVIEWED');
  assert.ok(['APPROVED', 'REJECTED'].includes(success.value.status));
  assert.deepEqual(success.value.plan, original.plan);
  assert.deepEqual((await listReplenishmentProposals(pool, manager)).proposals, [success.value]);
  assert.deepEqual((await listReplenishmentProposals(pool, remote)).proposals, []);
  await assert.rejects(pool.query("UPDATE erp_replenishment_proposal SET reason = 'alteração direta' WHERE id = $1", [original.id]),
    /snapshot is immutable/);
  assert.equal((await pool.query('SELECT count(*)::int as count FROM erp_purchase')).rows[0].count, 0);
});
