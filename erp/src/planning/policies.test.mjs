import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { actOnBillOfMaterials, createBillOfMaterials } from '../manufacturing/index.mjs';
import { idempotentMutation, migrate, transaction } from '../platform/store.mjs';
import { planMaterialRequirements } from './index.mjs';
import {
  calculateMaterialPlan, compareMaterialPlans, exportMaterialPlan, generateMaterialPolicyCandidates, listMaterialPurchaseReceipts,
  selectMaterialPolicyCandidate,
} from './materials.mjs';
import {
  compareMaterialPolicy, exportMaterialPolicies, exportMaterialPolicyComparison, exportMaterialPolicyRevision,
  listMaterialPolicies, resolveMaterialPolicies, saveMaterialPolicy,
} from './policies.mjs';
import {
  compareReplenishmentReplacement, convertPurchaseSuggestion, convertReplenishmentSuggestion, createSelectedReplenishmentProposal,
  getReplenishmentReplacementChain, listReplenishmentProposals,
  getReplenishmentSelectionReviewBatch, previewPurchaseSuggestion, previewReplenishmentSuggestion, recheckSelectedReplenishmentProposal, replaceSelectedReplenishmentProposal,
  reviewReplenishmentProposal,
} from './proposals.mjs';

const database = process.env.ERP_TEST_DATABASE_URL;
const manager = { id: 'manager', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'manufacturing_manager' };
const planner = { ...manager, id: 'planner', role: 'manufacturing_planner' };

test('políticas de materiais validam perfil e indicadores antes da persistência', async () => {
  await assert.rejects(listMaterialPolicies(null, { ...manager, role: 'warehouse' }), { statusCode: 403 });
  await assert.rejects(listMaterialPolicies(null, planner, { sku: 'CX-01', prefix: 'CX' }), { code: 'INVALID_MATERIAL_POLICY_FILTER' });
  await assert.rejects(listMaterialPolicies(null, planner, { cursor: 'inválido' }), { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  await assert.rejects(listMaterialPolicies(null, planner, { limit: '101' }), { code: 'INVALID_MATERIAL_POLICY_LIMIT' });
  await assert.rejects(exportMaterialPolicies(null, { ...planner, role: 'warehouse' }), { statusCode: 403 });
  await assert.rejects(exportMaterialPolicies(null, planner, { sku: 'CX-01', prefix: 'CX' }), { code: 'INVALID_MATERIAL_POLICY_FILTER' });
  await assert.rejects(exportMaterialPolicies(null, planner, { cursor: 'inválido' }), { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  await assert.rejects(exportMaterialPolicies(null, planner, { limit: '101' }), { code: 'INVALID_MATERIAL_POLICY_LIMIT' });
  await assert.rejects(listMaterialPolicies(null, planner, { effectiveFrom: '2026-02-29' }),
    { code: 'INVALID_MATERIAL_POLICY_DATES' });
  await assert.rejects(exportMaterialPolicies(null, planner, { effectiveFrom: '2026-12-16', effectiveTo: '2026-12-10' }),
    { code: 'INVALID_MATERIAL_POLICY_DATES' });
  await assert.rejects(compareMaterialPolicy(null, planner, { sku: 'CX-01', from: '2026-12-11', to: '2026-12-10' }),
    { code: 'INVALID_MATERIAL_POLICY_DATES' });
  await assert.rejects(compareMaterialPolicy(null, { ...planner, role: 'warehouse' }), { statusCode: 403 });
  await assert.rejects(exportMaterialPolicyComparison(null, { ...planner, role: 'warehouse' }), { statusCode: 403 });
  await assert.rejects(compareMaterialPlans(null, { ...planner, role: 'warehouse' }, {}), { code: 'PLANNING_ACCESS_DENIED' });
  await assert.rejects(listMaterialPurchaseReceipts(null, { ...planner, role: 'warehouse' }), { code: 'PLANNING_ACCESS_DENIED' });
  await assert.rejects(listMaterialPurchaseReceipts(null, planner, { sku: 'CX-01', asOf: '2026-12-20', through: '2026-12-19' }),
    { code: 'INVALID_MATERIAL_RECEIPT_FILTER' });
  await assert.rejects(selectMaterialPolicyCandidate(null, { ...planner, role: 'warehouse' }, {}), { code: 'PLANNING_ACCESS_DENIED' });
  await assert.rejects(generateMaterialPolicyCandidates(null, { ...planner, role: 'warehouse' }, {}), { code: 'PLANNING_ACCESS_DENIED' });
  for (const grid of [
    undefined,
    { sku: ' ', safetyStocks: [0], leadTimeDays: [0] },
    { sku: 'CX-01', safetyStocks: [], leadTimeDays: [0] },
    { sku: 'CX-01', safetyStocks: [0, 0], leadTimeDays: [0] },
    { sku: 'CX-01', safetyStocks: [0], leadTimeDays: [-1] },
    { sku: 'CX-01', safetyStocks: [0], leadTimeDays: [1.5] },
    { sku: 'CX-01', safetyStocks: [0, 1, 2], leadTimeDays: [0, 1, 2] },
  ]) {
    await assert.rejects(generateMaterialPolicyCandidates(null, planner, { grid }), { code: 'INVALID_MATERIAL_CANDIDATE_GRID' });
  }
  const candidate = { id: 'fast', policies: [{ sku: 'CX-01', leadTimeDays: 0 }] };
  const selection = { objective: 'FEWEST_LATE_SUGGESTIONS', maxLateSuggestions: 0, candidates: [candidate] };
  await assert.rejects(createSelectedReplenishmentProposal(null, manager, {}), { code: 'REPLENISHMENT_ACCESS_DENIED' });
  await assert.rejects(createSelectedReplenishmentProposal(null, planner, {
    reference: 'SOL-01', reason: 'Planejamento', expectedSelectedId: 'fast', selection: { ...selection, grid: {} },
  }), { code: 'INVALID_REPLENISHMENT_PROPOSAL' });
  for (const invalid of [
    { ...selection, maxLateSuggestions: -1 },
    { ...selection, maxLateSuggestions: 50_001 },
    { ...selection, maxPurchaseSuggestions: -1 },
    { ...selection, maxPurchaseSuggestions: 50_001 },
    { ...selection, maxPurchaseSuggestions: 0.5 },
    { ...selection, maxPurchaseSuggestions: '0' },
    { ...selection, maxPurchaseSuggestions: null },
    { ...selection, objective: 'UNKNOWN' },
    { ...selection, secondaryObjective: 'UNKNOWN' },
    { ...selection, secondaryObjective: null },
    { ...selection, secondaryObjective: selection.objective },
    { ...selection, candidates: [] },
    { ...selection, candidates: Array(9).fill(candidate) },
    { ...selection, candidates: [candidate, candidate] },
    { ...selection, candidates: [{ ...candidate, id: 'BASE' }] },
    { ...selection, candidates: [{ ...candidate, policies: Array(9).fill({ sku: 'CX-01' }) }] },
    { ...selection, candidates: [{ ...candidate, policies: [{ sku: 'CX-01' }, { sku: ' CX-01 ' }] }] },
  ]) {
    await assert.rejects(selectMaterialPolicyCandidate(null, planner, invalid), { code: 'INVALID_MATERIAL_SELECTION' });
  }
  await assert.rejects(compareMaterialPlans(null, planner, { objective: 'INVALID', alternativePolicies: [{ sku: 'CX-01' }] }),
    { code: 'INVALID_MATERIAL_COMPARISON' });
  await assert.rejects(compareMaterialPlans(null, planner, {
    objective: 'FEWEST_LATE_SUGGESTIONS', alternativePolicies: [{ sku: 'CX-01' }, { sku: ' CX-01 ' }],
  }), { code: 'INVALID_MATERIAL_COMPARISON' });
  await assert.rejects(exportMaterialPolicyComparison(null, planner, { sku: 'CX-01', from: '2026-12-11', to: '2026-12-10' }),
    { code: 'INVALID_MATERIAL_POLICY_DATES' });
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
  const changedPolicy = concurrent.find(result => result.status === 'fulfilled').value;
  assert.deepEqual(await exportMaterialPolicyRevision(pool, planner, { sku: 'CX-01', version: '2' }), {
    schemaVersion: 1, policy: changedPolicy, previous: first, changedFields: ['safetyStock'],
  });
  assert.deepEqual(await exportMaterialPolicyRevision(pool, planner, { sku: 'CX-01', version: 3 }), {
    schemaVersion: 1, policy: retired, previous: changedPolicy, changedFields: ['effectiveFrom', 'active'],
  });
  assert.deepEqual(await exportMaterialPolicyRevision(pool, planner, { sku: 'CX-01', version: 1 }), {
    schemaVersion: 1, policy: first, previous: null, changedFields: [],
  });
  await assert.rejects(exportMaterialPolicyRevision(pool, otherBranch, { sku: 'CX-01', version: 2 }),
    { code: 'MATERIAL_POLICY_REVISION_NOT_FOUND' });
  await assert.rejects(exportMaterialPolicyRevision(pool, planner, { sku: 'CX-01', version: '02' }),
    { code: 'INVALID_MATERIAL_POLICY_REVISION' });

  const page = await listMaterialPolicies(pool, planner, { prefix: 'CX', limit: '1' });
  assert.deepEqual(page.policies.map(row => [row.sku, row.version]), [['CX-01', 3]]);
  assert.equal(page.truncated, true);
  const next = await listMaterialPolicies(pool, planner, { prefix: 'CX', cursor: page.nextCursor, limit: 1 });
  assert.deepEqual(next.policies.map(row => row.sku), ['CX-02']);
  assert.equal(next.nextCursor, null);
  await assert.rejects(listMaterialPolicies(pool, planner, { prefix: 'CX-01', cursor: page.nextCursor }),
    { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  const head = await listMaterialPolicies(pool, planner, { sku: 'CX-01', limit: 1 });
  const past = await listMaterialPolicies(pool, planner, { sku: 'CX-01', cursor: head.nextCursor });
  assert.deepEqual(past.policies.map(row => row.version), [2, 1]);

  const window = { effectiveFrom: '2026-12-10', effectiveTo: '2026-12-10' };
  const filtered = await listMaterialPolicies(pool, planner, { ...window, prefix: 'CX', limit: 1 });
  assert.deepEqual(filtered.policies.map(row => [row.sku, row.version]), [['CX-01', 2]]);
  const nextFiltered = await listMaterialPolicies(pool, planner, { ...window, prefix: 'CX', cursor: filtered.nextCursor });
  assert.deepEqual(nextFiltered.policies.map(row => row.sku), ['CX-02']);
  await assert.rejects(listMaterialPolicies(pool, planner, { prefix: 'CX', effectiveFrom: window.effectiveFrom, cursor: filtered.nextCursor }),
    { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  await assert.rejects(listMaterialPolicies(pool, planner, { ...window, prefix: 'CX', cursor: page.nextCursor }),
    { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  const filteredHistory = await listMaterialPolicies(pool, planner, { ...window, sku: 'CX-01', limit: 1 });
  assert.deepEqual(filteredHistory.policies.map(row => row.version), [2]);
  assert.deepEqual((await listMaterialPolicies(pool, planner, { ...window, sku: 'CX-01', cursor: filteredHistory.nextCursor }))
    .policies.map(row => row.version), [1]);
  assert.deepEqual((await listMaterialPolicies(pool, planner, { sku: 'CX-01', effectiveFrom: '2026-12-11' }))
    .policies.map(row => row.version), [3]);
  assert.deepEqual(await exportMaterialPolicies(pool, planner, { ...window, prefix: 'CX', limit: 1 }), {
    schemaVersion: 1, filters: { sku: null, prefix: 'CX', cursor: null, limit: 1, ...window }, ...filtered,
  });

  const pageExport = await exportMaterialPolicies(pool, planner, { prefix: ' CX ', limit: '1' });
  assert.deepEqual(pageExport, { schemaVersion: 1, filters: { sku: null, prefix: 'CX', cursor: null, limit: 1 }, ...page });
  assert.deepEqual(JSON.parse(JSON.stringify(pageExport)).policies[0], {
    ...retired, recordedAt: retired.recordedAt.toISOString(),
  });
  assert.deepEqual(await exportMaterialPolicies(pool, planner, { prefix: 'CX', limit: 1, cursor: pageExport.nextCursor }), {
    schemaVersion: 1, filters: { sku: null, prefix: 'CX', cursor: page.nextCursor, limit: 1 }, ...next,
  });
  assert.deepEqual(await exportMaterialPolicies(pool, planner, { sku: ' CX-01 ', cursor: head.nextCursor }), {
    schemaVersion: 1, filters: { sku: 'CX-01', prefix: null, cursor: head.nextCursor, limit: 100 }, ...past,
  });
  await assert.rejects(exportMaterialPolicies(pool, planner, { sku: 'CX-01', cursor: pageExport.nextCursor }),
    { code: 'INVALID_MATERIAL_POLICY_CURSOR' });
  const branchExport = await exportMaterialPolicies(pool, otherBranch);
  assert.deepEqual(branchExport.policies.map(row => [row.sku, row.safetyStock]), [['CX-01', 40]]);
  assert.deepEqual(await exportMaterialPolicies(pool, { ...planner, companyId: 'vertice', branchId: 'vertice-pr' }), {
    schemaVersion: 1, filters: { sku: null, prefix: null, cursor: null, limit: 100 },
    policies: [], truncated: false, nextCursor: null,
  });

  const dates = { sku: 'CX-01', from: '2026-12-11', to: '2026-12-16' };
  const historic = await compareMaterialPolicy(pool, planner, dates);
  assert.equal(historic.from.policy.version, 2);
  assert.deepEqual(historic.to.policy, retired);
  assert.equal(historic.changed, true);
  const comparisonExport = await exportMaterialPolicyComparison(pool, planner, { ...dates, sku: ' CX-01 ' });
  assert.deepEqual(JSON.parse(JSON.stringify(comparisonExport)), JSON.parse(JSON.stringify({ schemaVersion: 1, ...historic })));
  assert.equal(comparisonExport.to.policy.active, false);
  const branchComparison = await compareMaterialPolicy(pool, otherBranch, dates);
  assert.equal(branchComparison.from.policy.safetyStock, 40);
  assert.equal(branchComparison.changed, false);
  assert.deepEqual(await exportMaterialPolicyComparison(pool, otherBranch, dates), { schemaVersion: 1, ...branchComparison });
  const externalComparison = await exportMaterialPolicyComparison(pool, { ...planner, companyId: 'vertice', branchId: 'vertice-pr' }, dates);
  assert.deepEqual([externalComparison.from.policy, externalComparison.to.policy, externalComparison.changed], [null, null, false]);
  const before = await compareMaterialPolicy(pool, planner, { ...dates, from: '2026-12-09', to: '2026-12-09' });
  assert.equal(before.from.policy, null);
  assert.equal(before.to.policy, null);
  assert.equal(before.changed, false);
  assert.deepEqual(await exportMaterialPolicyComparison(pool, planner, { ...dates, from: '2026-12-09', to: '2026-12-09' }),
    { schemaVersion: 1, ...before });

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

  const baseline = await exportMaterialPlan(pool, planner, { asOf, demands });
  assert.deepEqual(baseline.scenario, { asOf, demands, policies: [], scheduledReceipts: [] });
  assert.equal(baseline.plan.policyVersions[0].version, 2);
  assert.equal((await exportMaterialPlan(pool, otherBranch, { asOf, demands })).plan.policyVersions[0].safetyStock, 40);
  const comparisonScenario = {
    asOf, demands, objective: 'FEWEST_LATE_SUGGESTIONS',
    alternativePolicies: [{ sku: ' CX-01 ', safetyStock: 0, leadTimeDays: 8 }],
  };
  const compare = (actor, input) => transaction(pool, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return compareMaterialPlans(client, actor, input);
  }, { consistentSnapshot: true });
  const compared = await compare(planner, comparisonScenario);
  assert.deepEqual(compared.base.suggestions, baseline.plan.suggestions);
  assert.deepEqual(compared.base.policyVersions, baseline.plan.policyVersions);
  assert.deepEqual(compared.alternative.policies, [{ sku: 'CX-01', safetyStock: 0, leadTimeDays: 8 }]);
  assert.deepEqual(compared.alternative.policyVersions, []);
  assert.deepEqual(compared.base.metrics, { suggestions: 2, lateSuggestions: 1, purchaseSuggestions: 2, manufactureSuggestions: 0 });
  assert.deepEqual(compared.alternative.metrics, { suggestions: 1, lateSuggestions: 1, purchaseSuggestions: 1, manufactureSuggestions: 0 });
  assert.equal(compared.preferred, 'TIE');
  assert.deepEqual(await compare(planner, comparisonScenario), compared);
  assert.equal((await compare(planner, { ...comparisonScenario, objective: 'FEWEST_PURCHASE_SUGGESTIONS' })).preferred, 'ALTERNATIVE');
  assert.equal((await compare(otherBranch, comparisonScenario)).base.policies[0].safetyStock, 40);
  await assert.rejects(compare(planner, { ...comparisonScenario, alternativePolicies: [{ sku: 'CX-02' }] }),
    { code: 'INVALID_MATERIAL_COMPARISON' });
  await assert.rejects(compare({ ...planner, companyId: 'vertice', branchId: 'vertice-pr' }, comparisonScenario),
    { code: 'PLANNING_PRODUCT_UNAVAILABLE' });
  const fast = { id: 'FAST', policies: override };
  const slow = { id: 'SLOW', policies: comparisonScenario.alternativePolicies };
  const selectionScenario = {
    asOf, demands, objective: 'FEWEST_PURCHASE_SUGGESTIONS', maxLateSuggestions: 0, candidates: [slow, fast],
  };
  const select = (actor, input) => transaction(pool, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return selectMaterialPolicyCandidate(client, actor, input);
  }, { consistentSnapshot: true });
  const selected = await select(planner, selectionScenario);
  assert.equal(selected.status, 'SELECTED');
  assert.equal(selected.selectedId, 'FAST');
  assert.deepEqual(selected.bestIds, ['FAST']);
  assert.deepEqual(selected.candidates.map(({ id, feasible, metrics }) => [id, feasible, metrics.lateSuggestions]),
    [['BASE', false, 1], ['SLOW', false, 1], ['FAST', true, 0]]);
  assert.deepEqual(selected.candidates[0].policyVersions, baseline.plan.policyVersions);
  assert.deepEqual(selected.candidates[2].policyVersions, []);
  assert.deepEqual(selected.scenario, compared.scenario);
  assert.ok(!Object.hasOwn(selected, 'maxPurchaseSuggestions'));
  assert.ok(!Object.hasOwn(selected, 'secondaryObjective'));
  assert.deepEqual(await select(planner, selectionScenario), selected);

  const limited = await select(planner, { ...selectionScenario, maxPurchaseSuggestions: 1 });
  assert.equal(limited.maxPurchaseSuggestions, 1);
  assert.equal(limited.selectedId, 'FAST');
  assert.deepEqual(limited.candidates.map(({ id, feasible, violations }) => [id, feasible, violations]), [
    ['BASE', false, ['MAX_LATE_SUGGESTIONS_EXCEEDED', 'MAX_PURCHASE_SUGGESTIONS_EXCEEDED']],
    ['SLOW', false, ['MAX_LATE_SUGGESTIONS_EXCEEDED']],
    ['FAST', true, []],
  ]);
  const noPurchases = await select(planner, { ...selectionScenario, maxPurchaseSuggestions: 0 });
  assert.equal(noPurchases.status, 'INFEASIBLE');
  assert.equal(noPurchases.selectedId, null);
  assert.deepEqual(noPurchases.candidates[2].violations, ['MAX_PURCHASE_SUGGESTIONS_EXCEEDED']);

  const tied = await select(planner, { ...selectionScenario, maxLateSuggestions: 1 });
  assert.equal(tied.status, 'TIE');
  assert.equal(tied.selectedId, null);
  assert.deepEqual(tied.bestIds, ['SLOW', 'FAST']);
  const usingSecondaryObjective = { ...selectionScenario, maxLateSuggestions: 1, secondaryObjective: 'FEWEST_LATE_SUGGESTIONS' };
  const tieBroken = await select(planner, usingSecondaryObjective);
  assert.equal(tieBroken.secondaryObjective, usingSecondaryObjective.secondaryObjective);
  assert.equal(tieBroken.status, 'SELECTED');
  assert.equal(tieBroken.selectedId, 'FAST');
  assert.deepEqual(tieBroken.bestIds, ['FAST']);
  const tiedAfterBoth = await select(planner, { ...usingSecondaryObjective, candidates: [slow, fast, { ...fast, id: 'ALSO_FAST' }] });
  assert.equal(tiedAfterBoth.status, 'TIE');
  assert.equal(tiedAfterBoth.selectedId, null);
  assert.deepEqual(tiedAfterBoth.bestIds, ['FAST', 'ALSO_FAST']);
  const primaryPriority = await select(planner, { ...usingSecondaryObjective, candidates: [
    slow, { id: 'SAFE_FAST', policies: [{ sku: 'CX-01', safetyStock: 2, leadTimeDays: 0 }] },
  ] });
  assert.equal(primaryPriority.candidates.find(row => row.id === 'SAFE_FAST').metrics.lateSuggestions, 0);
  assert.equal(primaryPriority.selectedId, 'SLOW');
  assert.equal((await select(planner, { ...usingSecondaryObjective, maxPurchaseSuggestions: 0 })).status, 'INFEASIBLE');
  const infeasible = await select(planner, { ...selectionScenario, candidates: [slow] });
  assert.equal(infeasible.status, 'INFEASIBLE');
  assert.equal(infeasible.selectedId, null);
  assert.deepEqual(infeasible.bestIds, []);
  await assert.rejects(select(planner, { ...selectionScenario, candidates: [{ id: 'OTHER', policies: [{ sku: 'CX-02' }] }] }),
    { code: 'INVALID_MATERIAL_SELECTION' });
  const searchScenario = {
    asOf, demands, objective: 'FEWEST_PURCHASE_SUGGESTIONS', maxLateSuggestions: 0,
    grid: { sku: ' CX-01 ', safetyStocks: [2, 0], leadTimeDays: [8, 0] },
  };
  const generate = input => transaction(pool, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return generateMaterialPolicyCandidates(client, planner, input);
  }, { consistentSnapshot: true });
  const generated = await generate(searchScenario);
  const { grid, generatedCandidates, ...selectionReport } = generated;
  assert.deepEqual(grid, { sku: 'CX-01', safetyStocks: [0, 2], leadTimeDays: [0, 8] });
  assert.deepEqual(generatedCandidates.map(({ id, policies: [policy] }) => [id, policy.sku, policy.safetyStock, policy.leadTimeDays]), [
    ['G1', 'CX-01', 0, 0], ['G2', 'CX-01', 0, 8], ['G3', 'CX-01', 2, 0], ['G4', 'CX-01', 2, 8],
  ]);
  assert.deepEqual(selectionReport, await select(planner, { ...searchScenario, candidates: generatedCandidates }));
  assert.deepEqual(await generate({ ...searchScenario, grid }), generated);
  const searchWithSecondary = { ...searchScenario, maxLateSuggestions: 1, secondaryObjective: usingSecondaryObjective.secondaryObjective };
  const { grid: assessedGrid, generatedCandidates: assessedCandidates, ...assessedReport } = await generate(searchWithSecondary);
  assert.deepEqual(assessedGrid, grid);
  assert.deepEqual(assessedReport, await select(planner, { ...searchWithSecondary, candidates: assessedCandidates }));
  assert.equal(assessedReport.secondaryObjective, usingSecondaryObjective.secondaryObjective);
  const constrainedSearch = { ...searchScenario, maxPurchaseSuggestions: 0 };
  const { grid: constrainedGrid, generatedCandidates: constrainedCandidates, ...constrainedReport } = await generate(constrainedSearch);
  assert.equal(constrainedReport.status, 'INFEASIBLE');
  assert.equal(constrainedReport.maxPurchaseSuggestions, 0);
  assert.deepEqual(constrainedGrid, grid);
  assert.deepEqual(constrainedReport, await select(planner, { ...constrainedSearch, candidates: constrainedCandidates }));
  const proposalInput = { reference: 'RP-SELECAO-01', reason: 'Planejamento da filial', expectedSelectedId: 'FAST', selection: selectionScenario };
  const createSelected = input => transaction(pool, client => createSelectedReplenishmentProposal(client, planner, input),
    { consistentSnapshot: true });
  await assert.rejects(createSelected({ ...proposalInput, expectedSelectedId: 'SLOW' }), { code: 'REPLENISHMENT_SELECTION_CHANGED' });
  await assert.rejects(createSelected({ ...proposalInput, selection: { ...selectionScenario, maxLateSuggestions: 1 } }),
    { code: 'REPLENISHMENT_SELECTION_NOT_UNIQUE' });
  await assert.rejects(createSelected({ ...proposalInput, selection: { ...selectionScenario, maxPurchaseSuggestions: 0 } }),
    { code: 'REPLENISHMENT_SELECTION_NOT_UNIQUE' });
  assert.deepEqual((await listReplenishmentProposals(pool, planner)).proposals, []);
  const proposal = await createSelected(proposalInput);
  assert.equal(proposal.status, 'PENDING');
  assert.deepEqual(proposal.scenario, { asOf, demands, policies: override, scheduledReceipts: [] });
  assert.deepEqual(proposal.plan.suggestions, (await calculateMaterialPlan(pool, planner, proposal.scenario)).suggestions);
  assert.deepEqual(proposal.plan.policyVersions, []);
  assert.deepEqual(proposal.plan.selection, {
    schemaVersion: 1, selectedId: 'FAST', objective: selectionScenario.objective, maxLateSuggestions: 0,
    stock: selected.scenario.stock, boms: selected.scenario.boms, candidates: JSON.parse(JSON.stringify(selected.candidates)),
    replay: { policies: [], candidates: [
      { id: 'SLOW', policies: [{ sku: 'CX-01', safetyStock: 0, leadTimeDays: 8 }] }, fast,
    ] },
  });
  await assert.rejects(createSelected({ ...proposalInput, reference: 'rp-selecao-01' }), { code: 'REPLENISHMENT_REFERENCE_CONFLICT' });
  assert.equal((await listReplenishmentProposals(pool, planner)).proposals[0].id, proposal.id);
  assert.deepEqual((await listReplenishmentProposals(pool, otherBranch)).proposals, []);
  const generatedProposal = await createSelected({
    ...proposalInput, reference: 'RP-GRADE-01', expectedSelectedId: generated.selectedId, selection: searchScenario,
  });
  assert.deepEqual(generatedProposal.plan.selection.grid, grid);
  assert.equal(generatedProposal.plan.selection.selectedId, generated.selectedId);

  const largeDemand = { sku: 'CX-01', quantity: Number.MAX_SAFE_INTEGER, dueDate: '2026-12-15' };
  const receipt = { sku: 'CX-01', quantity: 5, dueDate: '2026-12-15', reference: ' REC-01 ' };
  const scenario = { asOf, demands: [{ ...largeDemand, sku: ' CX-01 ', ignored: 'sem efeito' }], policies: override,
    scheduledReceipts: [receipt], ignored: 'sem efeito' };
  const report = await transaction(pool, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return exportMaterialPlan(client, planner, scenario);
  }, { consistentSnapshot: true });
  assert.deepEqual(JSON.parse(JSON.stringify(report)), {
    schemaVersion: 1,
    scenario: { asOf, demands: [largeDemand], policies: override, scheduledReceipts: [{ ...receipt, reference: 'REC-01' }] },
    plan: await calculateMaterialPlan(pool, planner, scenario),
  });
  assert.equal(report.plan.suggestions[0].quantity, Number.MAX_SAFE_INTEGER - 5);
  await assert.rejects(exportMaterialPlan(pool, { ...planner, role: 'warehouse' }, scenario), { code: 'PLANNING_ACCESS_DENIED' });
  await assert.rejects(exportMaterialPlan(pool, { ...planner, companyId: 'vertice', branchId: 'vertice-pr' }, scenario),
    { code: 'PLANNING_PRODUCT_UNAVAILABLE' });
  await assert.rejects(exportMaterialPlan(pool, planner, { ...scenario, demands: [{}] }), { code: 'INVALID_MATERIAL_PLAN' });

  await t.test('conferência recalcula vencedor e sugestões sem alterar a proposta registrada', async selectionTest => {
    const recheck = (actor, id, filters) => transaction(pool, async client => {
      await client.query('SET TRANSACTION READ ONLY');
      return recheckSelectedReplenishmentProposal(client, actor, id, filters);
    }, { consistentSnapshot: true });
    const recheckBatch = (actor, proposalIds) => transaction(pool, async client => {
      await client.query('SET TRANSACTION READ ONLY');
      return getReplenishmentSelectionReviewBatch(client, actor, { proposalIds });
    }, { consistentSnapshot: true });
    const review = (actor, id, decision = 'approve') => {
      const payload = { decision, reason: 'Revisão independente do planejamento' };
      return idempotentMutation(pool, actor, randomUUID(), { id, payload },
        client => reviewReplenishmentProposal(client, actor, id, payload), { consistentSnapshot: true });
    };
    const replace = (actor, id, reference, extra = {}) => {
      const payload = { reference, reason: 'Atualizar necessidades após alteração do cenário', ...extra };
      return idempotentMutation(pool, actor, randomUUID(), { id, payload },
        client => replaceSelectedReplenishmentProposal(client, actor, id, payload), { consistentSnapshot: true });
    };
    const unchanged = await recheck(manager, proposal.id);
    assert.equal(unchanged.status, 'MATCH');
    assert.deepEqual(unchanged.recalculated.suggestions, proposal.plan.suggestions);
    assert.equal(unchanged.winnerChanged, false);
    assert.equal(unchanged.suggestionsChanged, false);
    assert.deepEqual(unchanged.filters, { differenceStatus: null });
    assert.equal(new Date(unchanged.checkedAt).toISOString(), unchanged.checkedAt);
    assert.deepEqual(unchanged.suggestionDiff, { summary: { added: 0, removed: 0, changed: 0 }, rows: [], filteredCount: 0, truncated: false });
    assert.equal((await recheck(planner, generatedProposal.id)).status, 'MATCH');
    const unchangedBatch = await recheckBatch(manager, [generatedProposal.id.toUpperCase(), proposal.id]);
    assert.equal(new Date(unchangedBatch.checkedAt).toISOString(), unchangedBatch.checkedAt);
    assert.deepEqual(unchangedBatch.filters, { proposalIds: [generatedProposal.id, proposal.id] });
    assert.deepEqual(unchangedBatch.summary, { total: 2, match: 2, changed: 0, unavailable: 0 });
    assert.deepEqual(unchangedBatch.proposals.map(row => row.id), [generatedProposal.id, proposal.id]);
    assert.deepEqual(unchangedBatch.proposals[1].criteria, { asOf, objective: selectionScenario.objective,
      secondaryObjective: null, maxLateSuggestions: 0, maxPurchaseSuggestions: null });
    assert.ok(unchangedBatch.proposals.every(row => row.selectionStatus === 'MATCH' && !Object.hasOwn(row, 'plan')));
    await assert.rejects(getReplenishmentSelectionReviewBatch(null, { ...planner, role: 'requester' }, { proposalIds: [proposal.id] }),
      { code: 'REPLENISHMENT_ACCESS_DENIED' });
    for (const proposalIds of [[], [proposal.id, proposal.id.toUpperCase()], Array.from({ length: 6 }, () => randomUUID()), ['invalid']]) {
      await assert.rejects(getReplenishmentSelectionReviewBatch(null, planner, { proposalIds }),
        { code: 'INVALID_REPLENISHMENT_SELECTION_REVIEW_BATCH' });
    }
    await assert.rejects(recheckBatch(otherBranch, [proposal.id, generatedProposal.id]), { code: 'REPLENISHMENT_NOT_FOUND' });
    await assert.rejects(recheckBatch(planner, [proposal.id, randomUUID()]), { code: 'REPLENISHMENT_NOT_FOUND' });
    const reviews = await Promise.allSettled([review(manager, generatedProposal.id), review(manager, generatedProposal.id)]);
    assert.equal(reviews.filter(result => result.status === 'fulfilled' && result.value.status === 'APPROVED').length, 1);
    assert.equal(reviews.find(result => result.status === 'rejected')?.reason.code, 'REPLENISHMENT_ALREADY_REVIEWED');
    await assert.rejects(recheck(otherBranch, proposal.id), { code: 'REPLENISHMENT_NOT_FOUND' });
    await assert.rejects(review(otherBranch, proposal.id), { code: 'REPLENISHMENT_NOT_FOUND' });
    await assert.rejects(recheck({ ...planner, role: 'warehouse' }, proposal.id), { code: 'REPLENISHMENT_ACCESS_DENIED' });
    await assert.rejects(replace(planner, proposal.id, 'RP-IGUAL'), { code: 'REPLENISHMENT_SELECTION_UNCHANGED' });
    await assert.rejects(replace({ ...planner, branchId: otherBranch.branchId }, proposal.id, 'RP-OUTRA-FILIAL'),
      { code: 'REPLENISHMENT_NOT_FOUND' });
    await assert.rejects(replace(planner, proposal.id, 'RP-ORIGEM-INVALIDA', { replacesProposalId: randomUUID() }),
      { code: 'INVALID_REPLENISHMENT_PROPOSAL' });

    await selectionTest.test('conversões revalidam o cenário antes de criar rascunhos', async () => {
      await pool.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'KIT', 'Kit', 'UN')");
      const bill = await transaction(pool, client => createBillOfMaterials(client, planner, { sku: 'KIT', components: [{ sku: 'CX-01', quantity: 1 }] }));
      await transaction(pool, client => actOnBillOfMaterials(client, manager, bill.id, 'activate', { reason: 'Estrutura da conversão' }));
      const withProduction = { ...selectionScenario, demands: [...demands, { sku: 'KIT', quantity: 3, dueDate: demands[0].dueDate }] };
      const ready = await createSelected({ ...proposalInput, reference: 'RP-CONSERVADA', selection: withProduction });
      const stale = await createSelected({ ...proposalInput, reference: 'RP-ALTERADA', selection: withProduction });
      await review(manager, ready.id);
      await review(manager, stale.id);
      const requester = { ...planner, id: 'requester', role: 'requester' };
      const supplierId = randomUUID();
      await pool.query("INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES ($1, 'horizonte', 'Fornecedor piloto', '12345678000100', 'supplier')",
        [supplierId]);
      const manufacture = { lineNumber: ready.plan.suggestions.findIndex(line => line.action === 'MANUFACTURE') + 1, reason: 'Criar rascunho de produção' };
      const purchase = { lineNumber: ready.plan.suggestions.findIndex(line => line.action === 'PURCHASE') + 1,
        supplierId, unitPriceMinor: 100, reason: 'Criar rascunho de requisição' };
      assert.ok(manufacture.lineNumber > 0 && purchase.lineNumber > 0);
      const preview = (id, actor = requester, input = purchase) =>
        transaction(pool, client => previewPurchaseSuggestion(client, actor, id, input), { consistentSnapshot: true });
      const previewProduction = id => transaction(pool,
        client => previewReplenishmentSuggestion(client, planner, id, manufacture), { consistentSnapshot: true });
      assert.equal((await previewProduction(ready.id)).ready, true);
      const { quantity, sku } = ready.plan.suggestions[purchase.lineNumber - 1];
      const totalMinor = String(quantity * purchase.unitPriceMinor);
      assert.deepEqual(await preview(ready.id), { schemaVersion: 1, proposalId: ready.id, lineNumber: purchase.lineNumber,
        ready: true, blocker: null, draft: { supplierId, supplier: 'Fornecedor piloto', currency: 'BRL',
          items: [{ sku, quantity, unitPriceMinor: '100', totalMinor }], totalMinor } });
      const { rows: [beforePreview] } = await pool.query(`SELECT
        (SELECT count(*)::text FROM erp_purchase) AS drafts,
        (SELECT count(*)::text FROM erp_replenishment_purchase_conversion) AS conversions`);
      assert.deepEqual(beforePreview, { drafts: '0', conversions: '0' });
      await assert.rejects(preview(ready.id, manager), { code: 'REPLENISHMENT_ACCESS_DENIED' });
      await assert.rejects(preview(ready.id, { ...requester, branchId: 'horizonte-mg' }), { code: 'REPLENISHMENT_NOT_FOUND' });
      await assert.rejects(preview(ready.id, requester, { ...purchase, supplierId: randomUUID() }), { code: 'SUPPLIER_NOT_FOUND' });
      await assert.rejects(preview(ready.id, requester, { ...purchase, unitPriceMinor: Number.MAX_SAFE_INTEGER }), { statusCode: 400 });
      let drafts = 0;
      const createDraft = async (client, actor, input) => {
        drafts++;
        assert.deepEqual(actor, requester);
        const snapshot = { id: randomUUID(), status: 'DRAFT', ...input };
        await client.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
          [snapshot.id, actor.companyId, actor.branchId, snapshot]);
        return snapshot;
      };
      const buy = (id, key, actor = requester) => idempotentMutation(pool, actor, key, { id, purchase },
        client => convertPurchaseSuggestion(client, actor, id, purchase, createDraft), { consistentSnapshot: true });
      const produce = (id, key) => idempotentMutation(pool, planner, key, { id, manufacture },
        client => convertReplenishmentSuggestion(client, planner, id, manufacture), { consistentSnapshot: true });

      const productionKey = randomUUID();
      const order = await produce(ready.id, productionKey);
      assert.equal(order.order.status, 'DRAFT');
      const purchaseKey = randomUUID();
      const bought = await buy(ready.id, purchaseKey);
      assert.equal(bought.purchase.status, 'DRAFT');
      await assert.rejects(buy(stale.id, randomUUID(), { ...requester, branchId: 'horizonte-mg' }), { code: 'REPLENISHMENT_NOT_FOUND' });
      await pool.query("INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('horizonte', 'horizonte-sp', 'KIT', 1)");
      const stalePreview = await preview(stale.id);
      assert.equal(stalePreview.ready, false);
      assert.equal(stalePreview.draft, null);
      assert.equal(stalePreview.blocker.code, 'REPLENISHMENT_SELECTION_CHANGED');
      assert.equal((await preview(ready.id)).blocker.code, 'REPLENISHMENT_ALREADY_CONVERTED');
      assert.equal((await previewProduction(stale.id)).blocker.code, 'REPLENISHMENT_SELECTION_CHANGED');
      assert.equal((await previewProduction(ready.id)).blocker.code, 'REPLENISHMENT_ALREADY_CONVERTED');
      await assert.rejects(produce(stale.id, randomUUID()), { code: 'REPLENISHMENT_SELECTION_CHANGED' });
      await assert.rejects(buy(stale.id, randomUUID()), { code: 'REPLENISHMENT_SELECTION_CHANGED' });
      await assert.rejects(buy(ready.id, randomUUID()), { code: 'REPLENISHMENT_ALREADY_CONVERTED' });
      assert.deepEqual(await buy(ready.id, purchaseKey), JSON.parse(JSON.stringify(bought)));
      assert.deepEqual(await produce(ready.id, productionKey), JSON.parse(JSON.stringify(order)));
      assert.equal(drafts, 1);
      await assert.rejects(replace(planner, ready.id, 'RP-JA-CONVERTIDA'), { code: 'REPLENISHMENT_REPLACEMENT_HAS_CONVERSIONS' });
      const replacements = await Promise.allSettled([
        replace(planner, stale.id, 'RP-ATUALIZADA-A'), replace(planner, stale.id, 'RP-ATUALIZADA-B'),
      ]);
      const replacement = replacements.find(result => result.status === 'fulfilled')?.value;
      assert.equal(replacement?.status, 'PENDING');
      assert.equal((await previewProduction(stale.id)).blocker.code, 'REPLENISHMENT_ALREADY_REPLACED');
      assert.equal(replacement.plan.selection.replacesProposalId, stale.id);
      assert.equal(replacement.plan.suggestions.find(row => row.sku === 'KIT').quantity, 2);
      assert.equal(replacements.find(result => result.status === 'rejected')?.reason.code, 'REPLENISHMENT_ALREADY_REPLACED');
      const original = (await listReplenishmentProposals(pool, planner)).proposals.find(row => row.id === stale.id);
      assert.equal(original.status, 'APPROVED');
      assert.equal(original.replacementProposalId, replacement.id);
      assert.deepEqual(original.plan, stale.plan);
      const dossier = await getReplenishmentReplacementChain(pool, manager, replacement.id);
      assert.equal(dossier.schemaVersion, 1);
      assert.equal(dossier.proposalId, replacement.id);
      assert.equal(dossier.truncated, false);
      assert.equal(dossier.cycleDetected, false);
      assert.deepEqual(dossier.proposals.map(item => [item.id, item.replacesProposalId, item.replacementProposalId, item.status]), [
        [stale.id, null, replacement.id, 'APPROVED'], [replacement.id, stale.id, null, 'PENDING'],
      ]);
      assert.equal(dossier.proposals[0].reviewedBy, manager.id);
      assert.equal(dossier.proposals[1].selectedId, replacement.plan.selection.selectedId);
      assert.deepEqual((await getReplenishmentReplacementChain(pool, planner, stale.id)).proposals, dossier.proposals);
      await assert.rejects(getReplenishmentReplacementChain(pool, otherBranch, stale.id), { code: 'REPLENISHMENT_NOT_FOUND' });
      const comparison = await compareReplenishmentReplacement(pool, manager, stale.id.toUpperCase());
      assert.equal(comparison.schemaVersion, 1);
      assert.equal(new Date(comparison.comparedAt).toISOString(), comparison.comparedAt);
      assert.deepEqual([comparison.original.id, comparison.replacement.id], [stale.id, replacement.id]);
      assert.deepEqual([comparison.original.status, comparison.replacement.status], ['APPROVED', 'PENDING']);
      assert.deepEqual([comparison.original.asOf, comparison.replacement.asOf], [stale.scenario.asOf, replacement.scenario.asOf]);
      assert.equal(comparison.original.selectedId, stale.plan.selection.selectedId);
      assert.deepEqual(comparison.filters, { differenceStatus: null });
      assert.ok(comparison.suggestionDiff.summary.changed > 0);
      const kitDiff = comparison.suggestionDiff.rows.find(row => row.sku === 'KIT' && row.action === 'MANUFACTURE');
      assert.equal(kitDiff.status, 'CHANGED');
      assert.deepEqual([kitDiff.before.quantity, kitDiff.after.quantity], [3, 2]);
      const additions = await compareReplenishmentReplacement(pool, planner, stale.id, { differenceStatus: 'ADDED' });
      assert.deepEqual(additions.suggestionDiff, { ...comparison.suggestionDiff, rows: [], filteredCount: 0, truncated: false });
      assert.deepEqual(additions.filters, { differenceStatus: 'ADDED' });
      await assert.rejects(compareReplenishmentReplacement(pool, otherBranch, stale.id), { code: 'REPLENISHMENT_NOT_FOUND' });
      await assert.rejects(compareReplenishmentReplacement(pool, requester, stale.id), { code: 'REPLENISHMENT_ACCESS_DENIED' });
      await assert.rejects(compareReplenishmentReplacement(pool, planner, replacement.id), { code: 'REPLENISHMENT_REPLACEMENT_NOT_FOUND' });
      await assert.rejects(compareReplenishmentReplacement(pool, planner, stale.id, { differenceStatus: 'OTHER' }),
        { code: 'INVALID_REPLENISHMENT_DIFFERENCE_STATUS' });
      await pool.query("UPDATE erp_stock_position SET on_hand = 2 WHERE company_id = 'horizonte' AND branch_id = 'horizonte-sp' AND sku = 'KIT'");
      assert.deepEqual((await compareReplenishmentReplacement(pool, planner, stale.id)).suggestionDiff, comparison.suggestionDiff);
      await assert.rejects(produce(stale.id, randomUUID()), { code: 'REPLENISHMENT_ALREADY_REPLACED' });
      await assert.rejects(buy(stale.id, randomUUID()), { code: 'REPLENISHMENT_ALREADY_REPLACED' });
    });

    const legacyId = randomUUID();
    const manualId = randomUUID();
    await pool.query(`INSERT INTO erp_replenishment_proposal (id, company_id, branch_id, reference, reason, scenario, plan, created_by)
      SELECT $2::uuid, company_id, branch_id, 'RP-LEGADO', reason, scenario, plan #- '{selection,replay}', created_by
      FROM erp_replenishment_proposal WHERE id = $1
      UNION ALL
      SELECT $3::uuid, company_id, branch_id, 'RP-MANUAL', reason, scenario, plan - 'selection', created_by
      FROM erp_replenishment_proposal WHERE id = $1`, [proposal.id, legacyId, manualId]);
    assert.equal((await recheck(planner, legacyId)).reason, 'ORIGINAL_INPUTS_UNAVAILABLE');
    assert.equal((await recheck(planner, manualId)).reason, 'NOT_SELECTED_PROPOSAL');
    const legacyChain = await getReplenishmentReplacementChain(pool, planner, legacyId);
    assert.deepEqual(legacyChain.proposals.map(row => [row.id, row.replacesProposalId, row.replacementProposalId]), [[legacyId, null, null]]);
    await assert.rejects(getReplenishmentReplacementChain(null, { ...planner, role: 'requester' }, manualId),
      { code: 'REPLENISHMENT_ACCESS_DENIED' });
    await selectionTest.test('histórico limita a cadeia e identifica ciclos sem repetir propostas', async () => {
      const longIds = Array.from({ length: 55 }, () => randomUUID());
      const cycleIds = Array.from({ length: 3 }, () => randomUUID());
      const insertChain = (ids, prefix, wrap) => pool.query(`WITH members AS (
        SELECT id, ordinality AS position, lead(id) OVER (ORDER BY ordinality) AS successor,
          first_value(id) OVER (ORDER BY ordinality) AS first
        FROM unnest($2::uuid[]) WITH ORDINALITY AS candidate(id, ordinality)
      )
      INSERT INTO erp_replenishment_proposal (id, company_id, branch_id, reference, reason, scenario, plan, created_by, replacement_proposal_id)
      SELECT members.id, source.company_id, source.branch_id, $3 || members.position::text, source.reason,
        source.scenario, source.plan - 'selection', source.created_by, coalesce(members.successor, CASE WHEN $4 THEN members.first END)
      FROM members CROSS JOIN erp_replenishment_proposal source WHERE source.id = $1`, [manualId, ids, prefix, wrap]);
      await insertChain(longIds, 'RP-LONGA-', false);
      const truncated = await getReplenishmentReplacementChain(pool, planner, longIds[27]);
      assert.equal(truncated.truncated, true);
      assert.equal(truncated.cycleDetected, false);
      assert.deepEqual(truncated.proposals.map(row => row.id), longIds.slice(2, 53));
      await insertChain(cycleIds, 'RP-CICLO-', true);
      const cyclic = await getReplenishmentReplacementChain(pool, planner, cycleIds[0]);
      assert.equal(cyclic.truncated, false);
      assert.equal(cyclic.cycleDetected, true);
      assert.equal(cyclic.proposals.length, cycleIds.length);
      assert.deepEqual(new Set(cyclic.proposals.map(row => row.id)), new Set(cycleIds));
    });

    await pool.query("INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('horizonte', 'horizonte-sp', 'CX-01', 1)");
    const changed = await recheck(planner, proposal.id);
    assert.equal(changed.status, 'CHANGED');
    assert.equal(changed.winnerChanged, false);
    assert.equal(changed.suggestionsChanged, true);
    assert.equal(changed.recalculated.suggestions[0].quantity, 1);
    assert.deepEqual(changed.suggestionDiff.summary, { added: 0, removed: 0, changed: 1 });
    assert.equal(changed.suggestionDiff.rows[0].status, 'CHANGED');
    assert.equal(changed.suggestionDiff.rows[0].before.quantity, 2);
    assert.equal(changed.suggestionDiff.rows[0].after.quantity, 1);
    assert.ok(changed.suggestionDiff.rows[0].changedFields.includes('quantity'));
    const recordedSuggestion = proposal.plan.suggestions[0];
    const diffFixtureId = randomUUID();
    const withOldDates = Array.from({ length: 101 }, (_, day) => ({
      ...recordedSuggestion, dueDate: new Date(Date.UTC(2040, 0, 1 + day)).toISOString().slice(0, 10),
    }));
    await pool.query(`INSERT INTO erp_replenishment_proposal (id, company_id, branch_id, reference, reason, scenario, plan, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [diffFixtureId, planner.companyId, planner.branchId, 'RP-DIFF-LIMITE', proposal.reason, proposal.scenario,
      { ...proposal.plan, suggestions: withOldDates }, planner.id]);
    const boundedDiff = (await recheck(planner, diffFixtureId)).suggestionDiff;
    assert.deepEqual(boundedDiff.summary, { added: 1, removed: 101, changed: 0 });
    assert.equal(boundedDiff.rows.length, 100);
    assert.equal(boundedDiff.truncated, true);
    assert.equal(boundedDiff.rows[0].before.quantity, recordedSuggestion.quantity);
    assert.equal(boundedDiff.rows[0].after, null);
    const addedOnly = await recheck(planner, diffFixtureId, { differenceStatus: 'ADDED' });
    assert.deepEqual(addedOnly.filters, { differenceStatus: 'ADDED' });
    assert.deepEqual(addedOnly.suggestionDiff.summary, boundedDiff.summary);
    assert.equal(addedOnly.suggestionDiff.filteredCount, 1);
    assert.equal(addedOnly.suggestionDiff.truncated, false);
    assert.deepEqual(addedOnly.suggestionDiff.rows.map(row => row.status), ['ADDED']);
    const removedOnly = await recheck(planner, diffFixtureId, { differenceStatus: 'REMOVED' });
    assert.equal(removedOnly.suggestionDiff.filteredCount, 101);
    assert.equal(removedOnly.suggestionDiff.truncated, true);
    await assert.rejects(recheck(planner, diffFixtureId, { differenceStatus: 'UNKNOWN' }),
      { code: 'INVALID_REPLENISHMENT_DIFFERENCE_STATUS', statusCode: 400 });
    await assert.rejects(review(manager, proposal.id), { code: 'REPLENISHMENT_SELECTION_CHANGED', statusCode: 409 });
    const pendingOriginal = await createSelected({ ...proposalInput, reference: 'RP-PENDENTE-SUBSTITUIR',
      selection: { ...selectionScenario, demands: [{ ...demands[0], quantity: 3 }] } });

    await pool.query("UPDATE erp_stock_position SET on_hand = 2 WHERE company_id = 'horizonte' AND branch_id = 'horizonte-sp' AND sku = 'CX-01'");
    const tiedNow = await recheck(planner, proposal.id);
    assert.equal(tiedNow.status, 'CHANGED');
    assert.equal(tiedNow.recalculated.status, 'TIE');
    assert.deepEqual(tiedNow.recalculated.bestIds, ['SLOW', 'FAST']);
    assert.equal(tiedNow.winnerChanged, true);
    assert.equal(tiedNow.suggestionsChanged, null);
    assert.equal(tiedNow.suggestionDiff, null);
    await assert.rejects(review(manager, proposal.id), { code: 'REPLENISHMENT_SELECTION_CHANGED', statusCode: 409 });
    await assert.rejects(replace(planner, proposal.id, 'RP-EMPATADA'), { code: 'REPLENISHMENT_SELECTION_NOT_UNIQUE' });
    const pendingReplacement = await replace(planner, pendingOriginal.id, 'RP-PENDENTE-ATUALIZADA');
    assert.equal(pendingReplacement.plan.selection.replacesProposalId, pendingOriginal.id);
    await assert.rejects(review(manager, pendingOriginal.id), { code: 'REPLENISHMENT_ALREADY_REPLACED' });
    assert.equal((await review(manager, pendingOriginal.id, 'reject')).status, 'REJECTED');
    const mixedBatch = await recheckBatch(planner, [pendingOriginal.id, proposal.id, legacyId, manualId]);
    assert.deepEqual(mixedBatch.summary, { total: 4, match: 0, changed: 1, unavailable: 3 });
    assert.deepEqual(mixedBatch.proposals.map(row => [row.selectionStatus, row.reason, row.recalculatedStatus]), [
      ['UNAVAILABLE', 'PROPOSAL_REPLACED', null],
      ['CHANGED', null, 'TIE'],
      ['UNAVAILABLE', 'ORIGINAL_INPUTS_UNAVAILABLE', null],
      ['UNAVAILABLE', 'NOT_SELECTED_PROPOSAL', null],
    ]);

    await pool.query("UPDATE erp_product SET active = false WHERE company_id = 'horizonte' AND sku = 'CX-01'");
    const rejected = await recheck(planner, proposal.id);
    assert.equal(rejected.reason, 'RECALCULATION_REJECTED');
    assert.equal(rejected.recalculationError.code, 'PLANNING_PRODUCT_UNAVAILABLE');
    await assert.rejects(review(manager, proposal.id), { code: 'REPLENISHMENT_SELECTION_UNAVAILABLE', statusCode: 409 });
    const stored = (await listReplenishmentProposals(pool, planner)).proposals.find(row => row.id === proposal.id);
    assert.deepEqual(stored, proposal);
    assert.equal((await review(manager, proposal.id, 'reject')).status, 'REJECTED');
    assert.equal((await review(manager, legacyId)).status, 'APPROVED');
    assert.equal((await review(manager, manualId)).status, 'APPROVED');
  });

  await t.test('consolida compras pendentes por horizonte, desconta recebimentos vigentes e preserva escopo', async () => {
    const asOf = '2026-12-20';
    const through = '2026-12-26';
    const sku = 'COMPRA-PLANEJADA';
    const scope = { sku, asOf, through };
    const supplierA = randomUUID();
    const supplierB = randomUUID();
    const scheduled = { status: 'PARTIALLY_RECEIVED', revision: 2, deliveryDueDate: through,
      supplier: 'Fornecedor Alfa', supplierPartner: { id: supplierA },
      items: [{ sku, quantity: 12 }], receipts: [
        { status: 'RECORDED', items: [{ sku, quantity: 5 }] },
        { status: 'REVERSED', items: [{ sku, quantity: 3 }] },
      ] };
    async function insert(snapshot, branch = planner.branchId) {
      const id = randomUUID();
      await pool.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
        [id, planner.companyId, branch, snapshot]);
      return id;
    }
    const id = await insert(scheduled);
    const supplierBFields = { supplier: 'Fornecedor Beta', supplierPartner: { id: supplierB } };
    await insert({ ...scheduled, ...supplierBFields, deliveryDueDate: '2026-12-19' });
    await insert({ ...scheduled, deliveryDueDate: null, supplierPartner: undefined });
    await insert({ ...scheduled, deliveryDueDate: '2026-12-27' });
    await insert({ ...scheduled, status: 'SUBMITTED' });
    await insert(scheduled, 'horizonte-mg');
    const limit = Number.MAX_SAFE_INTEGER;
    await pool.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
      SELECT gen_random_uuid(), $1, $2, $3 FROM generate_series(1, 101)`,
    [planner.companyId, planner.branchId,
      { ...scheduled, ...supplierBFields, deliveryDueDate: asOf, status: 'APPROVED', items: [{ sku, quantity: limit }], receipts: [] }]);
    const result = await listMaterialPurchaseReceipts(pool, manager, scope);
    assert.equal(result.truncated, true);
    assert.equal(result.orders.length, 100);
    assert.ok(!result.orders.some(order => order.purchaseId === id));
    assert.deepEqual(result.summary, [
      { status: 'IN_HORIZON', orderCount: '102', remainingQuantity: String(101n * BigInt(limit) + 7n) },
      { status: 'OVERDUE', orderCount: '1', remainingQuantity: '7' },
      { status: 'UNDATED', orderCount: '1', remainingQuantity: '7' },
    ]);
    const supplierPage = await listMaterialPurchaseReceipts(pool, planner, {
      ...scope, window: 'OVERDUE', supplierBreakdown: '1', limit: '1',
    });
    assert.equal(supplierPage.orders.length, 1);
    assert.deepEqual(supplierPage.supplierBreakdown, { supplierCount: 3, truncated: false, suppliers: [
      { supplierId: supplierB, supplierName: 'Fornecedor Beta', orderCount: '102',
        inHorizonQuantity: String(101n * BigInt(limit)), overdueQuantity: '7', undatedQuantity: '0' },
      { supplierId: supplierA, supplierName: 'Fornecedor Alfa', orderCount: '1',
        inHorizonQuantity: '7', overdueQuantity: '0', undatedQuantity: '0' },
      { supplierId: null, supplierName: null, orderCount: '1',
        inHorizonQuantity: '0', overdueQuantity: '0', undatedQuantity: '7' },
    ] });
    const supplierReport = await listMaterialPurchaseReceipts(pool, manager, {
      ...scope, supplierId: supplierA.toUpperCase(), demandQuantity: '8', timeline: '1', requiredBy: asOf, limit: '1',
    });
    assert.equal(supplierReport.supplierId, supplierA);
    assert.equal(supplierReport.filteredCount, '1');
    assert.deepEqual(supplierReport.orders.map(row => row.purchaseId), [id]);
    assert.deepEqual(supplierReport.coverage, { demandQuantity: '8', inHorizonQuantity: '7',
      uncoveredQuantity: '1', status: 'PARTIAL' });
    assert.equal(supplierReport.coverageByRequiredDate.quantityThroughDate, '0');
    assert.deepEqual(supplierReport.coverageTimeline.dates.map(row => row.date), [through]);
    await assert.rejects(listMaterialPurchaseReceipts(pool, manager, { ...scope, supplierId: supplierB, cursor: id }),
      { code: 'INVALID_MATERIAL_RECEIPT_CURSOR' });
    const firstPage = await listMaterialPurchaseReceipts(pool, manager, { ...scope, limit: '100' });
    assert.deepEqual(firstPage.orders, result.orders);
    assert.equal(firstPage.filteredCount, '104');
    assert.equal(firstPage.nextCursor, firstPage.orders.at(-1).purchaseId);
    const secondPage = await listMaterialPurchaseReceipts(pool, manager, { ...scope, limit: '100', cursor: firstPage.nextCursor.toUpperCase() });
    assert.equal(secondPage.orders.length, 4);
    assert.deepEqual(secondPage.orders.slice(-2).map(row => [row.purchaseId === id, row.dueDate]), [[true, through], [false, null]]);
    assert.equal(new Set([...firstPage.orders, ...secondPage.orders].map(row => row.purchaseId)).size, 104);
    assert.equal(secondPage.nextCursor, null);
    assert.equal(secondPage.filteredCount, '104');
    assert.deepEqual(secondPage.summary, result.summary);
    const undatedId = secondPage.orders.at(-1).purchaseId;
    const terminal = await listMaterialPurchaseReceipts(pool, manager, { ...scope, window: 'UNDATED', cursor: undatedId, limit: '1' });
    assert.deepEqual(terminal, { ...result, window: 'UNDATED', orders: [], truncated: false, filteredCount: '1', nextCursor: null });
    await assert.rejects(listMaterialPurchaseReceipts(pool, manager, { ...scope, window: 'OVERDUE', cursor: undatedId }),
      { code: 'INVALID_MATERIAL_RECEIPT_CURSOR' });
    await assert.rejects(listMaterialPurchaseReceipts(pool, { ...manager, branchId: 'horizonte-mg' }, { ...scope, cursor: undatedId }),
      { code: 'INVALID_MATERIAL_RECEIPT_CURSOR' });
    await assert.rejects(listMaterialPurchaseReceipts(null, manager, { ...scope, limit: '101' }), { code: 'INVALID_MATERIAL_RECEIPT_LIMIT' });
    assert.equal(result.coverage, undefined);
    assert.equal(result.coverageDate, undefined);
    assert.equal(result.coverageTimeline, undefined);
    assert.equal(result.coverageByRequiredDate, undefined);
    const inHorizon = 101n * BigInt(limit) + 7n;
    const single = await listMaterialPurchaseReceipts(pool, planner, { ...scope, window: 'OVERDUE', demandQuantity: String(inHorizon + 2n) });
    assert.equal(single.truncated, false);
    assert.equal(single.orders[0].receivedQuantity, '5');
    assert.equal(single.orders[0].remainingQuantity, '7');
    assert.deepEqual(single.summary, result.summary);
    assert.deepEqual(single.coverage, { demandQuantity: String(inHorizon + 2n), inHorizonQuantity: String(inHorizon),
      uncoveredQuantity: '2', status: 'PARTIAL' });
    assert.equal(single.coverageDate, null);
    const firstDayQuantity = inHorizon - 7n;
    const coveredAtStart = await listMaterialPurchaseReceipts(pool, planner, { ...scope, demandQuantity: String(firstDayQuantity) });
    assert.deepEqual(coveredAtStart.coverageDate, { date: asOf, quantityBeforeDate: '0', quantityThroughDate: String(firstDayQuantity) });
    const demandQuantity = String(firstDayQuantity + 1n);
    const coveredLater = await listMaterialPurchaseReceipts(pool, planner, { ...scope, window: 'UNDATED',
      demandQuantity, timeline: '1', requiredBy: asOf });
    assert.equal(coveredLater.orders.length, 1);
    assert.deepEqual(coveredLater.coverageDate, { date: through, quantityBeforeDate: String(firstDayQuantity), quantityThroughDate: String(inHorizon) });
    assert.deepEqual(coveredLater.coverageTimeline, { dateCount: 2, truncated: false, dates: [
      { date: asOf, expectedQuantity: String(firstDayQuantity), cumulativeQuantity: String(firstDayQuantity), uncoveredQuantity: '1' },
      { date: through, expectedQuantity: '7', cumulativeQuantity: String(inHorizon), uncoveredQuantity: '0' },
    ] });
    const onTime = { requiredBy: asOf, quantityThroughDate: String(firstDayQuantity), quantityAfterDate: '7',
      uncoveredQuantity: '1', status: 'PARTIAL' };
    assert.deepEqual(coveredLater.coverageByRequiredDate, onTime);
    assert.equal(coveredLater.coverage.status, 'COVERED');
    const unfiltered = await listMaterialPurchaseReceipts(pool, planner, { ...scope, demandQuantity, requiredBy: asOf });
    assert.equal(unfiltered.truncated, true);
    assert.deepEqual(unfiltered.coverageByRequiredDate, onTime);
    const throughDeadline = await listMaterialPurchaseReceipts(pool, planner, { ...scope, demandQuantity, requiredBy: through });
    assert.deepEqual(throughDeadline.coverageByRequiredDate, { requiredBy: through, quantityThroughDate: String(inHorizon),
      quantityAfterDate: '0', uncoveredQuantity: '0', status: 'COVERED' });
    const isolated = await listMaterialPurchaseReceipts(pool, { ...planner, branchId: 'horizonte-mg' }, { ...scope, demandQuantity: '6' });
    assert.deepEqual(isolated.summary, [{ status: 'IN_HORIZON', orderCount: '1', remainingQuantity: '7' }]);
    assert.deepEqual(isolated.coverage, { demandQuantity: '6', inHorizonQuantity: '7', uncoveredQuantity: '0', status: 'COVERED' });
    assert.deepEqual(isolated.coverageDate, { date: through, quantityBeforeDate: '0', quantityThroughDate: '7' });
    const lateInIsolatedBranch = await listMaterialPurchaseReceipts(pool, { ...planner, branchId: 'horizonte-mg' },
      { ...scope, demandQuantity: '6', requiredBy: asOf });
    assert.deepEqual(lateInIsolatedBranch.coverageByRequiredDate, { requiredBy: asOf, quantityThroughDate: '0',
      quantityAfterDate: '7', uncoveredQuantity: '6', status: 'NO_PURCHASE_RECEIPTS' });
    const noPurchases = await listMaterialPurchaseReceipts(pool, planner, { ...scope, sku: 'SEM-COMPRA', demandQuantity: 4, timeline: '1' });
    assert.deepEqual(noPurchases.coverage, { demandQuantity: '4', inHorizonQuantity: '0', uncoveredQuantity: '4', status: 'NO_PURCHASE_RECEIPTS' });
    assert.equal(noPurchases.coverageDate, null);
    assert.deepEqual(noPurchases.coverageTimeline, { dateCount: 0, truncated: false, dates: [] });
    const capacitySku = 'COMPRA-POR-FORNECEDOR';
    await pool.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
      SELECT gen_random_uuid(), $1, $2, jsonb_build_object('status', 'APPROVED', 'revision', 1, 'deliveryDueDate', $3::text,
        'supplierPartner', jsonb_build_object('id', gen_random_uuid()), 'supplier', 'Fornecedor ' || supplier,
        'items', jsonb_build_array(jsonb_build_object('sku', $4::text, 'quantity', supplier)), 'receipts', '[]'::jsonb)
      FROM generate_series(1, 101) AS supplier`, [planner.companyId, planner.branchId, asOf, capacitySku]);
    const capacity = await listMaterialPurchaseReceipts(pool, planner, { ...scope, sku: capacitySku, supplierBreakdown: '1', limit: '1' });
    assert.equal(capacity.filteredCount, '101');
    assert.equal(capacity.supplierBreakdown.supplierCount, 101);
    assert.equal(capacity.supplierBreakdown.truncated, true);
    assert.equal(capacity.supplierBreakdown.suppliers.length, 100);
    assert.equal(capacity.supplierBreakdown.suppliers[0].inHorizonQuantity, '101');
    assert.equal(capacity.supplierBreakdown.suppliers.at(-1).inHorizonQuantity, '2');
    assert.deepEqual(capacity.summary, [{ status: 'IN_HORIZON', orderCount: '101', remainingQuantity: '5151' }]);
    await assert.rejects(listMaterialPurchaseReceipts(null, planner, { ...scope, timeline: '1' }),
      { code: 'INVALID_MATERIAL_RECEIPT_TIMELINE' });
    await assert.rejects(listMaterialPurchaseReceipts(null, planner, { ...scope, requiredBy: asOf }),
      { code: 'INVALID_MATERIAL_RECEIPT_REQUIRED_BY' });
    for (const requiredBy of ['2026-12-19', '2026-12-27', '2026-12-40', [asOf]]) {
      await assert.rejects(listMaterialPurchaseReceipts(null, planner, { ...scope, demandQuantity, requiredBy }),
        { code: 'INVALID_MATERIAL_RECEIPT_REQUIRED_BY' });
    }
    for (const demandQuantity of ['0', '1.5', '1\n', [], 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(listMaterialPurchaseReceipts(null, planner, { ...scope, demandQuantity }),
        { code: 'INVALID_MATERIAL_RECEIPT_DEMAND' });
    }
  });
});
