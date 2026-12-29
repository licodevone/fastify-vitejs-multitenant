import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAssetDepreciation, exportAssetDepreciation, exportAssetDepreciationPosting, listAssetDepreciation,
  readDepreciationCoverage, reviewAssetDepreciation } from './depreciation.mjs';
import { actOnAsset, createAsset } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('depreciação protege competência, revisão e partidas exatas com concorrência', { skip: !testUrl }, async t => {
  const schema = `erp_dep_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const forRole = role => ({ id: role, role, companyId: 'horizonte', branchId: 'horizonte-sp' });
  const manager = forRole('asset_manager');
  const reviewer = forRole('accounting_manager');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, parent_code, postable) VALUES
    ('horizonte','DEPRECIATION_EXPENSE','Depreciação','EXPENSE','5',true),
    ('horizonte','ACCUMULATED_DEPRECIATION','Depreciação acumulada','ASSET','1',true)`);
  const asset = await transaction(db, client => createAsset(client, forRole('asset_registrar'), {
    assetTag: 'ASSET-DEP', name: 'Ativo de teste', acquisitionDate: '2026-01-01', acquisitionAmountMinor: 10001,
    residualAmountMinor: 1000, usefulLifeMonths: 3,
  }));
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'activate', { effectiveDate: '2026-01-23', reason: 'Ativação conferida' }));
  const data = { period: '2026-01', debitAccount: 'DEPRECIATION_EXPENSE', creditAccount: 'ACCUMULATED_DEPRECIATION', reason: 'Depreciação de janeiro' };
  const coverage = (filters = {}, actor = reviewer) => readDepreciationCoverage(db, actor, { period: data.period, ...filters });
  assert.deepEqual((await coverage()).summary, [{ currency: 'BRL', status: 'MISSING', assetCount: '1', scheduledMinor: '3001' }]);
  assert.deepEqual((await coverage({ period: '2026-02' })).summary, [{ currency: 'BRL', status: 'MISSING', assetCount: '1', scheduledMinor: '3000' }]);
  const create = (payload = data) => transaction(db, client => createAssetDepreciation(client, manager, asset.id, payload));
  await assert.rejects(create({ ...data, debitAccount: 'BANK' }), { code: 'INVALID_ASSET_DEPRECIATION_ACCOUNTS' });
  const attempts = await Promise.allSettled([create(), create()]);
  const accepted = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(accepted.amountMinor, '3001');
  assert.equal((await coverage({ status: 'PENDING' })).assets[0].postingId, accepted.id);
  const freshPending = await coverage({ minPendingDays: '0' });
  assert.deepEqual(freshPending.filters, { status: null, minPendingDays: 0 });
  assert.equal(freshPending.assets[0].reviewDays, '0');
  assert.deepEqual((await coverage({ status: 'MISSING', reviewTiming: '1', period: '2026-02' })).assets.map(row => row.reviewDays), [null]);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'ASSET_DEPRECIATION_DUPLICATE');
  await assert.rejects(listAssetDepreciation(db, { ...reviewer, branchId: 'horizonte-mg' }, asset.id), { code: 'ASSET_NOT_FOUND' });
  const approve = (actor = reviewer) => transaction(db, client => reviewAssetDepreciation(client, actor, asset.id, accepted.id,
    { decision: 'approve', reason: 'Contas e projeção conferidas' }));
  await assert.rejects(approve({ ...reviewer, id: manager.id }), { code: 'ASSET_DEPRECIATION_SEGREGATION' });
  await transaction(db, client => changePeriod(client, reviewer, { period: data.period, action: 'close', reason: 'Fechamento' }));
  await assert.rejects(approve(), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  const pending = await listAssetDepreciation(db, reviewer, asset.id);
  assert.equal(pending.postings[0].status, 'PENDING');
  assert.deepEqual(await exportAssetDepreciation(db, reviewer, asset.id), { schemaVersion: 1, assetId: asset.id, ...pending });
  assert.deepEqual(await exportAssetDepreciationPosting(db, reviewer, asset.id, accepted.id), {
    schemaVersion: 1, posting: pending.postings[0], ledgerEntry: null,
  });
  assert.deepEqual((await exportAssetDepreciationPosting(db, reviewer, asset.id, accepted.id, { check: '1' })).ledgerCheck,
    { status: 'NOT_POSTED', differences: [] });
  await transaction(db, client => changePeriod(client, reviewer, { period: data.period, action: 'reopen', reason: 'Reaberto para teste' }));
  const reviews = await Promise.allSettled([approve(), approve()]);
  assert.equal(reviews.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'ASSET_DEPRECIATION_ALREADY_REVIEWED');
  const { entries } = await listLedger(db, reviewer, { period: data.period });
  assert.deepEqual(entries[0].lines, [
    { account: data.debitAccount, debitMinor: '3001', creditMinor: '0' },
    { account: data.creditAccount, debitMinor: '0', creditMinor: '3001' },
  ]);
  const posted = await listAssetDepreciation(db, reviewer, asset.id);
  const dossier = await exportAssetDepreciation(db, forRole('asset_registrar'), asset.id.toUpperCase());
  assert.deepEqual(dossier, { schemaVersion: 1, assetId: asset.id, ...posted });
  const [evidence] = dossier.postings;
  assert.equal(evidence.status, 'APPROVED');
  assert.equal(evidence.amountMinor, '3001');
  assert.equal(evidence.createdBy, manager.id);
  assert.equal(evidence.reviewedBy, reviewer.id);
  assert.equal(evidence.reviewReason, 'Contas e projeção conferidas');
  assert.equal(evidence.postedEntryId, String(entries[0].id));
  const postedCoverage = await coverage({ status: 'APPROVED' });
  assert.deepEqual(postedCoverage.summary, [{ currency: 'BRL', status: 'APPROVED', assetCount: '1', scheduledMinor: '3001' }]);
  assert.equal(postedCoverage.assets[0].postedEntryId, evidence.postedEntryId);
  assert.equal((await coverage({ reviewTiming: '1', status: 'APPROVED' })).assets[0].reviewDays, '0');
  assert.deepEqual((await coverage({ minPendingDays: '0' })).assets, []);
  assert.deepEqual(await exportAssetDepreciation(db, reviewer, asset.id, { status: 'APPROVED' }),
    { ...dossier, filters: { status: 'APPROVED' } });
  const filters = { status: 'APPROVED', period: data.period };
  assert.deepEqual(await exportAssetDepreciation(db, reviewer, asset.id, filters), { ...dossier, filters });
  assert.deepEqual(await listAssetDepreciation(db, reviewer, asset.id, { ...filters, period: '2026-02' }), { postings: [], truncated: false });
  await assert.rejects(listAssetDepreciation(null, reviewer, asset.id, { period: '2026-01\n' }), { code: 'INVALID_ASSET_DEPRECIATION_PERIOD' });
  assert.deepEqual(await exportAssetDepreciationPosting(db, forRole('asset_registrar'), asset.id, accepted.id.toUpperCase()), {
    schemaVersion: 1, posting: evidence, ledgerEntry: { id: evidence.postedEntryId, period: data.period, currency: asset.currency,
      occurredAt: entries[0].occurredAt, lines: entries[0].lines },
  });
  await assert.rejects(exportAssetDepreciationPosting(db, { ...reviewer, branchId: 'horizonte-mg' }, asset.id, accepted.id), { code: 'ASSET_DEPRECIATION_NOT_FOUND' });
  await assert.rejects(exportAssetDepreciationPosting(db, forRole('requester'), asset.id, accepted.id), { code: 'ASSET_DEPRECIATION_ACCESS_DENIED' });
  assert.deepEqual(await listAssetDepreciation(db, reviewer, asset.id, { status: 'REJECTED' }),
    { postings: [], truncated: false });
  await assert.rejects(exportAssetDepreciation(db, reviewer, asset.id, { status: 'INVALID' }),
    { code: 'INVALID_ASSET_POSTING_STATUS' });
  await assert.rejects(exportAssetDepreciation(db, { ...reviewer, branchId: 'horizonte-mg' }, asset.id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetDepreciation(db, forRole('requester'), asset.id), { code: 'ASSET_DEPRECIATION_ACCESS_DENIED' });
  assert.equal((await reconcileLedger(db, reviewer, { period: data.period })).balanced, true);
  await assert.rejects(db.query('UPDATE erp_asset_depreciation SET reason = $2 WHERE id = $1', [accepted.id, 'alterada']), /immutable/);
  await assert.rejects(transaction(db, client => actOnAsset(client, manager, asset.id, 'dispose',
    { effectiveDate: '2026-01-31', reason: 'Baixa retroativa' })), { code: 'ASSET_DISPOSAL_DEPRECIATION_CONFLICT' });
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'dispose', { effectiveDate: '2026-02-01', reason: 'Baixa em fevereiro' }));
  assert.deepEqual((await coverage({ period: '2026-02' })).assets, []);
  await assert.rejects(create({ ...data, period: '2026-02' }), { code: 'ASSET_DEPRECIATION_NOT_SCHEDULED' });
  assert.deepEqual((await exportAssetDepreciationPosting(db, reviewer, asset.id, accepted.id, { check: '1' })).ledgerCheck,
    { status: 'MATCHED', differences: [] });
  await db.query("INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor) VALUES ($1,3,'FORA_DA_PROPOSTA',1,0)", [evidence.postedEntryId]);
  assert.deepEqual((await exportAssetDepreciationPosting(db, reviewer, asset.id, accepted.id, { check: '1' })).ledgerCheck,
    { status: 'DIVERGENT', differences: ['LINES'] });
  await db.query(`INSERT INTO erp_fixed_asset (id, company_id, branch_id, asset_tag, name, currency, acquisition_date,
    acquisition_amount_minor, residual_amount_minor, useful_life_months, status, created_by, activated_by, activation_date)
    SELECT gen_random_uuid(), 'horizonte', 'horizonte-sp', 'PAGED-' || lpad(i::text, 3, '0'), 'Ativo', 'USD', '2026-01-01',
      9007199254740991, 0, 1, 'ACTIVE', 'registrar', 'manager', '2026-01-01' FROM generate_series(1,101) i`);
  const page = await coverage({ status: 'MISSING' });
  const nextPage = await coverage({ status: 'MISSING', cursor: page.nextCursor });
  assert.equal(page.assets.length, 100);
  assert.deepEqual(page.summary, [{ currency: 'USD', status: 'MISSING', assetCount: '101', scheduledMinor: '909727124728840091' }]);
  assert.deepEqual(nextPage.summary, page.summary);
  assert.deepEqual(nextPage.assets.map(row => row.assetTag), ['PAGED-101']);
  const searched = await coverage({ currency: 'USD', q: ' paged- ' });
  assert.deepEqual(searched.filters, { status: null, currency: 'USD', q: 'paged-' });
  assert.deepEqual(searched.assets, page.assets);
  assert.deepEqual(searched.summary, page.summary);
  const searchedTail = await coverage({ currency: 'USD', q: 'paged-', cursor: searched.nextCursor });
  assert.deepEqual(searchedTail.assets, nextPage.assets);
  assert.deepEqual(searchedTail.summary, searched.summary);
  const scheduledSelection = { currency: 'USD', minScheduledMinor: '9007199254740991', maxScheduledMinor: '9007199254740991' };
  const scheduledPage = await coverage(scheduledSelection);
  assert.deepEqual(scheduledPage.assets, page.assets);
  assert.deepEqual(scheduledPage.summary, page.summary);
  assert.deepEqual(scheduledPage.filters, { status: null, ...scheduledSelection });
  assert.deepEqual((await coverage({ ...scheduledSelection, cursor: scheduledPage.nextCursor })).assets, nextPage.assets);
  assert.deepEqual((await coverage({ currency: 'USD', maxScheduledMinor: '9007199254740990' })).summary, []);
  for (const filters of [{ minScheduledMinor: '1.5' }, { maxScheduledMinor: '12\n' }, { minScheduledMinor: '2', maxScheduledMinor: '1' }]) {
    await assert.rejects(coverage(filters), { code: 'INVALID_ASSET_DEPRECIATION_SCHEDULED_AMOUNT' });
  }
  assert.deepEqual((await coverage({ currency: 'BRL', q: 'ATIVO DE TESTE' })).assets, postedCoverage.assets);
  for (const filters of [{ currency: 'BRL', q: 'paged-' }, { q: '%' }, { q: '_' }]) {
    const empty = await coverage(filters);
    assert.deepEqual(empty.assets, []);
    assert.deepEqual(empty.summary, []);
  }
  await assert.rejects(coverage({ currency: 'BRL\n' }), { code: 'INVALID_ASSET_DEPRECIATION_COVERAGE_CURRENCY' });
  await assert.rejects(coverage({ q: '\0' }), { code: 'INVALID_ASSET_DEPRECIATION_COVERAGE_SEARCH' });
  const matched = await coverage({ amountState: 'MATCHED', status: 'APPROVED' });
  assert.equal(matched.assets[0].assetId, asset.id);
  assert.equal(matched.assets[0].amountDifferenceMinor, '0');
  const firstUnposted = await coverage({ amountState: 'WITHOUT_POSTING' });
  const lastUnposted = await coverage({ amountState: 'WITHOUT_POSTING', cursor: firstUnposted.nextCursor });
  assert.deepEqual(lastUnposted.summary, firstUnposted.summary);
  assert.equal(lastUnposted.assets[0].amountDifferenceMinor, null);
  assert.equal(lastUnposted.filters.amountState, 'WITHOUT_POSTING');
  await db.query(`INSERT INTO erp_asset_depreciation (id, asset_id, company_id, branch_id, asset_tag, period, currency,
    amount_minor, debit_account, credit_account, reason, created_by, created_at)
    SELECT gen_random_uuid(), id, company_id, branch_id, asset_tag, DATE '2026-01-01',
      CASE WHEN asset_tag = 'PAGED-002' THEN 'BRL' ELSE currency END,
      9007199254740990, 'EXPENSE', 'ASSET', 'Conferência sintética', 'manager',
      statement_timestamp() - CASE WHEN asset_tag = 'PAGED-001' THEN interval '3 days 6 hours' ELSE interval '1 day 6 hours' END
    FROM erp_fixed_asset WHERE asset_tag IN ('PAGED-001', 'PAGED-002')`);
  const divergences = await coverage({ amountState: 'DIVERGENT' });
  assert.deepEqual(divergences.assets.map(row => [row.assetTag, row.amountState, row.postingCurrency, row.amountDifferenceMinor]), [
    ['PAGED-001', 'DIVERGENT', 'USD', '-1'], ['PAGED-002', 'DIVERGENT', 'BRL', null],
  ]);
  assert.deepEqual(divergences.summary, [{ currency: 'USD', status: 'PENDING', assetCount: '2', scheduledMinor: '18014398509481982' }]);
  const aged = await coverage({ minPendingDays: '3', amountState: 'DIVERGENT' });
  assert.deepEqual(aged.assets.map(row => [row.assetTag, row.reviewDays]), [['PAGED-001', '3']]);
  assert.deepEqual(aged.summary, [{ currency: 'USD', status: 'PENDING', assetCount: '1', scheduledMinor: '9007199254740991' }]);
  const agedTail = await coverage({ minPendingDays: '3', amountState: 'DIVERGENT', cursor: 'PAGED-001' });
  assert.deepEqual(agedTail.assets, []);
  assert.deepEqual(agedTail.summary, aged.summary);
  assert.deepEqual((await coverage({ minPendingDays: '4' })).assets, []);
  assert.deepEqual((await coverage({ minPendingDays: '0' }, { ...reviewer, branchId: 'horizonte-mg' })).assets, []);
  await assert.rejects(coverage({ minPendingDays: '3651' }), { code: 'INVALID_ASSET_DEPRECIATION_MIN_PENDING_DAYS' });
  await assert.rejects(coverage({ reviewTiming: '0' }), { code: 'INVALID_ASSET_DEPRECIATION_REVIEW_TIMING' });
  await assert.rejects(coverage({ amountState: 'INVALID' }), { code: 'INVALID_ASSET_DEPRECIATION_AMOUNT_STATE' });
  assert.deepEqual((await coverage({}, { ...reviewer, branchId: 'horizonte-mg' })).assets, []);
  await assert.rejects(coverage({}, forRole('requester')), { code: 'ASSET_DEPRECIATION_ACCESS_DENIED' });

  await t.test('reconstitui parecer e status pelo fim da data UTC antes de aplicar o filtro', async () => {
    const [historicalId, laterId] = [randomUUID(), randomUUID()];
    await db.query(`INSERT INTO erp_asset_depreciation (id, asset_id, company_id, branch_id, asset_tag, period, currency,
      amount_minor, debit_account, credit_account, reason, created_by, created_at, status, reviewed_by, reviewed_at, review_reason)
      VALUES ($1, $3, 'horizonte', 'horizonte-sp', 'ASSET-DEP', DATE '2026-02-01', 'BRL', 3000, $4, $5, 'Solicitação histórica', $6,
        '2000-01-01T23:59:59.999999Z', 'REJECTED', $7, '2000-01-02T00:00:00Z', 'Parecer posterior'),
       ($2, $3, 'horizonte', 'horizonte-sp', 'ASSET-DEP', DATE '2026-02-01', 'BRL', 3000, $4, $5, 'Solicitação posterior', $6,
        '2000-01-02T00:00:00Z', 'PENDING', NULL, NULL, NULL)`, [historicalId, laterId, asset.id, data.debitAccount, data.creditAccount,
      manager.id, reviewer.id]);
    const historicFilters = { period: '2026-02', status: 'PENDING', asOf: '2000-01-01' };
    const historic = await listAssetDepreciation(db, reviewer, asset.id, historicFilters);
    assert.equal(historic.asOf, historicFilters.asOf);
    assert.deepEqual(historic.postings.map(({ id, status, reviewedBy, reviewedAt, reviewReason, postedEntryId }) =>
      [id, status, reviewedBy, reviewedAt, reviewReason, postedEntryId]), [[historicalId, 'PENDING', null, null, null, null]]);
    assert.deepEqual(await exportAssetDepreciation(db, reviewer, asset.id, historicFilters), {
      schemaVersion: 1, assetId: asset.id, filters: historicFilters, ...historic,
    });
    assert.deepEqual((await listAssetDepreciation(db, reviewer, asset.id, { ...historicFilters, status: 'REJECTED' })).postings, []);
    const after = await listAssetDepreciation(db, reviewer, asset.id, { ...historicFilters, asOf: '2000-01-02', status: undefined });
    assert.deepEqual(after.postings.map(({ id, status, reviewReason }) => [id, status, reviewReason]),
      [[laterId, 'PENDING', null], [historicalId, 'REJECTED', 'Parecer posterior']]);
    await assert.rejects(listAssetDepreciation(null, reviewer, asset.id, { asOf: '2000-02-30' }), { code: 'INVALID_ASSET_DEPRECIATION_CUTOFF' });
    await assert.rejects(listAssetDepreciation(db, { ...reviewer, branchId: 'horizonte-mg' }, asset.id, historicFilters), { code: 'ASSET_NOT_FOUND' });
  });
});
