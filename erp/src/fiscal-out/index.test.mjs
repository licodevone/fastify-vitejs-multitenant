import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnOutboundFiscalDraft, createOutboundFiscalDraft, exportOutboundFiscalDraftDossier, exportOutboundFiscalDraftRegistry, inspectOutboundFiscalDraft,
  listEligibleOutboundInvoices, listOutboundFiscalDrafts, readOutboundFiscalDraftPage } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('preparação de saída deriva fatura e CNPJ do cadastro, segrega revisão e preserva o histórico', { skip: !url }, async t => {
  const schema = `erp_outbound_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', './026-outbound-fiscal-drafts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const biller = { companyId: 'co', branchId: 'main', id: 'billing', role: 'billing' };
  const reviewer = { ...biller, id: 'reviewer', role: 'fiscal_reviewer' };
  const external = { ...reviewer, companyId: 'other' };
  const remote = { ...reviewer, branchId: 'other' };
  const partner = { id: randomUUID(), name: 'Cliente de teste', version: 1 };
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES ($1, 'co', $2, '04252011000110', 'customer')`,
    [partner.id, partner.name]);
  const firstInvoice = {
    id: 'FAT-1', totalMinor: 700, items: [{ sku: 'PRODUTO', shipmentId: 'EXP-1', quantity: 2, unitPriceMinor: 350, totalMinor: 700 }],
  };
  const sale = {
    id: randomUUID(), companyId: biller.companyId, branchId: biller.branchId, currency: 'BRL', customerPartner: partner,
    invoices: [firstInvoice, { ...firstInvoice, id: 'FAT-2' }, { ...firstInvoice, id: 'FAT-3' }], returns: [],
  };
  const save = snapshot => db.query(
    `INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot`, [snapshot.id, snapshot.companyId, snapshot.branchId, snapshot],
  );
  await save(sale);
  const create = (actor, fields = {}) => transaction(db, client =>
    createOutboundFiscalDraft(client, actor, { saleId: sale.id, invoiceId: 'FAT-1', ...fields }));
  const act = (actor, id, action) => transaction(db, client =>
    actOnOutboundFiscalDraft(client, actor, id, action, { reason: 'Conferência do ambiente de testes' }));

  const available = await listEligibleOutboundInvoices(db, biller);
  assert.deepEqual(available.map(row => row.invoiceId), ['FAT-1', 'FAT-2', 'FAT-3']);
  assert.deepEqual(available[0], { saleId: sale.id, invoiceId: 'FAT-1', customer: partner.name, totalMinor: 700, currency: 'BRL' });
  await assert.rejects(listEligibleOutboundInvoices(db, reviewer), { code: 'FISCAL_OUT_ACCESS_DENIED' });
  await assert.rejects(create(reviewer), { code: 'FISCAL_OUT_ACCESS_DENIED' });
  await assert.rejects(create({ ...biller, branchId: 'other' }), { code: 'FISCAL_OUT_SALE_NOT_FOUND' });
  await assert.rejects(create(biller, { taxId: 'campo fora do escopo' }), { code: 'INVALID_FISCAL_OUT_FIELDS' });
  const drafts = await Promise.allSettled([create(biller), create(biller)]);
  assert.equal(drafts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(drafts.find(result => result.status === 'rejected').reason.code, 'FISCAL_OUT_DUPLICATE_INVOICE');
  const draft = drafts.find(result => result.status === 'fulfilled').value;
  assert.equal(draft.customer.taxId, '04252011000110');
  assert.deepEqual(draft.lines, [{ line: 1, ...firstInvoice.items[0] }]);
  assert.equal(draft.environment, 'sandbox');
  assert.equal(draft.verification, 'unverified');
  assert.deepEqual((await listEligibleOutboundInvoices(db, biller)).map(row => row.invoiceId), ['FAT-2', 'FAT-3']);
  assert.deepEqual(await listOutboundFiscalDrafts(db, remote), []);
  assert.deepEqual(await listOutboundFiscalDrafts(db, external), []);
  await assert.rejects(act(remote, draft.id, 'ready'), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(act({ ...reviewer, id: biller.id }, draft.id, 'ready'), { code: 'FISCAL_OUT_SEGREGATION' });
  const inspect = (actor, id = draft.id, options) => transaction(db, client => inspectOutboundFiscalDraft(client, actor, id, options),
    { consistentSnapshot: true });
  const matching = await inspect(reviewer);
  assert.deepEqual(matching, { schemaVersion: 1, draftId: draft.id, status: 'DRAFT', environment: 'sandbox', verification: 'unverified',
    comparisonStatus: 'MATCHED', originIssue: null, changedSections: [], canReview: true, lineComparison: {
      summary: { matched: 1, changed: 0, added: 0, removed: 0 },
      rows: [{ sku: 'PRODUTO', shipmentId: 'EXP-1', status: 'MATCHED', changedFields: [], recorded: draft.lines[0], current: draft.lines[0] }],
    } });
  assert.deepEqual(await inspect(biller), { ...matching, canReview: false });
  assert.deepEqual(await inspect({ ...reviewer, id: biller.id }), { ...matching, canReview: false });
  await assert.rejects(inspect(remote), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(inspect(external), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(inspect({ ...biller, role: 'requester' }), { code: 'FISCAL_OUT_ACCESS_DENIED' });
  const shipmentTotals = { shipmentTotals: '1' };
  assert.deepEqual((await inspect(reviewer, draft.id, shipmentTotals)).shipmentComparison, { currency: 'BRL', rows: [
    { shipmentId: 'EXP-1', recordedLineCount: 1, currentLineCount: 1, recordedMinor: '700', currentMinor: '700', changeMinor: '0' },
  ] });
  await assert.rejects(inspect(reviewer, draft.id, { shipmentTotals: '0' }), { code: 'INVALID_FISCAL_OUT_SHIPMENT_TOTALS' });
  const revisedInvoice = { ...firstInvoice, totalMinor: 350, items: [{ ...firstInvoice.items[0], quantity: 1, totalMinor: 350 }] };
  await save({ ...sale, invoices: [revisedInvoice, ...sale.invoices.slice(1)] });
  const changed = await inspect(reviewer);
  assert.deepEqual(changed, { ...matching, comparisonStatus: 'CHANGED', changedSections: ['TOTAL', 'LINES'], canReview: false, lineComparison: {
    summary: { matched: 0, changed: 1, added: 0, removed: 0 },
    rows: [{ ...matching.lineComparison.rows[0], status: 'CHANGED', changedFields: ['quantity', 'totalMinor'],
      current: { line: 1, ...revisedInvoice.items[0] } }],
  } });
  assert.equal((await inspect(reviewer, draft.id, shipmentTotals)).shipmentComparison.rows[0].changeMinor, '-350');
  const added = { ...firstInvoice.items[0], shipmentId: 'EXP-2' };
  await save({ ...sale, invoices: [{ ...firstInvoice, items: [added] }, ...sale.invoices.slice(1)] });
  const replaced = await inspect(reviewer);
  assert.deepEqual(replaced.changedSections, ['LINES']);
  assert.deepEqual(replaced.lineComparison.summary, { matched: 0, changed: 0, added: 1, removed: 1 });
  assert.deepEqual(replaced.lineComparison.rows, [
    { ...matching.lineComparison.rows[0], status: 'REMOVED', current: null },
    { sku: 'PRODUTO', shipmentId: 'EXP-2', status: 'ADDED', changedFields: [], recorded: null, current: { line: 1, ...added } },
  ]);
  assert.deepEqual((await inspect(reviewer, draft.id, shipmentTotals)).shipmentComparison.rows, [
    { shipmentId: 'EXP-1', recordedLineCount: 1, currentLineCount: 0, recordedMinor: '700', currentMinor: '0', changeMinor: '-700' },
    { shipmentId: 'EXP-2', recordedLineCount: 0, currentLineCount: 1, recordedMinor: '0', currentMinor: '700', changeMinor: '700' },
  ]);
  const removedLines = await inspect(reviewer, draft.id, { ...shipmentTotals, lineStatus: 'REMOVED', shipmentId: ' EXP-1 ' });
  assert.deepEqual(removedLines.filters, { lineStatus: 'REMOVED', shipmentId: 'EXP-1' });
  assert.deepEqual(removedLines.lineComparison, {
    summary: replaced.lineComparison.summary, rows: [replaced.lineComparison.rows[0]], filteredCount: 1,
  });
  assert.deepEqual(removedLines.shipmentComparison, (await inspect(reviewer, draft.id, shipmentTotals)).shipmentComparison);
  assert.equal(removedLines.comparisonStatus, 'CHANGED');
  assert.equal(removedLines.canReview, false);
  const emptySelection = await inspect(reviewer, draft.id, { lineStatus: 'REMOVED', shipmentId: 'EXP-2' });
  assert.deepEqual(emptySelection.lineComparison, { summary: replaced.lineComparison.summary, rows: [], filteredCount: 0 });
  await assert.rejects(inspect(reviewer, draft.id, { lineStatus: 'UNKNOWN' }), { code: 'INVALID_FISCAL_OUT_LINE_STATUS' });
  await assert.rejects(inspect(reviewer, draft.id, { shipmentId: '' }), { code: 'INVALID_FISCAL_OUT_FIELD' });
  await assert.rejects(act(reviewer, draft.id, 'ready'), { code: 'FISCAL_OUT_ORIGIN_CHANGED' });
  await save(sale);
  const ready = await act(reviewer, draft.id, 'ready');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.verification, 'unverified');
  assert.deepEqual(await exportOutboundFiscalDraftDossier(db, biller, draft.id.toUpperCase()), { schemaVersion: 1, draft: ready });
  const cancelled = await act(reviewer, draft.id, 'cancel');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.reviewedBy, reviewer.id);
  assert.deepEqual(cancelled.lines, ready.lines);
  assert.deepEqual(await exportOutboundFiscalDraftDossier(db, reviewer, draft.id), { schemaVersion: 1, draft: cancelled });
  await assert.rejects(exportOutboundFiscalDraftDossier(db, remote, draft.id), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(exportOutboundFiscalDraftDossier(db, external, draft.id), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(exportOutboundFiscalDraftDossier(db, { ...biller, role: 'requester' }, draft.id), { code: 'FISCAL_OUT_ACCESS_DENIED' });

  const later = await create(biller, { invoiceId: 'FAT-2' });
  await save({ ...sale, returns: [{ invoiceId: 'FAT-2' }] });
  assert.deepEqual(await inspect(reviewer, later.id), { ...matching, draftId: later.id, comparisonStatus: 'UNAVAILABLE',
    originIssue: 'FISCAL_OUT_INVOICE_UNAVAILABLE', lineComparison: null, canReview: false });
  assert.equal((await inspect(reviewer, later.id, shipmentTotals)).shipmentComparison, null);
  await assert.rejects(act(reviewer, later.id, 'ready'), { code: 'FISCAL_OUT_INVOICE_UNAVAILABLE' });
  await db.query('UPDATE erp_partner SET version = 2 WHERE id = $1', [partner.id]);
  await assert.rejects(create(biller, { invoiceId: 'FAT-3' }), { code: 'FISCAL_OUT_CUSTOMER_STALE' });
  assert.deepEqual(await listEligibleOutboundInvoices(db, biller), []);

  await db.query(`INSERT INTO erp_outbound_fiscal_draft
      (id, company_id, branch_id, sale_id, invoice_id, status, environment, verification, customer_snapshot,
        currency, invoice_total_minor, line_snapshot, created_by, created_at)
    SELECT gen_random_uuid(), company_id, branch_id, sale_id, 'PAGINA-' || number, 'DRAFT', environment,
      verification, customer_snapshot, currency, invoice_total_minor, line_snapshot, created_by, statement_timestamp()
    FROM erp_outbound_fiscal_draft CROSS JOIN generate_series(1, 101) number WHERE id = $1`, [later.id]);
  const recent = await listOutboundFiscalDrafts(db, biller, { saleId: sale.id });
  assert.equal(recent.length, 100);
  assert.ok(recent.every(row => row.status === 'DRAFT'));
  assert.deepEqual((await listOutboundFiscalDrafts(db, reviewer, { saleId: sale.id, status: 'CANCELLED' })).map(row => row.id), [draft.id]);
  assert.deepEqual(await listOutboundFiscalDrafts(db, reviewer, { saleId: randomUUID(), status: 'CANCELLED' }), []);
  assert.deepEqual(await listOutboundFiscalDrafts(db, remote, { status: 'CANCELLED' }), []);
  assert.deepEqual(await listOutboundFiscalDrafts(db, external, { status: 'CANCELLED' }), []);
  await assert.rejects(listOutboundFiscalDrafts(db, reviewer, { status: '' }), { code: 'INVALID_FISCAL_OUT_STATUS' });
  await assert.rejects(listOutboundFiscalDrafts(db, { ...reviewer, role: 'requester' }, { status: 'DRAFT' }), { code: 'FISCAL_OUT_ACCESS_DENIED' });
  const selection = { saleId: sale.id.toUpperCase(), status: 'CANCELLED' };
  const metadata = ({ id, saleId, status, environment, createdAt, reviewedAt, cancelledAt }) =>
    ({ id, saleId, status, environment, createdAt, reviewedAt, cancelledAt });
  const pageFilters = { saleId: sale.id, status: 'DRAFT', limit: '100' };
  const first = await readOutboundFiscalDraftPage(db, reviewer, pageFilters);
  assert.equal(first.filteredCount, '102');
  assert.deepEqual(first.drafts.map(row => row.id), recent.map(row => row.id));
  const after = { ...pageFilters, cursor: first.nextCursor.toUpperCase() };
  const second = await readOutboundFiscalDraftPage(db, reviewer, after);
  assert.equal(second.filteredCount, '102');
  assert.equal(second.nextCursor, null);
  assert.equal(second.drafts.length, 2);
  assert.ok(second.drafts.every(row => !first.drafts.some(previous => previous.id === row.id)));
  assert.deepEqual(await exportOutboundFiscalDraftRegistry(db, reviewer, after), {
    schemaVersion: 1, filters: { ...after, limit: 100, cursor: first.nextCursor }, ...second, drafts: second.drafts.map(metadata),
  });
  await assert.rejects(readOutboundFiscalDraftPage(db, remote, after), { code: 'INVALID_FISCAL_OUT_CURSOR' });
  await assert.rejects(readOutboundFiscalDraftPage(db, reviewer, { ...after, saleId: randomUUID() }), { code: 'INVALID_FISCAL_OUT_CURSOR' });
  await assert.rejects(readOutboundFiscalDraftPage(db, reviewer, { limit: '101' }), { code: 'INVALID_FISCAL_OUT_LIMIT' });
  assert.deepEqual(await exportOutboundFiscalDraftRegistry(db, reviewer, selection), {
    schemaVersion: 1, filters: { ...selection, saleId: sale.id }, drafts: [metadata(cancelled)], truncated: false,
  });
  assert.deepEqual(await exportOutboundFiscalDraftRegistry(db, biller, { saleId: sale.id }), {
    schemaVersion: 1, filters: { saleId: sale.id, status: null }, drafts: recent.map(metadata), truncated: true,
  });
  assert.deepEqual((await exportOutboundFiscalDraftRegistry(db, remote, selection)).drafts, []);
  assert.deepEqual((await exportOutboundFiscalDraftRegistry(db, external, selection)).drafts, []);
  await assert.rejects(exportOutboundFiscalDraftRegistry(db, reviewer, { status: '' }), { code: 'INVALID_FISCAL_OUT_STATUS' });
  await assert.rejects(exportOutboundFiscalDraftRegistry(db, { ...reviewer, role: 'requester' }), { code: 'FISCAL_OUT_ACCESS_DENIED' });
  await act(reviewer, first.nextCursor, 'cancel');
  assert.deepEqual(await readOutboundFiscalDraftPage(db, reviewer, after), { ...second, filteredCount: '101' });

  await db.query(`UPDATE erp_outbound_fiscal_draft SET created_at = '2002-01-01T23:59:59.999999Z',
    reviewed_at = '2002-01-02T00:00:00Z', cancelled_at = '2002-01-03T00:00:00Z' WHERE id = $1`, [draft.id]);
  await db.query(`UPDATE erp_outbound_fiscal_draft SET created_at = '2002-01-02T00:00:00Z' WHERE id = $1`, [later.id]);
  const historicalSelection = { asOf: '2002-01-01', status: 'DRAFT', limit: '1' };
  const historicalPage = await readOutboundFiscalDraftPage(db, reviewer, historicalSelection);
  assert.equal(historicalPage.asOf, historicalSelection.asOf);
  assert.equal(historicalPage.filteredCount, '1');
  assert.equal(historicalPage.nextCursor, null);
  const [historical] = historicalPage.drafts;
  assert.deepEqual([historical.id, historical.status, historical.reviewedAt, historical.reviewedBy, historical.reviewReason,
    historical.cancelledAt, historical.cancelledBy, historical.cancellationReason], [draft.id, 'DRAFT', null, null, null, null, null, null]);
  assert.deepEqual(await exportOutboundFiscalDraftDossier(db, biller, draft.id, historicalSelection),
    { schemaVersion: 1, asOf: historicalSelection.asOf, draft: historical });
  const historicalExport = await exportOutboundFiscalDraftRegistry(db, reviewer, historicalSelection);
  assert.deepEqual(historicalExport.drafts, [metadata(historical)]);
  assert.equal(historicalExport.filters.asOf, historicalSelection.asOf);
  assert.doesNotMatch(JSON.stringify(historicalExport), /customer|reviewReason|cancelledBy/);
  const readyAtCutoff = await readOutboundFiscalDraftPage(db, reviewer, { asOf: '2002-01-02', status: 'READY' });
  assert.deepEqual(readyAtCutoff.drafts.map(row => [row.id, row.reviewedBy, row.cancelledAt]), [[draft.id, reviewer.id, null]]);
  const cancelledAtCutoff = await exportOutboundFiscalDraftDossier(db, reviewer, draft.id, { asOf: '2002-01-03' });
  assert.equal(cancelledAtCutoff.draft.status, 'CANCELLED');
  assert.equal(cancelledAtCutoff.draft.cancelledBy, reviewer.id);
  assert.equal((await readOutboundFiscalDraftPage(db, remote, historicalSelection)).filteredCount, '0');
  await assert.rejects(exportOutboundFiscalDraftDossier(db, reviewer, later.id, historicalSelection), { code: 'FISCAL_OUT_DRAFT_NOT_FOUND' });
  await assert.rejects(readOutboundFiscalDraftPage(db, reviewer, { ...historicalSelection, cursor: later.id }), { code: 'INVALID_FISCAL_OUT_CURSOR' });
  await assert.rejects(readOutboundFiscalDraftPage(null, reviewer, { asOf: '2002-02-29' }), { code: 'INVALID_FISCAL_OUT_CUTOFF' });
});
