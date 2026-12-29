import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { actOnBillOfMaterials, createBillOfMaterials } from '../manufacturing/index.mjs';
import { actOnManufacturingRouting, createManufacturingRouting } from '../manufacturing/routings.mjs';
import { createPurchaseStore, transaction } from '../platform/store.mjs';
import { planMaterialRequirements } from './index.mjs';
import { convertPurchaseSuggestion, convertReplenishmentSuggestion, createReplenishmentProposal, exportReplenishmentProposals,
  exportReplenishmentPurchaseProposals, listReplenishmentProposals,
  listReplenishmentPurchaseProposals, previewReplenishmentSuggestion, reviewReplenishmentProposal } from './proposals.mjs';

const database = process.env.ERP_TEST_DATABASE_URL;
const planner = { id: 'planner', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'manufacturing_planner' };
const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };
const requester = { ...planner, id: 'requester', role: 'requester' };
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
  await assert.rejects(convertReplenishmentSuggestion(null, manager, randomUUID(), { lineNumber: 1, reason: 'Sem alçada' }),
    { statusCode: 403 });
  await assert.rejects(convertReplenishmentSuggestion(null, planner, randomUUID(), { lineNumber: 1, reason: 'Alteração', quantity: 2 }),
    { code: 'INVALID_REPLENISHMENT_PROPOSAL' });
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
    for (const migration of [
      '../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      '../master-data/005-master-data.sql', '../master-data/008-partner-tax-country.sql',
      '../manufacturing/010-bills-of-materials.sql', '../production/011-production-orders.sql',
      './036-replenishment-proposals.sql', '../production/039-production-reports.sql', '../production/044-production-loss.sql',
      './046-replenishment-conversions.sql', './047-replenishment-purchase-conversions.sql', '../production/048-production-loss-reversal.sql',
      '../manufacturing/050-manufacturing-routings.sql', './185-replenishment-replacement.sql',
    ]) {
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

  await t.test('converte exatamente uma linha aprovada em rascunho e preserva estoque e evidência', async () => {
    const proposal = await transaction(pool, client => createReplenishmentProposal(client, planner, {
      ...input, reference: 'FABRICAR-1', demands: [{ sku: 'KIT', dueDate: '2026-12-23', quantity: 4 }],
    }, (_db, _actor, scenario) => planMaterialRequirements({
      ...scenario, boms: [{ sku: 'KIT', outputQuantity: 1, components: [{ sku: 'CAIXA', quantity: 2 }] }],
    })));
    const makeIndex = proposal.plan.suggestions.findIndex(line => line.action === 'MANUFACTURE') + 1;
    const purchaseIndex = proposal.plan.suggestions.findIndex(line => line.action === 'PURCHASE') + 1;
    assert.ok(makeIndex > 0 && purchaseIndex > 0);
    const convert = (actor, lineNumber = makeIndex) => transaction(pool, client =>
      convertReplenishmentSuggestion(client, actor, proposal.id, { lineNumber, reason: 'Fabricar o lote aprovado' }));
    const preview = (actor = planner, lineNumber = makeIndex) => transaction(pool, async client => {
      await client.query('SET TRANSACTION READ ONLY');
      const { rows: [{ startedAt }] } = await client.query('SELECT transaction_timestamp() AS "startedAt"');
      const report = await previewReplenishmentSuggestion(client, actor, proposal.id, { lineNumber, reason: 'Fabricar o lote aprovado' });
      assert.equal(report.checkedAt, startedAt.toISOString());
      return report;
    }, { consistentSnapshot: true });
    await assert.rejects(convert(planner), { code: 'REPLENISHMENT_NOT_APPROVED' });
    assert.equal((await preview()).blocker.code, 'REPLENISHMENT_NOT_APPROVED');
    await assert.rejects(convert({ ...planner, branchId: 'horizonte-mg' }), { statusCode: 404 });
    await assert.rejects(preview({ ...planner, branchId: 'horizonte-mg' }), { statusCode: 404 });
    await assert.rejects(preview(manager), { statusCode: 403 });
    await review(manager, proposal.id, 'approve');
    await assert.rejects(convert(planner, purchaseIndex), { code: 'REPLENISHMENT_NOT_MANUFACTURE' });
    assert.equal((await preview(planner, purchaseIndex)).blocker.code, 'REPLENISHMENT_NOT_MANUFACTURE');
    await assert.rejects(convert(planner), { code: 'PRODUCTION_BOM_UNAVAILABLE' });
    assert.equal((await preview()).blocker.code, 'PRODUCTION_BOM_UNAVAILABLE');

    await pool.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'KIT', 'Kit', 'UN'), ('horizonte', 'CAIXA', 'Caixa', 'CX')");
    const bill = await transaction(pool, client => createBillOfMaterials(client, planner, {
      sku: 'KIT', components: [{ sku: 'CAIXA', quantity: 2 }],
    }));
    await transaction(pool, client => actOnBillOfMaterials(client, manager, bill.id, 'activate', { reason: 'Estrutura conferida' }));
    const beforeStock = await preview();
    assert.equal(beforeStock.draft.routing, null);
    assert.deepEqual(beforeStock.stock, {
      branchId: planner.branchId, scope: 'BRANCH_AGGREGATE',
      components: [{ sku: 'CAIXA', unit: 'CX', quantityPerUnit: '2', positionRecorded: false, onHand: '0', reserved: '0', unreserved: '0', shortfall: '8' }],
      summary: { covered: 0, shortWithPosition: 0, withoutPosition: 1 },
    });
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM erp_stock_position')).rows[0].count, 0);
    const routing = await transaction(pool, client => createManufacturingRouting(client, planner, {
      sku: 'KIT', steps: [{ description: 'Montar o kit', durationMinutes: 20 }],
    }));
    await transaction(pool, client => actOnManufacturingRouting(client, manager, routing.id, 'activate', { reason: 'Roteiro conferido' }));
    await pool.query("UPDATE erp_product SET active = false WHERE company_id = 'horizonte' AND sku = 'CAIXA'");
    assert.equal((await preview()).blocker.code, 'PRODUCTION_PRODUCT_INACTIVE');
    await pool.query("UPDATE erp_product SET active = true WHERE company_id = 'horizonte' AND sku = 'CAIXA'");
    await pool.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand, reserved)
      VALUES ('horizonte', 'horizonte-sp', 'CAIXA', 7, 2), ('horizonte', 'horizonte-mg', 'CAIXA', 900, 0)`);
    const expectedDraft = { sku: 'KIT', quantity: 4, billId: bill.id, billRevision: bill.revision,
      components: [{ sku: 'CAIXA', quantity: 8 }], routing: { id: routing.id, revision: routing.revision, stepCount: 1 } };
    const { checkedAt, ...previewReport } = await preview();
    assert.match(checkedAt, /Z$/);
    const { dueDate, releaseDate } = proposal.plan.suggestions[makeIndex - 1];
    assert.deepEqual(previewReport, { schemaVersion: 1, proposalId: proposal.id, lineNumber: makeIndex,
      branchId: planner.branchId, proposalReference: proposal.reference, schedule: { dueDate, releaseDate },
      ready: true, blocker: null, draft: expectedDraft, stock: {
        branchId: planner.branchId, scope: 'BRANCH_AGGREGATE',
        components: [{ sku: 'CAIXA', unit: 'CX', quantityPerUnit: '2', positionRecorded: true, onHand: '7', reserved: '2', unreserved: '5', shortfall: '3' }],
        summary: { covered: 0, shortWithPosition: 1, withoutPosition: 0 },
      } });
    await pool.query("UPDATE erp_stock_position SET on_hand = 0, reserved = 0 WHERE branch_id = 'horizonte-sp'");
    const zeroStock = (await preview()).stock;
    assert.deepEqual(zeroStock.components, [
      { sku: 'CAIXA', unit: 'CX', quantityPerUnit: '2', positionRecorded: true, onHand: '0', reserved: '0', unreserved: '0', shortfall: '8' },
    ]);
    assert.deepEqual(zeroStock.summary, { covered: 0, shortWithPosition: 1, withoutPosition: 0 });
    await pool.query("UPDATE erp_stock_position SET on_hand = 8 WHERE branch_id = 'horizonte-sp'");
    assert.deepEqual((await preview()).stock.summary, { covered: 1, shortWithPosition: 0, withoutPosition: 0 });
    await pool.query("UPDATE erp_stock_position SET on_hand = 7, reserved = 2 WHERE branch_id = 'horizonte-sp'");
    const results = await Promise.allSettled([convert(planner), convert(planner)]);
    const { order, conversion } = results.find(result => result.status === 'fulfilled').value;
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'REPLENISHMENT_ALREADY_CONVERTED');
    assert.equal(order.sku, 'KIT');
    assert.equal(order.quantity, 4);
    assert.equal(order.status, 'DRAFT');
    assert.equal(order.billId, bill.id);
    assert.equal(order.releasedAt, null);
    assert.deepEqual(order.components, [{ sku: 'CAIXA', quantity: 8 }]);
    assert.equal(order.routing.id, expectedDraft.routing.id);
    assert.equal((await preview()).blocker.code, 'REPLENISHMENT_ALREADY_CONVERTED');
    assert.equal(conversion.productionOrderId, order.id);
    const { proposals } = await listReplenishmentProposals(pool, manager);
    const linked = proposals.find(item => item.id === proposal.id);
    assert.deepEqual(linked.plan, proposal.plan);
    assert.equal(linked.productionConversions[0].productionOrderId, order.id);
    assert.equal(linked.productionConversions[0].lineNumber, makeIndex);
    const rows = await pool.query(`SELECT (SELECT count(*)::int FROM erp_production_order) AS orders,
      (SELECT count(*)::int FROM erp_stock_movement) AS movements`);
    assert.deepEqual(rows.rows[0], { orders: 1, movements: 0 });
    await assert.rejects(pool.query('DELETE FROM erp_replenishment_production_conversion WHERE proposal_id = $1', [proposal.id]),
      /append-only/);
  });

  await t.test('converte sugestão de compra em requisição do solicitante, com fornecedor cadastrado e vínculo único', async () => {
    const supplierId = randomUUID();
    await pool.query(
      "INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES ($1, 'horizonte', 'Fornecedor piloto', '11222333000181', 'supplier')",
      [supplierId],
    );
    onHand = 9;
    const proposal = await create(planner, { ...input, reference: 'COMPRAR-1' });
    const store = createPurchaseStore(pool);
    const purchaseInput = { lineNumber: 1, supplierId, unitPriceMinor: 250, currency: 'BRL', reason: 'Compra aprovada no planejamento' };
    const draft = (client, actor, payload) => store.mutateWithClient(client, { actor, action: 'create', payload, key: randomUUID() });
    const convert = (actor, payload = purchaseInput) => transaction(pool, client =>
      convertPurchaseSuggestion(client, actor, proposal.id, payload, draft));
    await assert.rejects(convert(planner), { statusCode: 403 });
    await assert.rejects(convert(requester), { code: 'REPLENISHMENT_NOT_APPROVED' });
    await review(manager, proposal.id, 'approve');
    await assert.rejects(convert({ ...requester, branchId: 'horizonte-mg' }), { statusCode: 404 });
    await assert.rejects(convert(requester, { ...purchaseInput, supplierId: randomUUID() }), { code: 'SUPPLIER_NOT_FOUND' });
    const [first, second] = await Promise.allSettled([convert(requester), convert(requester)]);
    const { purchase, conversion } = [first, second].find(result => result.status === 'fulfilled').value;
    assert.equal([first, second].find(result => result.status === 'rejected').reason.code, 'REPLENISHMENT_ALREADY_CONVERTED');
    assert.equal(purchase.status, 'DRAFT');
    assert.equal(purchase.requesterId, requester.id);
    assert.equal(purchase.supplierPartner.id, supplierId);
    assert.equal(purchase.totalMinor, 750);
    assert.equal(conversion.purchaseId, purchase.id);
    const registry = await listReplenishmentPurchaseProposals(pool, requester);
    const { proposals } = registry;
    const listed = proposals.find(item => item.id === proposal.id);
    assert.deepEqual(listed.lines, [{ lineNumber: 1, sku: 'CAIXA', quantity: 3, dueDate: '2026-12-23', releaseDate: '2026-12-23' }]);
    assert.equal(listed.purchaseConversions[0].purchaseId, purchase.id);
    assert.ok(!('scenario' in listed));
    assert.deepEqual(await exportReplenishmentPurchaseProposals(pool, requester), { schemaVersion: 1, ...registry });
    const convertedFilters = { sku: 'CAIXA', conversionStatus: 'CONVERTED' };
    const convertedRegistry = await listReplenishmentPurchaseProposals(pool, requester, convertedFilters);
    assert.deepEqual(convertedRegistry.filters, convertedFilters);
    assert.deepEqual(convertedRegistry.proposals.find(item => item.id === proposal.id), listed);
    assert.ok(convertedRegistry.proposals.every(item => item.lines.every(line => line.sku === 'CAIXA'
      && item.purchaseConversions.some(link => link.lineNumber === line.lineNumber))));
    assert.deepEqual(await exportReplenishmentPurchaseProposals(pool, requester, convertedFilters), { schemaVersion: 1, ...convertedRegistry });
    const pendingRegistry = await listReplenishmentPurchaseProposals(pool, requester, { ...convertedFilters, conversionStatus: 'PENDING' });
    assert.ok(!pendingRegistry.proposals.some(item => item.id === proposal.id));
    assert.ok(pendingRegistry.proposals.every(item => item.purchaseConversions.length === 0));
    assert.deepEqual((await listReplenishmentPurchaseProposals(pool, requester, { sku: 'OUTRO' })).proposals, []);
    await assert.rejects(listReplenishmentPurchaseProposals(null, requester, { conversionStatus: 'INVALID' }),
      { code: 'INVALID_REPLENISHMENT_PURCHASE_CONVERSION_STATUS' });
    assert.deepEqual(await exportReplenishmentPurchaseProposals(pool, { ...requester, branchId: 'horizonte-mg' }), {
      schemaVersion: 1, proposals: [], truncated: false,
    });
    await assert.rejects(exportReplenishmentPurchaseProposals(pool, planner), { code: 'REPLENISHMENT_ACCESS_DENIED' });
    const { rows: [counts] } = await pool.query(
      `SELECT (SELECT count(*)::int FROM erp_purchase) AS purchases,
              (SELECT count(*)::int FROM erp_purchase_action) AS actions,
              (SELECT count(*)::int FROM erp_stock_movement) AS stock`,
    );
    assert.deepEqual(counts, { purchases: 1, actions: 1, stock: 0 });
    await assert.rejects(pool.query('DELETE FROM erp_replenishment_purchase_conversion WHERE proposal_id = $1', [proposal.id]), /append-only/);
    const sent = await store.mutate({ actor: requester, id: purchase.id, action: 'submit', payload: {}, key: randomUUID() });
    assert.equal(sent.status, 'SUBMITTED');
  });

  await t.test('filtra antes do limite e preserva escopo e prioridade da fila geral', async () => {
    const replacedId = randomUUID();
    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by)
      SELECT gen_random_uuid(), company_id, branch_id, 'PENDENTE-' || sequence, reason, scenario,
        CASE WHEN sequence = 1 THEN plan || jsonb_build_object('selection', jsonb_build_object('replacesProposalId', $2::uuid))
          ELSE plan END, created_by
      FROM erp_replenishment_proposal CROSS JOIN generate_series(1, 101) AS quantity(sequence)
      WHERE id = $1`, [original.id, replacedId]);
    const unfiltered = await listReplenishmentProposals(pool, manager);
    assert.equal(unfiltered.truncated, true);
    assert.equal(unfiltered.total, '104');
    assert.equal(unfiltered.proposals.length, 100);
    assert.ok(unfiltered.proposals.every(row => row.status === 'PENDING'));
    const firstPage = await listReplenishmentProposals(pool, manager, { limit: '50' });
    const secondSelection = { limit: '50', cursor: firstPage.nextCursor.toUpperCase() };
    const secondPage = await listReplenishmentProposals(pool, manager, secondSelection);
    const finalPage = await listReplenishmentProposals(pool, manager, { limit: '50', cursor: secondPage.nextCursor });
    const pages = [firstPage, secondPage, finalPage];
    assert.deepEqual(pages.map(page => [page.proposals.length, page.total, page.truncated]),
      [[50, '104', true], [50, '104', true], [4, '104', false]]);
    assert.equal(finalPage.nextCursor, null);
    assert.equal(new Set(pages.flatMap(page => page.proposals.map(proposal => proposal.id))).size, 104);
    assert.deepEqual(await exportReplenishmentProposals(pool, manager, secondSelection), {
      schemaVersion: 1, filters: { status: null, limit: 50, cursor: firstPage.nextCursor }, ...secondPage,
    });
    await assert.rejects(listReplenishmentProposals(pool, remote, secondSelection), { code: 'INVALID_REPLENISHMENT_CURSOR' });
    await assert.rejects(listReplenishmentProposals(pool, manager, { limit: '101' }), { code: 'INVALID_REPLENISHMENT_LIMIT' });
    const reviewed = await listReplenishmentProposals(pool, planner, { status: success.value.status });
    assert.equal(reviewed.truncated, false);
    assert.ok(reviewed.proposals.some(row => row.id === original.id));
    assert.ok(reviewed.proposals.every(row => row.status === success.value.status));
    assert.deepEqual(await listReplenishmentProposals(pool, remote, { status: success.value.status }),
      { proposals: [], truncated: false, total: '0' });
    await assert.rejects(listReplenishmentProposals(pool, manager, { status: 'ALL' }), { code: 'INVALID_REPLENISHMENT_STATUS' });
    await assert.rejects(listReplenishmentProposals(pool, requester, { status: 'PENDING' }), { statusCode: 403 });
    const selection = { status: success.value.status };
    assert.deepEqual(await exportReplenishmentProposals(pool, manager), { schemaVersion: 1, filters: { status: null }, ...unfiltered });
    const documentSelection = { reference: ` ${original.reference.toLowerCase()} `, sku: ' CAIXA ' };
    const matching = await listReplenishmentProposals(pool, planner, documentSelection);
    assert.deepEqual(matching.proposals.map(row => row.id), [original.id]);
    assert.equal(matching.total, '1');
    assert.equal(matching.truncated, false);
    assert.deepEqual(await exportReplenishmentProposals(pool, planner, documentSelection), {
      schemaVersion: 1, filters: { status: null, reference: original.reference.toLowerCase(), sku: 'CAIXA' }, ...matching,
    });
    const { reviewedAt } = matching.proposals[0];
    const reviewedDay = reviewedAt.toISOString().slice(0, 10);
    const previousDay = new Date(reviewedAt.getTime() - 86_400_000).toISOString().slice(0, 10);
    const followingDay = new Date(reviewedAt.getTime() + 86_400_000).toISOString().slice(0, 10);
    const reviewSelection = { ...documentSelection, reviewedFrom: reviewedDay, reviewedTo: reviewedDay, limit: '1' };
    const reviewPage = await listReplenishmentProposals(pool, planner, reviewSelection);
    assert.equal(reviewPage.total, '1');
    assert.deepEqual(reviewPage.proposals, matching.proposals);
    const reviewTail = { ...reviewSelection, cursor: original.id.toUpperCase() };
    assert.deepEqual(await exportReplenishmentProposals(pool, planner, reviewTail), {
      schemaVersion: 1, filters: { status: null, reference: original.reference.toLowerCase(), sku: 'CAIXA',
        reviewedFrom: reviewedDay, reviewedTo: reviewedDay, limit: 1, cursor: original.id },
      proposals: [], total: '1', truncated: false, nextCursor: null,
    });
    assert.equal((await listReplenishmentProposals(pool, manager, { reviewedTo: reviewedDay, status: 'PENDING' })).total, '0');
    assert.equal((await listReplenishmentProposals(pool, manager, { ...documentSelection, reviewedFrom: reviewedDay })).total, '1');
    assert.equal((await listReplenishmentProposals(pool, manager, { ...documentSelection, reviewedFrom: followingDay })).total, '0');
    assert.equal((await listReplenishmentProposals(pool, manager, { ...documentSelection, reviewedTo: previousDay })).total, '0');
    assert.equal((await listReplenishmentProposals(pool, remote, reviewSelection)).total, '0');
    await assert.rejects(listReplenishmentProposals(null, manager, { reviewedFrom: '2027-02-29' }), { code: 'INVALID_REPLENISHMENT_REVIEW_RANGE' });
    await assert.rejects(listReplenishmentProposals(null, manager, { reviewedFrom: '2027-04-02', reviewedTo: '2027-04-01' }),
      { code: 'INVALID_REPLENISHMENT_REVIEW_RANGE' });
    for (const filters of [{ ...documentSelection, sku: 'caixa' }, { reference: '%' }, { ...documentSelection, status: 'PENDING' }]) {
      assert.deepEqual(await listReplenishmentProposals(pool, manager, filters), { proposals: [], truncated: false, total: '0' });
    }
    assert.deepEqual(await listReplenishmentProposals(pool, remote, documentSelection), { proposals: [], truncated: false, total: '0' });
    await assert.rejects(listReplenishmentProposals(pool, manager, { reference: ' ' }), { code: 'INVALID_REPLENISHMENT_PROPOSAL' });
    assert.deepEqual(await exportReplenishmentProposals(pool, planner, selection), { schemaVersion: 1, filters: selection, ...reviewed });
    assert.deepEqual(await exportReplenishmentProposals(pool, remote, selection), {
      schemaVersion: 1, filters: selection, proposals: [], truncated: false, total: '0',
    });
    await assert.rejects(exportReplenishmentProposals(pool, manager, { status: 'ALL' }), { code: 'INVALID_REPLENISHMENT_STATUS' });
    await assert.rejects(exportReplenishmentProposals(pool, requester, selection), { statusCode: 403 });

    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by, created_at)
      SELECT $2, company_id, branch_id, 'ORIGINAL-ANTIGA', reason, scenario, plan, created_by, '2000-01-01'
      FROM erp_replenishment_proposal WHERE id = $1`, [original.id, replacedId]);
    await pool.query(`UPDATE erp_replenishment_proposal SET replacement_proposal_id = (
      SELECT id FROM erp_replenishment_proposal WHERE company_id = $2 AND branch_id = $3 AND reference = 'PENDENTE-1'
    ) WHERE id = $1`, [replacedId, manager.companyId, manager.branchId]);
    const replacementFilter = { status: 'PENDING', replacement: 'REPLACED' };
    const replaced = await listReplenishmentProposals(pool, manager, replacementFilter);
    assert.deepEqual(replaced.proposals.map(row => row.id), [replacedId]);
    assert.equal(replaced.total, '1');
    assert.equal(replaced.truncated, false);
    assert.deepEqual(await exportReplenishmentProposals(pool, manager, replacementFilter),
      { schemaVersion: 1, filters: replacementFilter, ...replaced });
    assert.deepEqual(await listReplenishmentProposals(pool, remote, replacementFilter), { proposals: [], truncated: false, total: '0' });
    const current = await listReplenishmentProposals(pool, manager, { replacement: 'CURRENT' });
    assert.equal(current.total, '104');
    assert.equal(current.truncated, true);
    assert.ok(current.proposals.every(row => !row.replacementProposalId));
    await assert.rejects(listReplenishmentProposals(pool, manager, { replacement: 'ALL' }), { code: 'INVALID_REPLENISHMENT_REPLACEMENT' });
    const taggedSuggestions = [
      { sku: 'CAIXA', action: 'PURCHASE', late: false },
      { sku: 'CAIXA', action: 'PURCHASE', late: false },
      { sku: 'VALVE', action: 'MANUFACTURE', late: true },
      { sku: 'CAIXA', action: 'PURCHASE' },
    ];
    const taggedIds = [randomUUID(), randomUUID()];
    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by)
      SELECT tagged.id, source.company_id, source.branch_id, 'PRAZO-FILTRO-' || tagged.position, source.reason, source.scenario,
        jsonb_build_object('suggestions', $3::jsonb), source.created_by
      FROM erp_replenishment_proposal source CROSS JOIN unnest($2::uuid[]) WITH ORDINALITY AS tagged(id, position)
      WHERE source.id = $1`, [original.id, taggedIds, JSON.stringify(taggedSuggestions)]);
    const timedSelection = { reference: 'PRAZO-FILTRO-', sku: 'CAIXA', suggestionAction: 'PURCHASE', suggestionSchedule: 'ON_TIME', limit: 1 };
    const timedFirst = await listReplenishmentProposals(pool, planner, timedSelection);
    assert.equal(timedFirst.total, '2');
    assert.deepEqual(timedFirst.suggestionSummary, [{ action: 'PURCHASE', schedule: 'ON_TIME', suggestionCount: '4', proposalCount: '2' }]);
    assert.equal(timedFirst.proposals[0].plan.suggestions.length, 4);
    const timedTail = await exportReplenishmentProposals(pool, planner, { ...timedSelection, cursor: timedFirst.nextCursor });
    assert.deepEqual(timedTail.proposals.map(row => row.id).concat(timedFirst.proposals[0].id).sort(), taggedIds.sort());
    assert.deepEqual(timedTail.suggestionSummary, timedFirst.suggestionSummary);
    assert.deepEqual(timedTail.filters, { status: null, ...timedSelection, cursor: timedFirst.nextCursor });
    for (const filters of [{ suggestionAction: 'MANUFACTURE' }, { suggestionSchedule: 'LATE' }]) {
      const excluded = await listReplenishmentProposals(pool, planner, { ...timedSelection, ...filters });
      assert.equal(excluded.total, '0');
      assert.deepEqual(excluded.suggestionSummary, []);
    }
    const unknown = await listReplenishmentProposals(pool, planner, { ...timedSelection, suggestionSchedule: 'UNKNOWN' });
    assert.deepEqual(unknown.suggestionSummary, [{ action: 'PURCHASE', schedule: 'UNKNOWN', suggestionCount: '2', proposalCount: '2' }]);
    assert.equal((await listReplenishmentProposals(pool, remote, timedSelection)).total, '0');
    await assert.rejects(listReplenishmentProposals(null, planner, { suggestionAction: 'INVALID' }), { code: 'INVALID_REPLENISHMENT_SUGGESTION_ACTION' });
    await assert.rejects(listReplenishmentProposals(null, planner, { suggestionSchedule: 'INVALID' }), { code: 'INVALID_REPLENISHMENT_SUGGESTION_SCHEDULE' });
  });

  await t.test('pagina sugestões de compra por aprovação e filtra as datas sem renumerar linhas', async () => {
    const ids = [randomUUID(), randomUUID()].sort();
    const suggestions = ['2040-04-02', '2040-04-03', '2040-04-04', '2040-04-05'].map(dueDate => (
      { sku: 'CAIXA', action: 'PURCHASE', dueDate, releaseDate: dueDate, quantity: 1 }
    ));
    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by, status, reviewed_by, reviewed_at, review_reason)
      SELECT page.id, source.company_id, source.branch_id, 'COMPRA-HORIZONTE-' || page.position, source.reason, source.scenario,
        jsonb_build_object('suggestions', $3::jsonb), source.created_by, 'APPROVED', $4, '2040-04-01T12:00:00Z', 'Aprovação'
      FROM erp_replenishment_proposal source CROSS JOIN unnest($2::uuid[]) WITH ORDINALITY AS page(id, position)
      WHERE source.id = $1`, [original.id, ids, JSON.stringify(suggestions), manager.id]);
    const window = { sku: 'CAIXA', conversionStatus: 'PENDING', dueFrom: '2040-04-03', dueTo: '2040-04-04' };
    const firstPage = await listReplenishmentPurchaseProposals(pool, requester, { ...window, limit: '1' });
    assert.equal(firstPage.nextCursor, ids[1]);
    assert.equal(firstPage.total, '2');
    assert.equal(firstPage.truncated, true);
    assert.deepEqual(firstPage.proposals[0].lines.map(row => [row.lineNumber, row.dueDate]), [[2, window.dueFrom], [3, window.dueTo]]);
    const next = { ...window, limit: 1, cursor: firstPage.nextCursor };
    const nextPage = await listReplenishmentPurchaseProposals(pool, requester, next);
    assert.equal(nextPage.proposals[0].id, ids[0]);
    assert.equal(nextPage.nextCursor, null);
    assert.equal(nextPage.total, firstPage.total);
    assert.deepEqual(await exportReplenishmentPurchaseProposals(pool, requester, next), { schemaVersion: 1, ...nextPage });
    const empty = await listReplenishmentPurchaseProposals(pool, requester, { ...next, conversionStatus: 'CONVERTED' });
    assert.equal(empty.total, '0');
    assert.deepEqual(empty.proposals, []);
    await assert.rejects(listReplenishmentPurchaseProposals(pool, { ...requester, branchId: 'horizonte-mg' }, next),
      { code: 'INVALID_REPLENISHMENT_CURSOR' });
    await assert.rejects(listReplenishmentPurchaseProposals(null, requester, { dueFrom: window.dueTo, dueTo: window.dueFrom }),
      { code: 'INVALID_REPLENISHMENT_PURCHASE_DUE_RANGE' });
    await assert.rejects(listReplenishmentPurchaseProposals(null, requester, { dueFrom: '2040-02-30' }),
      { code: 'INVALID_REPLENISHMENT_PURCHASE_DUE_RANGE' });
    await assert.rejects(listReplenishmentPurchaseProposals(null, requester, { limit: '101' }), { code: 'INVALID_REPLENISHMENT_LIMIT' });
    const [replacementId, purchaseId] = [randomUUID(), randomUUID()];
    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by, created_at)
      SELECT $2, company_id, branch_id, 'SUBSTITUTA-HORIZONTE', reason, scenario,
        plan || jsonb_build_object('selection', jsonb_build_object('replacesProposalId', id::text)),
        created_by, '2040-04-02T00:00:00Z' FROM erp_replenishment_proposal WHERE id = $1`, [ids[0], replacementId]);
    await pool.query('UPDATE erp_replenishment_proposal SET replacement_proposal_id = $2 WHERE id = $1', [ids[0], replacementId]);
    await pool.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
      SELECT $2, company_id, branch_id, '{}' FROM erp_replenishment_proposal WHERE id = $1`, [ids[1], purchaseId]);
    await pool.query(`INSERT INTO erp_replenishment_purchase_conversion
      (company_id, branch_id, proposal_id, line_number, purchase_id, created_by, created_at, reason)
      SELECT company_id, branch_id, id, 2, $2, $3, '2040-04-02T00:00:00Z', 'Conversão'
      FROM erp_replenishment_proposal WHERE id = $1`, [ids[1], purchaseId, requester.id]);
    const selection = { ...window, asOf: '2040-04-01', limit: 1 };
    const before = await listReplenishmentPurchaseProposals(pool, requester, selection);
    assert.equal(before.total, '2');
    assert.deepEqual(before.proposals[0].purchaseConversions, []);
    const beforeNext = await exportReplenishmentPurchaseProposals(pool, requester, { ...selection, cursor: before.nextCursor });
    assert.deepEqual(beforeNext.proposals.map(row => row.id), [ids[0]]);
    assert.equal(beforeNext.total, '2');
    const after = await listReplenishmentPurchaseProposals(pool, requester, {
      ...window, asOf: '2040-04-02', conversionStatus: 'CONVERTED',
    });
    assert.equal(after.total, '1');
    assert.deepEqual(after.proposals[0].purchaseConversions.map(link => link.purchaseId), [purchaseId]);
    const conversionWindow = { ...window, conversionStatus: 'CONVERTED', convertedFrom: '2040-04-02', convertedTo: '2040-04-02' };
    const convertedByDate = await listReplenishmentPurchaseProposals(pool, requester, conversionWindow);
    assert.equal(convertedByDate.total, '1');
    assert.deepEqual(convertedByDate.filters, conversionWindow);
    assert.deepEqual(convertedByDate.proposals[0].lines.map(line => line.lineNumber), [2]);
    assert.deepEqual(convertedByDate.proposals[0].purchaseConversions.map(link => link.purchaseId), [purchaseId]);
    assert.deepEqual(await exportReplenishmentPurchaseProposals(pool, requester, conversionWindow),
      { schemaVersion: 1, ...convertedByDate });
    for (const criteria of [{ asOf: '2040-04-01' }, { convertedFrom: '2040-04-01', convertedTo: '2040-04-01' },
      { dueFrom: '2040-04-04' }, { conversionStatus: 'PENDING' }]) {
      const omitted = await listReplenishmentPurchaseProposals(pool, requester, { ...conversionWindow, ...criteria });
      assert.deepEqual(omitted.proposals, []);
      assert.equal(omitted.total, '0');
    }
    for (const invalid of [{ convertedFrom: '2040-02-30' }, { convertedFrom: '2040-04-03', convertedTo: '2040-04-02' }]) {
      await assert.rejects(listReplenishmentPurchaseProposals(null, requester, invalid),
        { code: 'INVALID_REPLENISHMENT_PURCHASE_CONVERSION_WINDOW' });
    }
    assert.equal((await listReplenishmentPurchaseProposals(pool, requester, { ...window, asOf: '2040-04-02' })).total, '1');
    await assert.rejects(listReplenishmentPurchaseProposals(pool, requester, { ...selection, asOf: '2040-03-31', cursor: ids[1] }),
      { code: 'INVALID_REPLENISHMENT_CURSOR' });
    await assert.rejects(listReplenishmentPurchaseProposals(null, requester, { asOf: '2040-02-30' }),
      { code: 'INVALID_REPLENISHMENT_PURCHASE_CUTOFF' });
  });

  await t.test('filtra propostas pela faixa UTC de registro antes da contagem e do cursor', async () => {
    await pool.query(`INSERT INTO erp_replenishment_proposal
      (id, company_id, branch_id, reference, reason, scenario, plan, created_by, created_at)
      SELECT gen_random_uuid(), company_id, branch_id, 'REGISTRO-UTC-' || label, reason, scenario, plan, created_by, moment::timestamptz
      FROM erp_replenishment_proposal
      CROSS JOIN (VALUES ('ANTERIOR', '2034-06-30T23:59:59.999999Z'), ('INÍCIO', '2034-07-01T00:00:00Z'),
        ('FIM', '2034-07-01T23:59:59.999999Z'), ('POSTERIOR', '2034-07-02T00:00:00Z')) sample(label, moment)
      WHERE id = $1`, [original.id]);
    const window = { reference: 'REGISTRO-UTC-', createdFrom: '2034-07-01', createdTo: '2034-07-01', suggestionAction: 'ALL', limit: '1' };
    const first = await listReplenishmentProposals(pool, manager, window);
    assert.deepEqual(first.proposals.map(row => row.reference), ['REGISTRO-UTC-FIM']);
    assert.equal(first.total, '2');
    assert.ok(first.nextCursor);
    const secondSelection = { ...window, cursor: first.nextCursor };
    const second = await listReplenishmentProposals(pool, manager, secondSelection);
    assert.deepEqual(second.proposals.map(row => row.reference), ['REGISTRO-UTC-INÍCIO']);
    assert.equal(second.total, '2');
    assert.equal(second.nextCursor, null);
    assert.ok(first.suggestionSummary.length);
    assert.deepEqual(second.suggestionSummary, first.suggestionSummary);
    assert.deepEqual(await exportReplenishmentProposals(pool, manager, secondSelection), {
      schemaVersion: 1, filters: { status: null, ...secondSelection, limit: 1 }, ...second,
    });
    assert.equal((await listReplenishmentProposals(pool, remote, window)).total, '0');
    assert.equal((await listReplenishmentProposals(pool, manager, { ...window, reviewedFrom: '2034-07-01' })).total, '0');
    await assert.rejects(listReplenishmentProposals(null, manager, { createdFrom: '2034-02-30' }),
      { code: 'INVALID_REPLENISHMENT_CREATED_RANGE' });
    await assert.rejects(listReplenishmentProposals(null, manager, { ...window, createdTo: '2034-06-30' }),
      { code: 'INVALID_REPLENISHMENT_CREATED_RANGE' });
  });
});
