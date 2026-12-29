import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger, postJournalDelta } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAssetAcquisition, reviewAssetAcquisition } from './acquisition.mjs';
import { createAssetDepreciation, reviewAssetDepreciation } from './depreciation.mjs';
import { createAssetDisposal, exportAssetDisposal, exportAssetDisposalPosting, listAssetDisposal,
  previewAssetDisposal, previewAssetSaleDisposal, reviewAssetDisposal } from './disposal.mjs';
import { actOnAsset, createAsset } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('baixa sem receita liquida o valor capitalizado após conferir a depreciação e a revisão', { skip: !testUrl }, async t => {
  const schema = `erp_disposal_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const actor = role => ({ id: `horizonte-sp-${role}`, role, companyId: 'horizonte', branchId: 'horizonte-sp' });
  const manager = actor('asset_manager');
  const reviewer = actor('accounting_manager');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
    ('horizonte','FIXED_ASSET','Imobilizado','ASSET',true),
    ('horizonte','CAPITAL','Aporte em bens','EQUITY',true),
    ('horizonte','DEPRECIATION_EXPENSE','Despesa de depreciação','EXPENSE',true),
    ('horizonte','ACCUMULATED','Depreciação acumulada','ASSET',true),
    ('horizonte','DISPOSAL_LOSS','Perda na baixa','EXPENSE',true)`);
  const asset = await transaction(db, client => createAsset(client, actor('asset_registrar'), {
    assetTag: 'DISP-01', name: 'Ativo incorporado', acquisitionDate: '2026-01-05', acquisitionAmountMinor: 10001,
    residualAmountMinor: 1000, usefulLifeMonths: 3,
  }));
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'activate', { effectiveDate: '2026-01-05', reason: 'Em uso' }));
  const preview = (who = manager) => transaction(db, client => previewAssetDisposal(client, who, asset.id), { consistentSnapshot: true });
  const active = await preview();
  assert.deepEqual(active.blockers, ['ASSET_DISPOSAL_NOT_RECORDED', 'ASSET_DISPOSAL_ACQUISITION_REQUIRED']);
  assert.deepEqual(active.period, { value: null, status: 'NOT_APPLICABLE' });
  await assert.rejects(preview({ ...manager, branchId: 'horizonte-mg' }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(preview(actor('controller')), { code: 'ASSET_DISPOSAL_ACCESS_DENIED' });
  const request = (lossAccount = 'DISPOSAL_LOSS', who = manager) => transaction(db, client => createAssetDisposal(client, who, asset.id,
    { lossAccount, reason: 'Baixa sem receita conforme termo de descarte' }));
  await assert.rejects(transaction(db, client => createAssetDisposal(client, manager, asset.id,
    { lossAccount: 'DISPOSAL_LOSS', proceedsMinor: 999, reason: 'Tentativa de baixa com receita' })), { code: 'INVALID_ASSET_DISPOSAL_INPUT' });
  await assert.rejects(request(), { code: 'ASSET_DISPOSAL_NOT_RECORDED' });
  const acquisition = await transaction(db, client => createAssetAcquisition(client, manager, asset.id, {
    sourceType: 'CAPITAL_CONTRIBUTION', sourceReference: 'APORTE-DISP-01', debitAccount: 'FIXED_ASSET', creditAccount: 'CAPITAL', reason: 'Bem aportado',
  }));
  await transaction(db, client => reviewAssetAcquisition(client, reviewer, asset.id, acquisition.id, { decision: 'approve', reason: 'Bem conferido' }));
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'dispose', { effectiveDate: '2026-02-15', reason: 'Descarte' }));
  const incomplete = await preview();
  assert.equal(incomplete.period.status, 'NOT_REGISTERED');
  assert.equal(incomplete.status, 'BLOCKED');
  assert.deepEqual(incomplete.blockers, ['ASSET_DISPOSAL_DEPRECIATION_REQUIRED']);
  assert.equal(incomplete.acquisition.posting.id, acquisition.id);
  assert.deepEqual(incomplete.depreciation.periods,
    [{ period: '2026-01', expectedMinor: '3001', status: 'MISSING', posting: null }]);
  await assert.rejects(request(), { code: 'ASSET_DISPOSAL_DEPRECIATION_REQUIRED' });
  const depreciation = await transaction(db, client => createAssetDepreciation(client, manager, asset.id, {
    period: '2026-01', debitAccount: 'DEPRECIATION_EXPENSE', creditAccount: 'ACCUMULATED', reason: 'Depreciação do último mês em uso',
  }));
  const pendingDepreciation = await preview();
  assert.equal(pendingDepreciation.depreciation.periods[0].status, 'PENDING');
  assert.equal(pendingDepreciation.depreciation.periods[0].posting.id, depreciation.id);
  assert.equal(pendingDepreciation.carryingMinor, null);
  await transaction(db, client => reviewAssetDepreciation(client, reviewer, asset.id, depreciation.id, { decision: 'approve', reason: 'Projeção conferida' }));
  const ready = await preview();
  assert.equal(ready.status, 'BASIS_READY');
  assert.equal(ready.carryingMinor, '7000');
  assert.equal(ready.lossAccountRequired, true);
  assert.equal(ready.depreciation.periods[0].status, 'MATCHED');
  assert.ok(ready.depreciation.periods[0].posting.postedEntryId);
  assert.equal(await db.query("SELECT 1 FROM erp_asset_disposal WHERE asset_id = $1", [asset.id]).then(result => result.rowCount), 0);
  await t.test('confronta fatura de venda e valor contábil sem lançar a alienação', async () => {
    const saleId = randomUUID();
    const invoiceId = 'FAT-ALIENACAO';
    const shipmentId = 'EXP-ALIENACAO';
    const sku = 'BEM-TESTE';
    const entry = { id: 'J-1', occurredAt: '2026-02-15T12:00:00Z', kind: 'INVOICE', reference: invoiceId, currency: 'BRL',
      lines: [{ account: 'ACCOUNTS_RECEIVABLE', debitMinor: 9000, creditMinor: 0 },
        { account: 'SALES', debitMinor: 0, creditMinor: 9000 }] };
    const snapshot = { currency: 'BRL', invoices: [{ id: invoiceId, totalMinor: 9000, items: [{ shipmentId, sku, quantity: 1, totalMinor: 9000 }] }],
      journal: [entry], returns: [] };
    await transaction(db, async client => {
      await client.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
        [saleId, manager.companyId, manager.branchId, snapshot]);
      await postJournalDelta(client, manager, { module: 'sales', documentId: saleId, entries: [entry] });
    });
    const input = { saleId, invoiceId, shipmentId, sku };
    const ledgerBefore = (await listLedger(db, reviewer, { period: '2026-02' })).entries;
    const report = await previewAssetSaleDisposal(db, manager, asset.id, input);
    assert.deepEqual(report.blockers, ['DISPOSAL_REVENUE_NOT_LINKED']);
    assert.equal(report.asset.carryingMinor, '7000');
    assert.equal(report.source.ledger.id, ledgerBefore[0].id);
    assert.equal(report.source.ledger.creditMinor, '9000');
    assert.equal(report.resultMinor, '2000');
    assert.equal(report.status, 'BLOCKED');
    const foreignSaleId = randomUUID();
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [foreignSaleId, manager.companyId, 'horizonte-mg', snapshot]);
    await assert.rejects(previewAssetSaleDisposal(db, manager, asset.id, { ...input, saleId: foreignSaleId }),
      { code: 'ASSET_DISPOSAL_SALE_ITEM_NOT_FOUND' });
    await assert.rejects(previewAssetSaleDisposal(db, actor('asset_registrar'), asset.id, input), { code: 'ASSET_DISPOSAL_ACCESS_DENIED' });
    await db.query('UPDATE erp_sales_order SET snapshot = $2 WHERE id = $1',
      [saleId, { ...snapshot, returns: [{ invoiceId, items: [{ shipmentId, sku, quantity: 1 }] }] }]);
    const returned = await previewAssetSaleDisposal(db, reviewer, asset.id, input);
    assert.equal(returned.source.returnedQuantity, '1');
    assert.equal(returned.resultMinor, null);
    assert.ok(returned.blockers.includes('ITEM_RETURNED'));
    await db.query('UPDATE erp_sales_order SET snapshot = $2 WHERE id = $1', [saleId, snapshot]);
    assert.deepEqual((await listLedger(db, reviewer, { period: '2026-02' })).entries, ledgerBefore);
  });
  await assert.rejects(request('CAPITAL'), { code: 'INVALID_ASSET_DISPOSAL_ACCOUNTS' });
  await assert.rejects(request('DISPOSAL_LOSS', { ...manager, branchId: 'horizonte-mg' }), { code: 'ASSET_NOT_FOUND' });
  const rejected = await request();
  const rejectionReason = 'Termo de descarte precisa de correção';
  await transaction(db, client => reviewAssetDisposal(client, reviewer, asset.id, rejected.id, {
    decision: 'reject', reason: rejectionReason,
  }));
  const requests = await Promise.allSettled([request(), request()]);
  const accepted = requests.find(result => result.status === 'fulfilled').value;
  assert.equal(requests.find(result => result.status === 'rejected').reason.code, 'ASSET_DISPOSAL_DUPLICATE');
  assert.deepEqual([accepted.acquisitionMinor, accepted.accumulatedMinor, accepted.carryingMinor], ['10001', '3001', '7000']);
  const inReview = await preview();
  assert.equal(inReview.status, 'PENDING_REVIEW');
  assert.equal(inReview.posting.id, accepted.id);
  const approve = (who = reviewer) => transaction(db, client => reviewAssetDisposal(client, who, asset.id, accepted.id,
    { decision: 'approve', reason: 'Termo de baixa e contas conferidos' }));
  const actions = (who = reviewer) => transaction(db, async client => {
    const { postings: [posting] } = await listAssetDisposal(client, who, asset.id, { status: 'PENDING', reviewActions: '1' });
    return posting.reviewActions;
  }, { consistentSnapshot: true });
  const allowed = { allowed: true, blocker: null };
  assert.deepEqual(await actions(), { approve: allowed, reject: allowed });
  assert.equal((await actions(manager)).approve.blocker.code, 'ASSET_DISPOSAL_ACCESS_DENIED');
  assert.equal((await actions({ ...reviewer, id: manager.id })).reject.blocker.code, 'ASSET_DISPOSAL_SEGREGATION');
  await assert.rejects(approve({ ...reviewer, id: manager.id }), { code: 'ASSET_DISPOSAL_SEGREGATION' });
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = $1 AND code = 'DISPOSAL_LOSS'", [reviewer.companyId]);
  const disabledAccount = await actions();
  assert.equal(disabledAccount.approve.blocker.code, 'INVALID_ASSET_DISPOSAL_ACCOUNTS');
  assert.deepEqual(disabledAccount.reject, allowed);
  await assert.rejects(approve(), { code: 'INVALID_ASSET_DISPOSAL_ACCOUNTS' });
  await db.query("UPDATE erp_chart_account SET active = true WHERE company_id = $1 AND code = 'DISPOSAL_LOSS'", [reviewer.companyId]);
  const period = change => transaction(db, client => changePeriod(client, reviewer, { period: '2026-02', action: change, reason: 'Teste do bloqueio' }));
  await period('close');
  const closedPeriod = await preview();
  assert.deepEqual(closedPeriod.blockers, ['ACCOUNTING_PERIOD_CLOSED']);
  assert.equal(closedPeriod.status, 'BLOCKED');
  const closedActions = await actions();
  assert.equal(closedActions.approve.blocker.code, 'ACCOUNTING_PERIOD_CLOSED');
  assert.deepEqual(closedActions.reject, allowed);
  await assert.rejects(approve(), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  const [stillPending] = (await listAssetDisposal(db, reviewer, asset.id)).postings;
  assert.equal(stillPending.status, 'PENDING');
  assert.equal(stillPending.reviewActions, undefined);
  await period('reopen');
  assert.deepEqual(await actions(), { approve: allowed, reject: allowed });
  const outcome = await Promise.allSettled([approve(), approve()]);
  assert.equal(outcome.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(outcome.find(result => result.status === 'rejected').reason.code, 'ASSET_DISPOSAL_ALREADY_REVIEWED');
  const { entries } = await listLedger(db, reviewer, { period: '2026-02' });
  const disposalLedger = entries.find(row => row.module === 'asset_disposal');
  const recorded = await preview();
  assert.equal(recorded.status, 'POSTED');
  assert.equal(recorded.posting.postedEntryId, disposalLedger.id);
  assert.deepEqual(disposalLedger.lines, [
    { account: 'ACCUMULATED', debitMinor: '3001', creditMinor: '0' },
    { account: 'DISPOSAL_LOSS', debitMinor: '7000', creditMinor: '0' },
    { account: 'FIXED_ASSET', debitMinor: '0', creditMinor: '10001' },
  ]);
  assert.equal((await reconcileLedger(db, reviewer, { period: '2026-02' })).balanced, true);
  await assert.rejects(db.query("UPDATE erp_asset_disposal SET reason = 'Alterada' WHERE id = $1", [accepted.id]), /immutable/);

  const registrar = actor('asset_registrar');
  const report = await exportAssetDisposal(db, registrar, asset.id.toUpperCase());
  assert.deepEqual(report, { schemaVersion: 1, assetId: asset.id, ...await listAssetDisposal(db, registrar, asset.id) });
  const [posted, denied] = report.postings;
  assert.deepEqual([posted.id, posted.status, posted.reviewedBy, posted.reviewReason],
    [accepted.id, 'APPROVED', reviewer.id, 'Termo de baixa e contas conferidos']);
  assert.deepEqual([posted.acquisitionMinor, posted.accumulatedMinor, posted.carryingMinor], ['10001', '3001', '7000']);
  assert.deepEqual([posted.createdBy, posted.reason, posted.postedEntryId],
    [manager.id, 'Baixa sem receita conforme termo de descarte', disposalLedger.id]);
  assert.deepEqual([denied.id, denied.status, denied.reviewReason, denied.postedEntryId],
    [rejected.id, 'REJECTED', rejectionReason, null]);
  const disposalDossier = await exportAssetDisposalPosting(db, registrar, asset.id, accepted.id);
  assert.deepEqual(disposalDossier.posting, posted);
  assert.equal(disposalDossier.ledgerEntry.id, posted.postedEntryId);
  assert.deepEqual(disposalDossier.ledgerEntry.lines, disposalLedger.lines);
  assert.deepEqual((await exportAssetDisposalPosting(db, registrar, asset.id, accepted.id, { check: '1' })).ledgerCheck,
    { status: 'MATCHED', differences: [] });
  assert.deepEqual(await exportAssetDisposalPosting(db, registrar, asset.id, rejected.id),
    { schemaVersion: 1, posting: denied, ledgerEntry: null });
  const rejectedOnly = await listAssetDisposal(db, registrar, asset.id, { status: 'REJECTED' });
  assert.deepEqual(rejectedOnly, { postings: [denied], truncated: false });
  assert.deepEqual(await exportAssetDisposal(db, registrar, asset.id, { status: 'REJECTED' }),
    { schemaVersion: 1, assetId: asset.id, filters: { status: 'REJECTED' }, ...rejectedOnly });
  await assert.rejects(exportAssetDisposal(db, registrar, asset.id, { status: 'INVALID' }),
    { code: 'INVALID_ASSET_POSTING_STATUS' });
  await assert.rejects(listAssetDisposal(null, registrar, asset.id, { asOf: '2004-02-30' }),
    { code: 'INVALID_ASSET_DISPOSAL_CUTOFF' });

  const endHistoricalFixture = new Error('Encerrar cenário de corte da baixa');
  await assert.rejects(transaction(db, async client => {
    await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
    await client.query('ALTER TABLE erp_asset_disposal DISABLE TRIGGER erp_asset_disposal_guard');
    await client.query(`UPDATE erp_asset_disposal SET created_at = '2026-03-01T23:59:59.999999Z',
      reviewed_at = '2026-03-02T00:00:00Z' WHERE id = $1`, [accepted.id]);
    await client.query(`UPDATE erp_asset_disposal SET created_at = '2026-03-02T00:00:00Z',
      reviewed_at = '2026-03-02T23:59:59.999999Z' WHERE id = $1`, [rejected.id]);
    const cutoff = { asOf: '2026-03-01', status: 'PENDING' };
    const pendingPage = await listAssetDisposal(client, registrar, asset.id, cutoff);
    assert.equal(pendingPage.asOf, cutoff.asOf);
    assert.deepEqual(pendingPage.postings.map(({ id, status, reviewedAt, reviewedBy, reviewReason, postedEntryId }) =>
      [id, status, reviewedAt, reviewedBy, reviewReason, postedEntryId]), [[accepted.id, 'PENDING', null, null, null, null]]);
    const [historical] = (await listAssetDisposal(client, reviewer, asset.id, { ...cutoff, reviewActions: '1' })).postings;
    for (const action of Object.values(historical.reviewActions)) {
      assert.equal(action.allowed, false);
      assert.equal(action.blocker.code, 'ASSET_DISPOSAL_HISTORICAL_VIEW');
    }
    assert.deepEqual(await exportAssetDisposal(client, registrar, asset.id, cutoff),
      { schemaVersion: 1, assetId: asset.id, filters: cutoff, ...pendingPage });
    assert.deepEqual((await listAssetDisposal(client, registrar, asset.id, { ...cutoff, status: 'APPROVED' })).postings, []);
    const decidedPage = await listAssetDisposal(client, registrar, asset.id, { asOf: '2026-03-02' });
    assert.deepEqual(decidedPage.postings.map(({ id, status, postedEntryId }) => [id, status, postedEntryId]), [
      [rejected.id, 'REJECTED', null], [accepted.id, 'APPROVED', disposalLedger.id],
    ]);
    throw endHistoricalFixture;
  }), error => error === endHistoricalFixture);

  const otherAsset = await transaction(db, client => createAsset(client, registrar, {
    assetTag: 'DISP-02', name: 'Outro ativo', acquisitionDate: '2026-01-05', acquisitionAmountMinor: 1000,
    residualAmountMinor: 0, usefulLifeMonths: 12,
  }));
  await assert.rejects(exportAssetDisposalPosting(db, registrar, otherAsset.id, accepted.id), { code: 'ASSET_DISPOSAL_NOT_FOUND' });
  assert.deepEqual(await exportAssetDisposal(db, registrar, otherAsset.id),
    { schemaVersion: 1, assetId: otherAsset.id, postings: [], truncated: false });
  await assert.rejects(exportAssetDisposal(db, actor('viewer'), asset.id), { code: 'ASSET_DISPOSAL_ACCESS_DENIED' });
  await assert.rejects(exportAssetDisposal(db, { ...registrar, branchId: 'horizonte-mg' }, asset.id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetDisposal(db, registrar, 'inválido'), { code: 'INVALID_ASSET_IDENTIFIER' });
});
