import assert from 'node:assert/strict';
import test from 'node:test';
import { planMaterialRequirements } from './index.mjs';

const asOf = '2026-12-10';

test('combina componentes partilhados antes de compensar estoque e recebimentos', () => {
  const input = {
    asOf,
    demands: [
      { sku: 'A', quantity: 10, dueDate: '2026-12-14', reference: 'V-1' },
      { sku: 'B', quantity: 2, dueDate: '2026-12-13', reference: 'V-2' },
    ],
    stock: [{ sku: 'A', onHand: 5, reserved: 1 }, { sku: 'X', onHand: 4, reserved: 1 }],
    boms: [
      { sku: 'A', outputQuantity: 2, components: [{ sku: 'X', quantity: 2 }] },
      { sku: 'B', components: [{ sku: 'X', quantity: 4 }] },
    ],
    policies: [{ sku: 'A', leadTimeDays: 2 }, { sku: 'B', leadTimeDays: 1 }, { sku: 'X', leadTimeDays: 2, safetyStock: 2 }],
    scheduledReceipts: [{ sku: 'X', quantity: 2, dueDate: '2026-12-12', reference: 'C-1' }],
  };
  const plan = planMaterialRequirements(input);
  assert.deepEqual(planMaterialRequirements(input), plan);
  assert.deepEqual(plan.suggestions.map(({ sku, action, quantity, releaseDate }) => ({ sku, action, quantity, releaseDate })), [
    { sku: 'A', action: 'MANUFACTURE', quantity: 6, releaseDate: '2026-12-12' },
    { sku: 'B', action: 'MANUFACTURE', quantity: 2, releaseDate: '2026-12-12' },
    { sku: 'X', action: 'PURCHASE', quantity: 11, releaseDate: '2026-12-10' },
  ]);
  const requirement = plan.suggestions[2];
  assert.equal(requirement.grossDemand, 14);
  assert.equal(requirement.availableBeforeDemand, 5);
  assert.deepEqual(requirement.sources.map(({ parentSku, quantity }) => [parentSku, quantity]), [['A', 6], ['B', 8]]);
  const periods = plan.items.find(({ sku }) => sku === 'X').periods;
  assert.equal(periods.at(-1).endingAvailable, 2);
  assert.deepEqual(periods.at(-1).receiptSources, [{ reference: 'C-1', quantity: 2 }]);
});

test('usa excedente de lote para demanda posterior e explode apenas lotes efetivamente planeados', () => {
  const plan = planMaterialRequirements({
    asOf,
    demands: [
      { sku: 'A', quantity: 5, dueDate: '2026-12-10' },
      { sku: 'A', quantity: 1, dueDate: '2026-12-11' },
    ],
    boms: [
      { sku: 'A', outputQuantity: 3, components: [{ sku: 'B', quantity: 2 }] },
      { sku: 'B', outputQuantity: 5, components: [{ sku: 'C', quantity: 7 }] },
    ],
    policies: [{ sku: 'A', leadTimeDays: 1 }, { sku: 'B', leadTimeDays: 1 }, { sku: 'C', leadTimeDays: 1 }],
  });
  assert.deepEqual(plan.suggestions.map(({ sku, quantity, dueDate, releaseDate, late }) => ({ sku, quantity, dueDate, releaseDate, late })), [
    { sku: 'A', quantity: 6, dueDate: '2026-12-10', releaseDate: '2026-12-09', late: true },
    { sku: 'B', quantity: 5, dueDate: '2026-12-09', releaseDate: '2026-12-08', late: true },
    { sku: 'C', quantity: 7, dueDate: '2026-12-08', releaseDate: '2026-12-07', late: true },
  ]);
  assert.equal(plan.items[0].periods[1].endingAvailable, 0);
});

test('mantém a falta anterior mesmo quando existe recebimento numa data posterior', () => {
  const plan = planMaterialRequirements({
    asOf,
    demands: [{ sku: 'X', quantity: 2, dueDate: '2026-12-09' }, { sku: 'X', quantity: 5, dueDate: '2026-12-12' }],
    scheduledReceipts: [{ sku: 'X', quantity: 5, dueDate: '2026-12-12' }],
  });
  assert.deepEqual(plan.suggestions.map(({ quantity, dueDate, late }) => ({ quantity, dueDate, late })), [
    { quantity: 2, dueDate: '2026-12-09', late: true },
  ]);
});

test('sugere reposição de segurança para SKU sem demanda', () => {
  const plan = planMaterialRequirements({
    asOf, demands: [], policies: [{ sku: 'X', safetyStock: 3 }],
    stock: [{ sku: 'X', onHand: 4, reserved: 2 }],
  });
  assert.equal(plan.suggestions[0].quantity, 1);
  assert.equal(plan.suggestions[0].grossDemand, 0);
  assert.equal(plan.items[0].openingAvailable, 2);
});

test('rejeita ciclos, explosão que excede a precisão e entradas inválidas', () => {
  assert.throws(() => planMaterialRequirements({
    asOf, demands: [], boms: [{ sku: 'A', components: [{ sku: 'B', quantity: 1 }] }, { sku: 'B', components: [{ sku: 'A', quantity: 1 }] }],
  }), { code: 'MATERIAL_BOM_CYCLE', statusCode: 422 });
  assert.throws(() => planMaterialRequirements({
    asOf, demands: [{ sku: 'A', quantity: Number.MAX_SAFE_INTEGER, dueDate: asOf }],
    boms: [{ sku: 'A', outputQuantity: 2, components: [{ sku: 'X', quantity: 1 }] }],
  }), { code: 'MATERIAL_QUANTITY_OVERFLOW' });
  assert.throws(() => planMaterialRequirements({
    asOf, demands: [{ sku: 'A', quantity: Number.MAX_SAFE_INTEGER, dueDate: asOf }],
    boms: [{ sku: 'A', components: [{ sku: 'X', quantity: 2 }] }],
  }), { code: 'MATERIAL_QUANTITY_OVERFLOW' });
  for (const invalid of [
    { stock: [{ sku: 'X', onHand: 1, reserved: 2 }] },
    { boms: [{ sku: 'X', components: [] }] },
    { boms: [{ sku: 'X', components: [{ sku: 'A', quantity: 1 }, { sku: 'A', quantity: 2 }] }] },
    { demands: [{ sku: 'X', quantity: 1.25, dueDate: asOf }] },
    { demands: [{ sku: 'X', quantity: 1, dueDate: '2026-02-31' }] },
    { scheduledReceipts: [{ sku: 'X', quantity: 1, dueDate: '2026-12-09' }] },
  ]) {
    assert.throws(() => planMaterialRequirements({ asOf, demands: [], ...invalid }), { code: 'INVALID_MATERIAL_PLAN' });
  }
});
