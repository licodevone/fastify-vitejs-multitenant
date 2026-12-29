import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { actOnOperationalAlert, createOperationalAlert, listOperationalAlerts } from './alerts.mjs';
import { detectIntegrationAlerts, getIntegrationAlertCoverage, scanBranchIntegrationAlerts } from './integration-alerts.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('diagnóstico de cobertura exige perfil técnico ou controladoria e escopo de filial', async () => {
  const actor = { id: 'user', companyId: 'co', branchId: 'main', role: 'requester' };
  await assert.rejects(getIntegrationAlertCoverage(null, actor), { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(getIntegrationAlertCoverage(null, { ...actor, role: 'controller', branchId: '' }),
    { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(scanBranchIntegrationAlerts(null, { ...actor, role: 'controller' }),
    { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(scanBranchIntegrationAlerts(null, { ...actor, role: 'operations', companyId: '' }),
    { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  for (const filters of [
    { from: '2020-03-29' },
    { from: '2020-03-30', to: '2020-03-29' },
    { from: '2020-02-30', to: '2020-03-29' },
    { from: '2020-03-01', to: '2020-04-01' },
  ]) {
    await assert.rejects(getIntegrationAlertCoverage(null, { ...actor, role: 'controller' }, filters),
      { code: 'INVALID_INTEGRATION_COVERAGE_DATES' });
  }
});

test('evidências persistidas geram alertas por filial, sem duplicatas ou exposição de dados de origem', { skip: !url }, async t => {
  const schema = `erp_integ_alert_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../fiscal/006-incoming-nfe.sql', '../opening-stock/030-opening-stock.sql',
    '../regulatory/024-regulatory-changes.sql', '../tax-rules/025-tax-rule-versions.sql', '../tax-rules/094-tax-catalog-publications.sql',
    './099-operational-alerts.sql',
    '../migration/100-master-import-reconciliation.sql', '../opening-stock/103-opening-stock-reconciliation.sql',
    '../projects/014-projects.sql', '../projects/104-project-contracts.sql', '../projects/106-project-billing.sql',
    '../projects/183-project-billing-fiscal-reference.sql',
    '../transport/017-transport.sql', '../transport-fiscal/032-transport-fiscal.sql',
    './195-tax-publication-alert-index.sql', './208-project-billing-fiscal-reference-alert-index.sql',
    './210-transport-fiscal-preview-alert-index.sql', '../bank/219-bank-balance-evidence.sql',
    './223-bank-balance-evidence-alert-index.sql', '../fiscal/220-incoming-nfe-internal-tests.sql',
    './226-nfe-internal-test-alert-index.sql', '../inventory/007-inventory-counts.sql',
    '../inventory/221-inventory-posting-evidence-records.sql', '../inventory/227-inventory-posting-evidence-review.sql',
    './228-inventory-posting-evidence-alert-index.sql', '../migration/215-master-import-manifest-evidence.sql',
    './230-master-import-manifest-alert-index.sql', '../rollout/029-rollout-waves.sql', '../rollout/063-rollout-parallel-run.sql',
    '../rollout/067-rollout-rehearsals.sql', './231-rollout-parallel-alert-index.sql', './236-rollout-rehearsal-alert-index.sql',
    '../localization/064-cross-border-evidence.sql', './237-cross-border-alert-index.sql',
    '../fiscal/229-incoming-nfe-internal-test-review.sql', './238-nfe-internal-test-review-alert-index.sql',
    '../rollout/069-rollout-cutover-windows.sql', './240-rollout-cutover-window-alert-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','PT'),
      ('external','main','Externa','BR-SP');`);
  const actor = { id: 'ops', role: 'operations', companyId: 'co', branchId: 'main' };
  const addPreview = async ({ status, age, accessKey, companyId = 'co', branchId = 'main' }) => {
    const id = randomUUID();
    const purchaseId = randomUUID();
    await db.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, '{}')", [purchaseId, companyId, branchId]);
    await db.query(`INSERT INTO erp_incoming_nfe
      (id, company_id, branch_id, purchase_id, access_key, preview, comparison, xml_bytes, source, imported_by, imported_at)
      VALUES ($1, $6, $7, $2, $3, '{"verification":"unverified"}', jsonb_build_object('status', $4::text),
        100, 'manual-homologation-upload', 'operator', now() - ($5::integer * interval '1 day'))`,
    [id, purchaseId, accessKey, status, age, companyId, branchId]);
    return id;
  };
  const accessKey = '7'.repeat(44);
  const preview = await addPreview({ status: 'REVIEW_REQUIRED', age: 6, accessKey });
  await addPreview({ status: 'REVIEW_REQUIRED', age: 8, accessKey: '9'.repeat(44) });
  await addPreview({ status: 'PARTIAL_ORDER_QUANTITY', age: 1, accessKey: '1'.repeat(44) });
  await addPreview({ status: 'MATCHES_ORDER_FIELDS', age: 1, accessKey: '2'.repeat(44) });
  for (const [digit, importedAt] of [['3', '2020-03-29T02:59:59.999Z'], ['4', '2020-03-29T03:00:00Z'], ['5', '2020-03-30T03:00:00Z']]) {
    const id = await addPreview({ status: 'REVIEW_REQUIRED', age: 8, accessKey: digit.repeat(44) });
    await db.query('UPDATE erp_incoming_nfe SET imported_at = $2 WHERE id = $1', [id, importedAt]);
  }
  const rejected = randomUUID();
  const approved = randomUUID();
  const foreign = randomUUID();
  await db.query(`INSERT INTO erp_master_import_batch
    (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    VALUES ($1,'co','other',1,0,'[{}]','operator'), ($2,'co','other',1,0,'[{}]','operator'),
      ($3,'external','main',1,0,'[{}]','operator');`, [rejected, approved, foreign]);
  const confidentialReason = 'Motivo interno reservado';
  await db.query(`INSERT INTO erp_master_import_review (batch_id, decision, reason, evidence_reference, reviewed_by)
    VALUES ($1,'reject',$4,'private-evidence','reviewer'), ($2,'approve','Validado','ref','reviewer'),
      ($3,'reject',$4,'private-evidence','reviewer');`, [rejected, approved, foreign, confidentialReason]);

  const openingBatch = randomUUID();
  const mismatch = randomUUID();
  const openingReference = 'SALDO-LEGADO-RESERVADO';
  await db.query(`INSERT INTO erp_opening_stock_batch
    (id, company_id, branch_id, reference, cutoff_date, status, created_by, decided_by, decided_at, reason)
    VALUES ($1, 'co', 'main', $2, current_date, 'APPLIED', 'operator', 'controller', now(), 'Abertura validada')`,
  [openingBatch, openingReference]);
  await db.query(`INSERT INTO erp_opening_stock_reconciliation
    (id, company_id, branch_id, batch_id, reference, cutoff_date, rows, difference_count, rows_truncated, evidence_reference,
      reason, created_by, created_at)
    SELECT entry.id, 'co', 'main', $1, $2, current_date, '[{"sku":"SKU-RESERVADO"}]', entry.differences, false, 'private-evidence',
      $3, 'operator', now() - entry.age * interval '1 day'
    FROM (VALUES ($4::uuid, 1, 1), (gen_random_uuid(), 1, 8), (gen_random_uuid(), 0, 1),
      (gen_random_uuid(), 1, -1)) AS entry(id, differences, age)`,
  [openingBatch, openingReference, confidentialReason, mismatch]);

  await assert.rejects(createOperationalAlert(db, actor, { reference: `auto-integration:nfe-preview:${preview}`, category: 'INTEGRATION',
    severity: 'MEDIUM', summary: 'Manual', evidenceReference: 'REF' }), { code: 'OPERATIONAL_ALERT_AUTOMATIC_REFERENCE' });
  const evidenceCounts = (source, eligible, materialized, pending) => ({ source, eligible, materialized, pending });
  const coverage = await getIntegrationAlertCoverage(db, actor);
  assert.ok(Date.parse(coverage.from) < Date.parse(coverage.to));
  assert.deepEqual(coverage.sources, [
    evidenceCounts('NFE_PREVIEW', '1', '0', '1'),
    evidenceCounts('MASTER_IMPORT', '0', '0', '0'),
    evidenceCounts('OPENING_STOCK_RECONCILIATION', '1', '0', '1'),
    evidenceCounts('TAX_CATALOG_PUBLICATION', '0', '0', '0'),
    evidenceCounts('PROJECT_BILLING_FISCAL_REFERENCE', '0', '0', '0'),
    evidenceCounts('TRANSPORT_FISCAL_PREVIEW', '0', '0', '0'),
    evidenceCounts('BANK_BALANCE_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST', '0', '0', '0'),
    evidenceCounts('INVENTORY_POSTING_EVIDENCE', '0', '0', '0'),
    evidenceCounts('MASTER_IMPORT_MANIFEST', '0', '0', '0'),
    evidenceCounts('ROLLOUT_PARALLEL_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_REHEARSAL', '0', '0', '0'),
    evidenceCounts('CROSS_BORDER_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_WINDOW', '0', '0', '0'),
  ]);
  const dates = { from: '2020-03-29', to: '2020-03-29' };
  const historical = await getIntegrationAlertCoverage(db, actor, dates);
  const dailySelection = { from: '2020-03-28', to: '2020-03-31', daily: '1' };
  const dailyCoverage = await getIntegrationAlertCoverage(db, actor, dailySelection);
  assert.deepEqual(dailyCoverage.daily, ['2020-03-28', '2020-03-29', '2020-03-30', '2020-03-31'].map((day, index) =>
    ({ day, eligible: index === 3 ? '0' : '1', materialized: '0', pending: index === 3 ? '0' : '1' })));
  const dailyOther = await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' }, dailySelection);
  assert.ok(dailyOther.daily.every(row => row.eligible === '0'));
  const dailyWithDetail = await getIntegrationAlertCoverage(db, actor, { ...dailySelection, detailStatus: 'MATERIALIZED', limit: '1' });
  assert.deepEqual(dailyWithDetail.daily, dailyCoverage.daily);
  assert.deepEqual(dailyWithDetail.detail.entries, []);
  const dailyBySource = await getIntegrationAlertCoverage(db, actor, { from: dailySelection.from, to: dailySelection.to,
    dailySource: 'OPENING_STOCK_RECONCILIATION', detailSource: 'NFE_PREVIEW', detailTimingSummary: '1' });
  assert.equal(dailyBySource.dailySource, 'OPENING_STOCK_RECONCILIATION');
  assert.deepEqual(dailyBySource.sources, dailyCoverage.sources);
  assert.ok(dailyBySource.daily.every(row => row.eligible === '0'));
  assert.equal(dailyBySource.detail.entries.length, 3);
  const matchingDailySource = await getIntegrationAlertCoverage(db, actor, { ...dailySelection, dailySource: 'NFE_PREVIEW' });
  assert.deepEqual(matchingDailySource.daily, dailyCoverage.daily);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { dailySource: 'NFE_PREVIEW' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DAILY_SOURCE' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { daily: '1' }), { code: 'INVALID_INTEGRATION_COVERAGE_DAILY' });
  const detailSelection = { detailSource: 'NFE_PREVIEW', detailStatus: 'PENDING' };
  const detailReport = await getIntegrationAlertCoverage(db, actor, detailSelection);
  assert.deepEqual(detailReport.sources, coverage.sources);
  assert.deepEqual(detailReport.detail.filters, { source: 'NFE_PREVIEW', status: 'PENDING' });
  assert.deepEqual(detailReport.detail.entries.map(({ observedAt, ...row }) => row), [
    { source: 'NFE_PREVIEW', evidenceReference: `NFE-PREVIEW:${preview}`, status: 'PENDING', alertId: null },
  ]);
  assert.ok(Number.isFinite(Date.parse(detailReport.detail.entries[0].observedAt)));
  const pendingLifecycle = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailLifecycle: '1' });
  assert.equal(pendingLifecycle.detail.filteredCount, '1');
  assert.equal(pendingLifecycle.detail.entries[0].alertStatus, null);
  const pendingTiming = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailMinHours: '144' });
  assert.deepEqual(pendingTiming.sources, coverage.sources);
  assert.equal(pendingTiming.detail.filters.minHours, 144);
  assert.equal(pendingTiming.detail.filteredCount, '1');
  assert.equal(pendingTiming.detail.entries[0].alertCreatedAt, null);
  assert.equal(pendingTiming.detail.entries[0].elapsedHours, 144);
  const tooRecent = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailMinHours: '145' });
  assert.deepEqual(tooRecent.detail.entries, []);
  assert.equal(tooRecent.detail.filteredCount, '0');
  const elapsedBand = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailMinHours: '144', detailMaxHours: '144' });
  assert.deepEqual(elapsedBand.detail.entries, pendingTiming.detail.entries);
  assert.equal(elapsedBand.detail.filters.maxHours, 144);
  const tooOld = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailMaxHours: '143' });
  assert.deepEqual(tooOld.detail.entries, []);
  assert.equal(tooOld.detail.filteredCount, '0');
  await assert.rejects(getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailMaxHours: '143',
    detailCursor: pendingTiming.detail.entries[0].evidenceReference }), { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailMinHours: '145', detailMaxHours: '144' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_MAX_HOURS' });
  const timingSummarySelection = { detailTimingSummary: '1', limit: '1' };
  const firstTimingPage = await getIntegrationAlertCoverage(db, actor, timingSummarySelection);
  assert.equal(firstTimingPage.detail.filters.timingSummary, '1');
  assert.equal(firstTimingPage.detail.filteredCount, '2');
  assert.equal(firstTimingPage.detail.entries.length, 1);
  assert.deepEqual(firstTimingPage.detail.timingSummary, [
    { source: 'NFE_PREVIEW', status: 'PENDING', lessThan1: '0', from1To23: '0', from24To71: '0', from72: '1' },
    { source: 'OPENING_STOCK_RECONCILIATION', status: 'PENDING', lessThan1: '0', from1To23: '0', from24To71: '1', from72: '0' },
  ]);
  const nextTimingPage = await getIntegrationAlertCoverage(db, actor,
    { ...timingSummarySelection, detailCursor: firstTimingPage.detail.nextCursor });
  assert.deepEqual(nextTimingPage.detail.timingSummary, firstTimingPage.detail.timingSummary);
  assert.equal(nextTimingPage.detail.entries.length, 1);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, {
    ...timingSummarySelection, detailSource: 'NFE_PREVIEW', detailMinHours: '145',
  })).detail.timingSummary, []);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailTimingSummary: '0' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_TIMING_SUMMARY' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailTiming: '0' }), { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_TIMING' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailMinHours: '876001' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_MIN_HOURS' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailLifecycle: '0' }), { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_LIFECYCLE' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailAlertStatus: 'PENDING' }), { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_FILTER' });
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' }, detailSelection)).detail.entries, []);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailSource: 'OTHER' }), { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_FILTER' });
  assert.deepEqual(historical, {
    from: '2020-03-29T03:00:00.000Z', to: '2020-03-30T03:00:00.000Z',
    calendar: { ...dates, timeZone: 'America/Sao_Paulo' },
    sources: [
      evidenceCounts('NFE_PREVIEW', '1', '0', '1'),
      evidenceCounts('MASTER_IMPORT', '0', '0', '0'),
      evidenceCounts('OPENING_STOCK_RECONCILIATION', '0', '0', '0'),
      evidenceCounts('TAX_CATALOG_PUBLICATION', '0', '0', '0'),
      evidenceCounts('PROJECT_BILLING_FISCAL_REFERENCE', '0', '0', '0'),
      evidenceCounts('TRANSPORT_FISCAL_PREVIEW', '0', '0', '0'),
      evidenceCounts('BANK_BALANCE_EVIDENCE', '0', '0', '0'),
      evidenceCounts('NFE_INTERNAL_TEST', '0', '0', '0'),
      evidenceCounts('INVENTORY_POSTING_EVIDENCE', '0', '0', '0'),
      evidenceCounts('MASTER_IMPORT_MANIFEST', '0', '0', '0'),
      evidenceCounts('ROLLOUT_PARALLEL_REVIEW', '0', '0', '0'),
      evidenceCounts('ROLLOUT_CUTOVER_REHEARSAL', '0', '0', '0'),
      evidenceCounts('CROSS_BORDER_EVIDENCE', '0', '0', '0'),
      evidenceCounts('NFE_INTERNAL_TEST_REVIEW', '0', '0', '0'),
      evidenceCounts('ROLLOUT_CUTOVER_WINDOW', '0', '0', '0'),
    ],
  });
  const lisbon = await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' }, dates);
  assert.deepEqual(lisbon.calendar, { ...dates, timeZone: 'Europe/Lisbon' });
  assert.equal(lisbon.from, '2020-03-29T00:00:00.000Z');
  assert.equal(lisbon.to, '2020-03-29T23:00:00.000Z');
  assert.ok(lisbon.sources.every(row => row.eligible === '0'));
  const manualScans = await Promise.all([scanBranchIntegrationAlerts(db, actor), scanBranchIntegrationAlerts(db, actor)]);
  assert.deepEqual(manualScans.sort((left, right) => left.created - right.created),
    [{ created: 0, batchLimit: 250 }, { created: 2, batchLimit: 250 }]);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const recordedDetail = await getIntegrationAlertCoverage(db, actor, { ...detailSelection, detailStatus: 'MATERIALIZED' });
  const recordedAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === `NFE-PREVIEW:${preview}`);
  assert.equal(recordedDetail.detail.entries[0].alertId, recordedAlert.id);
  const recordedTiming = await getIntegrationAlertCoverage(db, actor, { detailTiming: '1', detailReference: recordedAlert.evidenceReference });
  assert.equal(recordedTiming.detail.entries[0].alertCreatedAt, recordedAlert.createdAt.toISOString());
  assert.equal(recordedTiming.detail.entries[0].elapsedHours, 144);
  const alertDay = recordedAlert.createdAt.toISOString().slice(0, 10);
  const alertDates = { detailAlertFrom: alertDay, detailAlertTo: alertDay };
  const registeredOnDay = await getIntegrationAlertCoverage(db, actor,
    { ...alertDates, detailReference: recordedAlert.evidenceReference, detailTargetHours: '144', detailTargetStatus: 'EXCEEDED' });
  assert.deepEqual(registeredOnDay.detail.filters, {
    source: null, status: null, reference: recordedAlert.evidenceReference, alertFrom: alertDay, alertTo: alertDay,
    targetHours: 144, targetStatus: 'EXCEEDED',
  });
  assert.equal(registeredOnDay.detail.filteredCount, '1');
  assert.equal(registeredOnDay.detail.entries[0].alertCreatedAt, recordedAlert.createdAt.toISOString());
  const registeredWithinBand = await getIntegrationAlertCoverage(db, actor, { ...alertDates,
    detailReference: recordedAlert.evidenceReference, detailTargetHours: '144', detailTargetStatus: 'EXCEEDED', detailMaxHours: '144' });
  assert.deepEqual(registeredWithinBand.detail.entries, registeredOnDay.detail.entries);
  assert.equal(registeredWithinBand.detail.filters.maxHours, 144);
  const beforeAlert = { detailAlertTo: '2000-01-01' };
  const beforeRegistration = await getIntegrationAlertCoverage(db, actor, beforeAlert);
  assert.equal(beforeRegistration.detail.filteredCount, '0');
  assert.deepEqual(beforeRegistration.sources, registeredOnDay.sources);
  await assert.rejects(getIntegrationAlertCoverage(db, actor, { ...beforeAlert, detailCursor: recordedAlert.evidenceReference }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR' });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailAlertFrom: '2026-02-30' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_ALERT_DATES' });
  const recordedTimingSummary = await getIntegrationAlertCoverage(db, actor,
    { detailTimingSummary: '1', detailReference: recordedAlert.evidenceReference });
  assert.deepEqual(recordedTimingSummary.detail.timingSummary, [
    { source: 'NFE_PREVIEW', status: 'MATERIALIZED', lessThan1: '0', from1To23: '0', from24To71: '0', from72: '1' },
  ]);
  const targetSelection = { detailTargetHours: '144', limit: 1 };
  const targetFirst = await getIntegrationAlertCoverage(db, actor, targetSelection);
  assert.equal(targetFirst.detail.filters.targetHours, 144);
  assert.deepEqual(targetFirst.detail.targetSummary, [
    { source: 'NFE_PREVIEW', status: 'MATERIALIZED', withinTarget: '0', overTarget: '1' },
    { source: 'OPENING_STOCK_RECONCILIATION', status: 'MATERIALIZED', withinTarget: '1', overTarget: '0' },
  ]);
  const targetNext = await getIntegrationAlertCoverage(db, actor, { ...targetSelection, detailCursor: targetFirst.detail.nextCursor });
  assert.deepEqual(targetNext.detail.targetSummary, targetFirst.detail.targetSummary);
  assert.equal(targetNext.detail.entries[0].elapsedHours, 144);
  assert.equal(targetNext.detail.entries[0].targetStatus, 'EXCEEDED');
  const exceeded = await getIntegrationAlertCoverage(db, actor, { ...targetSelection, detailTargetStatus: 'EXCEEDED' });
  assert.equal(exceeded.detail.filters.targetStatus, 'EXCEEDED');
  assert.equal(exceeded.detail.filteredCount, '1');
  assert.deepEqual(exceeded.detail.entries, targetNext.detail.entries);
  assert.deepEqual(exceeded.detail.targetSummary, [targetFirst.detail.targetSummary[0]]);
  assert.deepEqual(exceeded.sources, targetFirst.sources);
  assert.equal(exceeded.detail.truncated, false);
  const within = await getIntegrationAlertCoverage(db, actor, { ...targetSelection, detailTargetStatus: 'WITHIN' });
  assert.deepEqual(within.detail.entries, targetFirst.detail.entries);
  assert.deepEqual(within.detail.targetSummary, [targetFirst.detail.targetSummary[1]]);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailTargetStatus: 'EXCEEDED' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_TARGET_STATUS' });
  const historyTarget = await getIntegrationAlertCoverage(db, actor, { ...dates, detailTargetHours: '1', dailySource: 'NFE_PREVIEW' });
  const historyWithin = await getIntegrationAlertCoverage(db, actor,
    { ...dates, detailTargetHours: '1', detailTargetStatus: 'WITHIN', dailySource: 'NFE_PREVIEW' });
  assert.deepEqual(historyWithin.daily, historyTarget.daily);
  assert.deepEqual(historyWithin.detail.entries, []);
  assert.equal(historyTarget.detail.entries[0].targetStatus, 'EXCEEDED');
  assert.deepEqual(historyTarget.detail.targetSummary, [
    { source: 'NFE_PREVIEW', status: 'PENDING', withinTarget: '0', overTarget: '1' },
  ]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' }, { ...dates, detailTargetHours: 1 })).detail.targetSummary, []);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailTargetHours: '1.5' }),
    { code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_TARGET_HOURS' });
  const openLifecycle = await getIntegrationAlertCoverage(db, actor, { detailAlertStatus: 'OPEN', limit: 1 });
  assert.equal(openLifecycle.detail.filteredCount, '2');
  assert.equal(openLifecycle.detail.entries[0].alertStatus, 'OPEN');
  const openNext = await getIntegrationAlertCoverage(db, actor, { detailAlertStatus: 'OPEN', limit: 1,
    detailCursor: openLifecycle.detail.nextCursor });
  assert.equal(openNext.detail.filteredCount, '2');
  assert.notEqual(openNext.detail.entries[0].alertId, openLifecycle.detail.entries[0].alertId);
  const controller = { ...actor, id: 'controller', role: 'controller' };
  await actOnOperationalAlert(db, controller, recordedAlert.id, { action: 'acknowledge', reason: 'Alerta conferido' });
  const acknowledged = await getIntegrationAlertCoverage(db, actor, { detailAlertStatus: 'ACKNOWLEDGED' });
  assert.equal(acknowledged.detail.entries[0].alertId, recordedAlert.id);
  assert.equal(acknowledged.detail.entries[0].alertStatus, 'ACKNOWLEDGED');
  await actOnOperationalAlert(db, controller, recordedAlert.id, { action: 'close', reason: 'Tratamento conferido', evidenceReference: 'REF-1' });
  const closed = await getIntegrationAlertCoverage(db, actor, { detailAlertStatus: 'CLOSED' });
  assert.deepEqual(closed.sources, recordedDetail.sources);
  assert.equal(closed.detail.filteredCount, '1');
  assert.equal(closed.detail.entries[0].alertStatus, 'CLOSED');
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, detailSelection)).detail.entries, []);
  for (const scope of [{ branchId: 'other' }, { companyId: 'external' }]) {
    assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, ...scope })).sources[1],
      evidenceCounts('MASTER_IMPORT', '1', '0', '1'));
  }
  const scanCounts = await Promise.all([detectIntegrationAlerts(db), detectIntegrationAlerts(db)]);
  assert.equal(scanCounts[0] + scanCounts[1], 2);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, role: 'controller' })).sources, [
    evidenceCounts('NFE_PREVIEW', '1', '1', '0'),
    evidenceCounts('MASTER_IMPORT', '0', '0', '0'),
    evidenceCounts('OPENING_STOCK_RECONCILIATION', '1', '1', '0'),
    evidenceCounts('TAX_CATALOG_PUBLICATION', '0', '0', '0'),
    evidenceCounts('PROJECT_BILLING_FISCAL_REFERENCE', '0', '0', '0'),
    evidenceCounts('TRANSPORT_FISCAL_PREVIEW', '0', '0', '0'),
    evidenceCounts('BANK_BALANCE_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST', '0', '0', '0'),
    evidenceCounts('INVENTORY_POSTING_EVIDENCE', '0', '0', '0'),
    evidenceCounts('MASTER_IMPORT_MANIFEST', '0', '0', '0'),
    evidenceCounts('ROLLOUT_PARALLEL_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_REHEARSAL', '0', '0', '0'),
    evidenceCounts('CROSS_BORDER_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_WINDOW', '0', '0', '0'),
  ]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, companyId: 'external' })).sources, [
    evidenceCounts('NFE_PREVIEW', '0', '0', '0'),
    evidenceCounts('MASTER_IMPORT', '1', '1', '0'),
    evidenceCounts('OPENING_STOCK_RECONCILIATION', '0', '0', '0'),
    evidenceCounts('TAX_CATALOG_PUBLICATION', '0', '0', '0'),
    evidenceCounts('PROJECT_BILLING_FISCAL_REFERENCE', '0', '0', '0'),
    evidenceCounts('TRANSPORT_FISCAL_PREVIEW', '0', '0', '0'),
    evidenceCounts('BANK_BALANCE_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST', '0', '0', '0'),
    evidenceCounts('INVENTORY_POSTING_EVIDENCE', '0', '0', '0'),
    evidenceCounts('MASTER_IMPORT_MANIFEST', '0', '0', '0'),
    evidenceCounts('ROLLOUT_PARALLEL_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_REHEARSAL', '0', '0', '0'),
    evidenceCounts('CROSS_BORDER_EVIDENCE', '0', '0', '0'),
    evidenceCounts('NFE_INTERNAL_TEST_REVIEW', '0', '0', '0'),
    evidenceCounts('ROLLOUT_CUTOVER_WINDOW', '0', '0', '0'),
  ]);
  for (const [companyId, branchId, evidenceReferences] of [
    ['co', 'main', [`NFE-PREVIEW:${preview}`, `OPENING-STOCK-RECONCILIATION:${mismatch}`]],
    ['co', 'other', [`MASTER-IMPORT:${rejected}`]],
    ['external', 'main', [`MASTER-IMPORT:${foreign}`]],
  ]) {
    const { alerts } = await listOperationalAlerts(db, { ...actor, companyId, branchId });
    assert.deepEqual(alerts.map(alert => alert.evidenceReference).sort(), evidenceReferences);
    for (const alert of alerts) {
      assert.equal(alert.category, 'INTEGRATION');
      assert.equal(alert.severity, 'MEDIUM');
      assert.equal(alert.createdBy, 'system:integration-evidence');
    }
    const renderedAlerts = JSON.stringify(alerts);
    for (const privateValue of [accessKey, confidentialReason, 'private-evidence', openingBatch, openingReference, 'SKU-RESERVADO']) {
      assert.ok(!renderedAlerts.includes(privateValue));
    }
  }

  const oldestPending = randomUUID();
  const newestPending = randomUUID();
  await db.query(`WITH batches AS (
    INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    SELECT gen_random_uuid(), 'co', 'other', 1, 0, '[{}]', 'operator' FROM generate_series(1, 249)
    RETURNING id
  ), edge AS (
    INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    VALUES ($1, 'co', 'other', 1, 0, '[{}]', 'operator'), ($2, 'co', 'other', 1, 0, '[{}]', 'operator') RETURNING id
  )
  INSERT INTO erp_master_import_review (batch_id, decision, reason, evidence_reference, reviewed_by, reviewed_at)
  SELECT id, 'reject', 'Confirmação de teste', 'ref', 'reviewer', now() - interval '1 day' FROM batches
  UNION ALL
  SELECT id, 'reject', 'Confirmação de teste', 'ref', 'reviewer',
    now() - CASE WHEN id = $1 THEN interval '6 days' ELSE interval '1 minute' END FROM edge`, [oldestPending, newestPending]);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, { ...actor, branchId: 'other' }), { created: 250, batchLimit: 250 });
  const edgeAlerts = () => db.query(`SELECT evidence_reference AS reference FROM erp_operational_alert
    WHERE company_id = 'co' AND branch_id = 'other' AND evidence_reference = ANY($1)
    ORDER BY reference`, [[oldestPending, newestPending].map(id => `MASTER-IMPORT:${id}`)]);
  assert.deepEqual((await edgeAlerts()).rows, [{ reference: `MASTER-IMPORT:${oldestPending}` }]);
  const remaining = await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' });
  assert.deepEqual(remaining.sources.find(row => row.source === 'MASTER_IMPORT'), evidenceCounts('MASTER_IMPORT', '252', '251', '1'));
  const otherBranch = { ...actor, branchId: 'other' };
  const firstPage = await getIntegrationAlertCoverage(db, otherBranch, { detailSource: 'MASTER_IMPORT' });
  const reference = `MASTER-IMPORT:${oldestPending}`;
  assert.equal(firstPage.detail.truncated, true);
  assert.ok(firstPage.detail.entries.every(entry => entry.evidenceReference !== reference));
  const secondPage = await getIntegrationAlertCoverage(db, otherBranch, {
    detailSource: 'MASTER_IMPORT', detailCursor: firstPage.detail.nextCursor.toLowerCase(),
  });
  const finalPage = await getIntegrationAlertCoverage(db, otherBranch, {
    detailSource: 'MASTER_IMPORT', detailCursor: secondPage.detail.nextCursor,
  });
  const references = [firstPage, secondPage, finalPage].flatMap(page => page.detail.entries.map(entry => entry.evidenceReference));
  assert.equal(references.length, 252);
  assert.equal(new Set(references).size, references.length);
  assert.ok(references.includes(reference));
  assert.equal(secondPage.detail.filters.cursor, firstPage.detail.nextCursor);
  assert.deepEqual(finalPage.sources, firstPage.sources);
  assert.equal(finalPage.detail.truncated, false);
  assert.equal(finalPage.detail.nextCursor, undefined);
  const single = await getIntegrationAlertCoverage(db, otherBranch, { detailSource: 'MASTER_IMPORT', limit: '1' });
  assert.deepEqual(single.detail.entries, firstPage.detail.entries.slice(0, 1));
  assert.equal(single.detail.filters.limit, 1);
  const explicitDefault = await getIntegrationAlertCoverage(db, otherBranch, { limit: '100' });
  assert.equal(explicitDefault.detail.filters.limit, 100);
  assert.ok(explicitDefault.detail.entries.length <= 100);
  await assert.rejects(getIntegrationAlertCoverage(db, actor, { detailCursor: firstPage.detail.nextCursor }), {
    code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR',
  });
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { limit: '101' }), {
    code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_LIMIT',
  });
  const exact = await getIntegrationAlertCoverage(db, otherBranch, { detailReference: reference.toLowerCase() });
  assert.deepEqual(exact.sources, remaining.sources);
  assert.equal(exact.detail.filters.reference, reference);
  assert.deepEqual(exact.detail.entries.map(entry => [entry.evidenceReference, entry.status]), [[reference, 'MATERIALIZED']]);
  assert.equal(exact.detail.truncated, false);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, { detailReference: reference, detailStatus: 'PENDING' })).detail.entries, []);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, { detailReference: reference })).detail.entries, []);
  await assert.rejects(getIntegrationAlertCoverage(null, actor, { detailReference: 'MASTER-IMPORT:' }), {
    code: 'INVALID_INTEGRATION_COVERAGE_DETAIL_REFERENCE',
  });
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal((await edgeAlerts()).rowCount, 2);
  assert.equal(await detectIntegrationAlerts(db), 0);

  const taxPublication = randomUUID();
  const taxReference = `TAX-CATALOG-PUBLICATION:${taxPublication}`;
  const taxRuleVersion = randomUUID();
  await db.query("INSERT INTO erp_tax_rule VALUES ('co','test','BR','BR','taxDetermination','sale','test')");
  await db.query(`INSERT INTO erp_tax_rule_version
      (id, company_id, rule_key, version, effective_from, source_reference, rate_basis_points, status, created_by,
       reviewed_by, reviewed_at, review_reason)
    VALUES ($1, 'co', 'test', 1, current_date, 'REGRA-RESERVADA', 100, 'APPROVED', 'analyst', 'reviewer', now(), 'Teste');`,
  [taxRuleVersion]);
  await db.query(`INSERT INTO erp_tax_catalog_publication
      (id, company_id, branch_id, rule_version_id, reference, evidence_reference, reason, status, created_by,
       created_at, reviewed_by, reviewed_at, review_reason)
    VALUES ($1, 'co', 'main', $2, 'PUB-RESERVADA', 'EVIDÊNCIA-RESERVADA', 'Teste', 'REJECTED', 'analyst',
      now() - interval '9 days', 'reviewer', now() - interval '1 minute', 'PARECER-RESERVADO'),
      (gen_random_uuid(), 'co', 'main', $2, 'PUB-2', 'EVIDÊNCIA-2', 'Teste', 'CONFIRMED', 'analyst',
      now() - interval '1 day', 'reviewer', now() - interval '1 minute', 'Teste');`, [taxPublication, taxRuleVersion]);
  const taxSelection = { detailSource: 'TAX_CATALOG_PUBLICATION', detailReference: taxReference.toLowerCase() };
  const taxCoverage = await getIntegrationAlertCoverage(db, actor, taxSelection);
  assert.deepEqual(taxCoverage.sources.find(row => row.source === 'TAX_CATALOG_PUBLICATION'),
    evidenceCounts('TAX_CATALOG_PUBLICATION', '1', '0', '1'));
  assert.deepEqual(taxCoverage.detail.entries.map(row => row.evidenceReference), [taxReference]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, taxSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredTax = await getIntegrationAlertCoverage(db, actor, taxSelection);
  assert.deepEqual(coveredTax.sources.find(row => row.source === 'TAX_CATALOG_PUBLICATION'),
    evidenceCounts('TAX_CATALOG_PUBLICATION', '1', '1', '0'));
  const taxAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === taxReference);
  assert.equal(coveredTax.detail.entries[0].alertId, taxAlert.id);
  assert.ok(!JSON.stringify({ coveredTax, taxAlert }).includes('RESERVAD'));

  const returnedPreview = randomUUID();
  const historicalPreview = randomUUID();
  await db.query(`WITH sale AS (
      INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot)
      VALUES (gen_random_uuid(), 'co', 'main', '{}') RETURNING id
    ), partner AS (
      INSERT INTO erp_partner (id, company_id, name, tax_id, kind)
      VALUES (gen_random_uuid(), 'co', 'Transportadora reservada', '12345678901234', 'supplier') RETURNING id, name
    ), transport AS (
      INSERT INTO erp_transport_record (id, company_id, branch_id, sale_id, shipment_id, shipped_at,
        carrier_id, carrier_name, carrier_version, status, created_by)
      SELECT gen_random_uuid(), 'co', 'main', sale.id, 'EXP-RESERVADA', now(), partner.id, partner.name, 1, 'READY', 'operator'
      FROM sale CROSS JOIN partner RETURNING id
    )
    INSERT INTO erp_transport_fiscal_preview (id, company_id, branch_id, transport_id, model, version, status,
      origin_jurisdiction, snapshot, created_by, created_at, reviewed_by, reviewed_at, review_reason)
    SELECT preview.id, 'co', 'main', transport.id, preview.model, preview.version, preview.status,
      'BR-SP', '{"shipmentId":"EXP-RESERVADA"}', 'operator', preview.reviewed_at - interval '9 days', 'reviewer',
      preview.reviewed_at, 'PARECER-RESERVADO'
    FROM transport CROSS JOIN (VALUES
      ($1::uuid, 'CTE', 1, 'RETURNED', now() - interval '1 minute'),
      (gen_random_uuid(), 'CTE', 2, 'APPROVED', now() - interval '1 minute'),
      ($2::uuid, 'MDFE', 1, 'RETURNED', '2020-03-29T03:00:00Z'::timestamptz)
    ) preview(id, model, version, status, reviewed_at)`, [returnedPreview, historicalPreview]);
  const transportSource = 'TRANSPORT_FISCAL_PREVIEW';
  const transportReference = `TRANSPORT-FISCAL-PREVIEW:${returnedPreview}`;
  const transportHistory = await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: transportSource });
  assert.deepEqual(transportHistory.detail.entries.map(row => row.evidenceReference),
    [`TRANSPORT-FISCAL-PREVIEW:${historicalPreview}`]);
  const transportSelection = { detailSource: transportSource, detailReference: transportReference.toLowerCase() };
  const pendingTransport = await getIntegrationAlertCoverage(db, actor, transportSelection);
  assert.deepEqual(pendingTransport.sources.find(row => row.source === transportSource), evidenceCounts(transportSource, '1', '0', '1'));
  assert.deepEqual(pendingTransport.detail.entries.map(row => row.evidenceReference), [transportReference]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, transportSelection)).detail.entries, []);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  const coveredTransport = await getIntegrationAlertCoverage(db, actor, transportSelection);
  assert.deepEqual(coveredTransport.sources.find(row => row.source === transportSource), evidenceCounts(transportSource, '1', '1', '0'));
  const transportAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === transportReference);
  assert.equal(coveredTransport.detail.entries[0].alertId, transportAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredTransport, transportAlert }), /EXP-RESERVADA|PARECER-RESERVADO/);

  const rejectedBank = randomUUID();
  const approvedBank = randomUUID();
  const historicalBank = randomUUID();
  await db.query(`INSERT INTO erp_bank_balance_evidence
      (id, company_id, branch_id, source_reference, report, created_by, created_at)
    SELECT id, 'co', 'main', 'EXTRATO-RESERVADO', '{"openingMinor":"983279"}', 'treasury', '2020-01-01'
    FROM unnest($1::uuid[]) AS entry(id)`, [[rejectedBank, approvedBank, historicalBank]]);
  await db.query(`INSERT INTO erp_bank_balance_evidence_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
    VALUES ($1, 'reject', 'PARECER-BANCARIO-RESERVADO', 'controller', now() - interval '1 minute'),
      ($2, 'approve', 'Aprovação', 'controller', now() - interval '1 minute'),
      ($3, 'reject', 'Histórico', 'controller', '2020-03-29T03:00:00Z')`, [rejectedBank, approvedBank, historicalBank]);
  const bankSource = 'BANK_BALANCE_EVIDENCE';
  const bankReference = `BANK-BALANCE-EVIDENCE:${rejectedBank}`;
  const bankSelection = { detailSource: bankSource, detailReference: bankReference.toLowerCase() };
  const bankHistory = await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: bankSource });
  assert.deepEqual(bankHistory.detail.entries.map(row => row.evidenceReference), [`BANK-BALANCE-EVIDENCE:${historicalBank}`]);
  const pendingBank = await getIntegrationAlertCoverage(db, actor, bankSelection);
  assert.deepEqual(pendingBank.sources.find(row => row.source === bankSource), evidenceCounts(bankSource, '1', '0', '1'));
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, bankSelection)).detail.entries, []);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  const coveredBank = await getIntegrationAlertCoverage(db, actor, bankSelection);
  const bankAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === bankReference);
  assert.equal(coveredBank.detail.entries[0].alertId, bankAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredBank, bankAlert }), /EXTRATO-RESERVADO|PARECER-BANCARIO-RESERVADO|983279/);

  const { rows: [{ recent }] } = await db.query("SELECT clock_timestamp() - interval '1 minute' AS recent");
  const addTest = async (documentId, reference, outcome, recordedAt = null) => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_incoming_nfe_internal_test
      (id, document_id, reference, outcome, readiness, recorded_by, recorded_at)
      VALUES ($1, $2, $3, $4, jsonb_build_object('documentId', $2::uuid, 'verification', 'unverified',
        'status', 'READY_FOR_INTERNAL_TEST'), 'operator', coalesce($5::timestamptz, clock_timestamp()))`,
    [id, documentId, reference, outcome, recordedAt]);
    return id;
  };
  const otherDocument = await addPreview({ status: 'MATCHES_ORDER_FIELDS', age: 1, accessKey: '6'.repeat(44), branchId: 'other' });
  const failedTest = await addTest(preview, 'ENSAIO-RESERVADO', 'FAILED', recent);
  const passedTest = await addTest(preview, 'RETESTE-RESERVADO', 'PASSED', recent);
  const historicalTest = await addTest(preview, 'ENSAIO-HISTORICO', 'FAILED', '2020-03-29T03:00:00Z');
  const otherTest = await addTest(otherDocument, 'ENSAIO-FILIAL', 'FAILED');
  const testSource = 'NFE_INTERNAL_TEST';
  const testReference = `NFE-INTERNAL-TEST:${failedTest}`;
  const testSelection = { detailSource: testSource, detailReference: testReference.toLowerCase() };
  const testHistory = await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: testSource });
  assert.deepEqual(testHistory.detail.entries.map(row => row.evidenceReference), [`NFE-INTERNAL-TEST:${historicalTest}`]);
  const pendingTest = await getIntegrationAlertCoverage(db, actor, testSelection);
  assert.deepEqual(pendingTest.sources.find(row => row.source === testSource), evidenceCounts(testSource, '1', '0', '1'));
  assert.deepEqual(pendingTest.detail.entries.map(row => row.evidenceReference), [testReference]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, testSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredTest = await getIntegrationAlertCoverage(db, actor, testSelection);
  const testAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === testReference);
  assert.equal(coveredTest.detail.entries[0].alertId, testAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredTest, testAlert }), /ENSAIO-RESERVADO|RETESTE-RESERVADO|7777777|READY_FOR_INTERNAL_TEST/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === `NFE-INTERNAL-TEST:${otherTest}`));

  const confirmedTest = await addTest(preview, 'ENSAIO-CONFIRMADO', 'PASSED', recent);
  const otherPassedTest = await addTest(otherDocument, 'RETESTE-FILIAL', 'PASSED', recent);
  const historicalPassedTest = await addTest(preview, 'RETESTE-HISTORICO', 'PASSED', '2020-03-28T18:00:00Z');
  const { rows: [{ reviewedAt }] } = await db.query(`SELECT clock_timestamp() AS "reviewedAt"`);
  await db.query(`INSERT INTO erp_incoming_nfe_internal_test_review (test_id, decision, reason, reviewed_by, reviewed_at)
    VALUES ($1, 'reject', 'PARECER-FISCAL-RESERVADO', 'reviewer', $6),
      ($2, 'reject', 'Reprovação técnica já coberta', 'reviewer', $6),
      ($3, 'confirm', 'Evidência confirmada', 'reviewer', $6),
      ($4, 'reject', 'Evidência de outra filial', 'reviewer', $6),
      ($5, 'reject', 'Parecer na abertura da janela histórica', 'reviewer', '2020-03-29T03:00:00Z')`,
  [passedTest, failedTest, confirmedTest, otherPassedTest, historicalPassedTest, reviewedAt]);
  const reviewSource = 'NFE_INTERNAL_TEST_REVIEW';
  const reviewReference = `NFE-INTERNAL-TEST-REVIEW:${passedTest}`;
  const reviewSelection = { detailSource: reviewSource, detailReference: reviewReference.toLowerCase() };
  const historicalReview = await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: reviewSource });
  assert.deepEqual(historicalReview.detail.entries.map(row => row.evidenceReference), [`NFE-INTERNAL-TEST-REVIEW:${historicalPassedTest}`]);
  const pendingReview = await getIntegrationAlertCoverage(db, actor, reviewSelection);
  assert.deepEqual(pendingReview.sources.find(row => row.source === reviewSource), evidenceCounts(reviewSource, '1', '0', '1'));
  assert.deepEqual(pendingReview.detail.entries.map(row => [row.evidenceReference, row.observedAt]), [[reviewReference, reviewedAt.toISOString()]]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, reviewSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredReview = await getIntegrationAlertCoverage(db, actor, reviewSelection);
  const reviewAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === reviewReference);
  assert.equal(coveredReview.detail.entries[0].alertId, reviewAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredReview, reviewAlert }), /RETESTE-RESERVADO|PARECER-FISCAL-RESERVADO|7777777/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === `NFE-INTERNAL-TEST-REVIEW:${otherPassedTest}`));

  const mainCount = randomUUID();
  const otherCount = randomUUID();
  await db.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES
    ('co', 'main', 'SKU-RESERVADO'), ('co', 'other', 'SKU-RESERVADO')`);
  await db.query(`INSERT INTO erp_inventory_count
      (id, company_id, branch_id, sku, expected_on_hand, expected_reserved, status, opened_by,
        counted_quantity, counted_by, counted_at, decided_by, decided_at, reason)
      VALUES ($1, 'co', 'main', 'SKU-RESERVADO', 3, 0, 'APPROVED', 'operator', 2, 'counter', now(), 'controller', now(), 'OK'),
        ($2, 'co', 'other', 'SKU-RESERVADO', 3, 0, 'APPROVED', 'operator', 2, 'counter', now(), 'controller', now(), 'OK')`,
  [mainCount, otherCount]);
  const addStockReview = async (countId, decision, reviewedAt) => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by, recorded_at)
      VALUES ($1, $2, jsonb_build_object('countId', $2::uuid, 'status', 'DOCUMENTARY_READY', 'officialValuation', 'PENDING',
        'postingDraft', jsonb_build_object('amountMinor', '910055')), 'MINUTA-RESERVADA', 'controller', $3::timestamptz - interval '1 minute')`,
    [id, countId, reviewedAt]);
    await db.query(`INSERT INTO erp_inventory_posting_evidence_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
      VALUES ($1, $2, 'PARECER-ESTOQUE-RESERVADO', 'accounting_manager', $3)`, [id, decision, reviewedAt]);
    return id;
  };
  const stockSource = 'INVENTORY_POSTING_EVIDENCE';
  const rejectedStock = await addStockReview(mainCount, 'REJECTED', recent);
  const acceptedStock = await addStockReview(mainCount, 'APPROVED', recent);
  const historicalStock = await addStockReview(mainCount, 'REJECTED', '2020-03-29T03:00:00Z');
  const otherStock = await addStockReview(otherCount, 'REJECTED', recent);
  const stockReference = `INVENTORY-POSTING-EVIDENCE:${rejectedStock}`;
  const stockSelection = { detailSource: stockSource, detailReference: stockReference.toLowerCase() };
  const stockHistory = await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: stockSource });
  assert.deepEqual(stockHistory.detail.entries.map(row => row.evidenceReference), [`INVENTORY-POSTING-EVIDENCE:${historicalStock}`]);
  const pendingStock = await getIntegrationAlertCoverage(db, actor, stockSelection);
  assert.deepEqual(pendingStock.sources.find(row => row.source === stockSource), evidenceCounts(stockSource, '1', '0', '1'));
  assert.deepEqual(pendingStock.detail.entries.map(row => row.evidenceReference), [stockReference]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, {
    detailSource: stockSource, detailReference: `INVENTORY-POSTING-EVIDENCE:${acceptedStock}`,
  })).detail.entries, []);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, stockSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredStock = await getIntegrationAlertCoverage(db, actor, stockSelection);
  const stockAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === stockReference);
  assert.equal(coveredStock.detail.entries[0].alertId, stockAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredStock, stockAlert }), /SKU-RESERVADO|MINUTA-RESERVADA|PARECER-ESTOQUE-RESERVADO|910055/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts
    .some(row => row.evidenceReference === `INVENTORY-POSTING-EVIDENCE:${otherStock}`));

  const [rejectedManifest, approvedManifest, foreignManifest, historicalManifest] = Array.from({ length: 4 }, () => randomUUID());
  await db.query(`INSERT INTO erp_master_import_manifest_evidence
      (id, company_id, branch_id, source_reference, report, created_by, created_at)
    VALUES ($1,'co','main','EXTRACAO-RESERVADA','{"dados":"RELATORIO-RESERVADO"}','operator',now() - interval '2 minutes'),
      ($2,'co','main','Publicação conferida','{}','operator',now() - interval '2 minutes'),
      ($3,'external','main','Outra empresa','{}','operator',now() - interval '2 minutes'),
      ($4,'co','main','Manifesto histórico','{}','operator','2020-03-28T03:00:00Z')`, [rejectedManifest, approvedManifest, foreignManifest, historicalManifest]);
  await db.query(`INSERT INTO erp_master_import_manifest_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
    VALUES ($1,'reject','MOTIVO-MANIFESTO-RESERVADO','reviewer',now() - interval '1 minute'),
      ($2,'approve','Conferido','reviewer',now() - interval '1 minute'),
      ($3,'reject','Conferência divergente','reviewer',now() - interval '1 minute'),
      ($4,'reject','Conferência histórica','reviewer','2020-03-29T03:00:00Z')`,
  [rejectedManifest, approvedManifest, foreignManifest, historicalManifest]);
  const manifestSource = 'MASTER_IMPORT_MANIFEST';
  const manifestReference = `MASTER-IMPORT-MANIFEST:${rejectedManifest}`;
  const manifestSelection = { detailSource: manifestSource, detailReference: manifestReference.toLowerCase() };
  const pendingManifest = await getIntegrationAlertCoverage(db, actor, manifestSelection);
  assert.deepEqual(pendingManifest.sources.find(row => row.source === manifestSource), evidenceCounts(manifestSource, '1', '0', '1'));
  assert.deepEqual(pendingManifest.detail.entries.map(row => row.evidenceReference), [manifestReference]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: manifestSource })).detail.entries
    .map(row => row.evidenceReference), [`MASTER-IMPORT-MANIFEST:${historicalManifest}`]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, companyId: 'external' }, manifestSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredManifest = await getIntegrationAlertCoverage(db, actor, manifestSelection);
  const manifestAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === manifestReference);
  assert.equal(coveredManifest.detail.entries[0].alertId, manifestAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredManifest, manifestAlert }), /EXTRACAO-RESERVADA|RELATORIO-RESERVADO|MOTIVO-MANIFESTO-RESERVADO/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);

  const [mainWave, otherWave] = [randomUUID(), randomUUID()];
  await db.query(`INSERT INTO erp_rollout_wave (id, company_id, branch_id, name, status, created_by)
    VALUES ($1,'co','main','Onda reservada','IN_PROGRESS','planner'),
      ($2,'co','other','Outra onda','IN_PROGRESS','planner')`, [mainWave, otherWave]);
  const addParallelReview = async (waveId, revision, status, reviewedAt) => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_rollout_parallel_observation
      (id, wave_id, business_date, revision, legacy_reference, erp_reference, checks, has_difference, reason, created_by)
      VALUES ($1,$2,'2020-03-28',$3,'LEGADO-RESERVADO','ERP-RESERVADO','[{"metric":"MÉTRICA-RESERVADA"}]',true,
        'REGISTRO-PARALELO-RESERVADO','planner')`, [id, waveId, revision]);
    await db.query(`INSERT INTO erp_rollout_parallel_review (observation_id, status, reason, reviewed_by, reviewed_at)
      VALUES ($1,$2,'PARECER-PARALELO-RESERVADO','approver',$3)`, [id, status, reviewedAt]);
    return `ROLLOUT-PARALLEL-REVIEW:${id}`;
  };
  const rejectedParallel = await addParallelReview(mainWave, 1, 'REJECTED', recent);
  await addParallelReview(mainWave, 2, 'APPROVED', recent);
  const oldParallel = await addParallelReview(mainWave, 3, 'REJECTED', '2020-03-29T03:00:00Z');
  const otherParallel = await addParallelReview(otherWave, 1, 'REJECTED', recent);
  const parallelSource = 'ROLLOUT_PARALLEL_REVIEW';
  const parallelSelection = { detailSource: parallelSource, detailReference: rejectedParallel.toLowerCase() };
  const pendingParallel = await getIntegrationAlertCoverage(db, actor, parallelSelection);
  assert.deepEqual(pendingParallel.sources.find(row => row.source === parallelSource), evidenceCounts(parallelSource, '1', '0', '1'));
  assert.deepEqual(pendingParallel.detail.entries.map(row => row.evidenceReference), [rejectedParallel]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: parallelSource })).detail.entries
    .map(row => row.evidenceReference), [oldParallel]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, parallelSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredParallel = await getIntegrationAlertCoverage(db, actor, parallelSelection);
  const parallelAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === rejectedParallel);
  assert.equal(coveredParallel.detail.entries[0].alertId, parallelAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredParallel, parallelAlert }), /LEGADO-RESERVADO|ERP-RESERVADO|MÉTRICA-RESERVADA|PARECER-PARALELO-RESERVADO/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === otherParallel));

  const cutovers = new Map([[mainWave, randomUUID()], [otherWave, randomUUID()]]);
  for (const [waveId, cutoverId] of cutovers) {
    await db.query(`INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by)
      VALUES ($1,$2,$3,'Corte autorizado','approver')`, [cutoverId, waveId, [randomUUID(), randomUUID()]]);
  }
  const addRehearsalReview = async (waveId, status, reviewedAt) => {
    const rehearsalId = randomUUID();
    await db.query(`INSERT INTO erp_rollout_cutover_rehearsal
      (id, cutover_id, reference, backup_reference, restoration_reference, baseline_count, restored_count,
        target_minutes, elapsed_minutes, reason, created_by)
      VALUES ($1,$2,$3,'BACKUP-RESERVADO','RESTAURO-RESERVADO',10,10,15,10,'ENSAIO-RESERVADO','planner')`,
    [rehearsalId, cutovers.get(waveId), rehearsalId]);
    await db.query(`INSERT INTO erp_rollout_cutover_rehearsal_review (rehearsal_id, status, reason, reviewed_by, reviewed_at)
      VALUES ($1,$2,'PARECER-ENSAIO-RESERVADO','approver',$3)`, [rehearsalId, status, reviewedAt]);
    return `ROLLOUT-CUTOVER-REHEARSAL:${rehearsalId}`;
  };
  const returnedRehearsal = await addRehearsalReview(mainWave, 'RETURNED', recent);
  await addRehearsalReview(mainWave, 'CONFIRMED', recent);
  const oldRehearsal = await addRehearsalReview(mainWave, 'RETURNED', '2020-03-29T03:00:00Z');
  const otherRehearsal = await addRehearsalReview(otherWave, 'RETURNED', recent);
  const rehearsalSource = 'ROLLOUT_CUTOVER_REHEARSAL';
  const rehearsalSelection = { detailSource: rehearsalSource, detailReference: returnedRehearsal.toLowerCase() };
  const pendingRehearsal = await getIntegrationAlertCoverage(db, actor, rehearsalSelection);
  assert.deepEqual(pendingRehearsal.sources.find(row => row.source === rehearsalSource), evidenceCounts(rehearsalSource, '1', '0', '1'));
  assert.deepEqual(pendingRehearsal.detail.entries.map(row => row.evidenceReference), [returnedRehearsal]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: rehearsalSource })).detail.entries
    .map(row => row.evidenceReference), [oldRehearsal]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, rehearsalSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredRehearsal = await getIntegrationAlertCoverage(db, actor, rehearsalSelection);
  const rehearsalAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === returnedRehearsal);
  assert.equal(coveredRehearsal.detail.entries[0].alertId, rehearsalAlert.id);
  assert.doesNotMatch(JSON.stringify({ coveredRehearsal, rehearsalAlert }), /BACKUP-RESERVADO|RESTAURO-RESERVADO|ENSAIO-RESERVADO/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === otherRehearsal));

  const returnEvidence = async (branch, status, reviewedAt) => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_cross_border_evidence (id, company_id, branch_id, snapshot, created_by, reason, created_at)
      VALUES ($1, 'co', $2, '{"diagnostic":"CAPTURA-RESERVADA"}', 'operator', 'CAPTURA-MOTIVO-RESERVADO', $3::timestamptz - interval '1 minute')`,
    [id, branch, reviewedAt]);
    if (status) await db.query(`INSERT INTO erp_cross_border_evidence_review (evidence_id, status, reviewed_by, reviewed_at, reason)
      VALUES ($1, $2, 'reviewer', $3, 'PARECER-CAMBIO-RESERVADO')`, [id, status, reviewedAt]);
    return `CROSS-BORDER-EVIDENCE:${id}`;
  };
  const returnedEvidence = await returnEvidence('main', 'RETURNED', recent);
  const otherReturned = await returnEvidence('other', 'RETURNED', recent);
  const historicalReturn = await returnEvidence('main', 'RETURNED', '2020-03-29T03:00:00Z');
  await returnEvidence('main', 'APPROVED', recent);
  await returnEvidence('main', null, recent);
  const crossBorderSource = 'CROSS_BORDER_EVIDENCE';
  const evidenceSelection = { detailSource: crossBorderSource, detailReference: returnedEvidence.toLowerCase() };
  const pendingCrossBorder = await getIntegrationAlertCoverage(db, actor, evidenceSelection);
  assert.deepEqual(pendingCrossBorder.sources.find(row => row.source === crossBorderSource), evidenceCounts(crossBorderSource, '1', '0', '1'));
  assert.deepEqual(pendingCrossBorder.detail.entries.map(row => row.evidenceReference), [returnedEvidence]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, actor, { ...dates, detailSource: crossBorderSource })).detail.entries
    .map(row => row.evidenceReference), [historicalReturn]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, otherBranch, evidenceSelection)).detail.entries, []);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 1, batchLimit: 250 });
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
  const coveredCrossBorder = await getIntegrationAlertCoverage(db, actor, evidenceSelection);
  const crossBorderAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === returnedEvidence);
  assert.equal(coveredCrossBorder.detail.entries[0].alertId, crossBorderAlert.id);
  assert.equal(crossBorderAlert.severity, 'MEDIUM');
  assert.doesNotMatch(JSON.stringify({ coveredCrossBorder, crossBorderAlert }), /CAPTURA-RESERVADA|CAPTURA-MOTIVO-RESERVADO|PARECER-CAMBIO-RESERVADO/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === otherReturned));

  const addCutoverWindow = async (waveId, revision, status, reviewedAt) => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_rollout_cutover_window
      (id, cutover_id, revision, communicated_at, starts_at, ends_at, audience, communication_reference, reason, created_by, created_at)
      VALUES ($1, $2, $3, $4::timestamptz - interval '3 hours', $4::timestamptz - interval '2 hours',
        $4::timestamptz + interval '1 hour', 'PUBLICO-CORTE-RESERVADO', 'COMUNICADO-CORTE-RESERVADO',
        'JANELA-CORTE-RESERVADA', 'planner', $4::timestamptz - interval '3 hours')`,
    [id, cutovers.get(waveId), revision, reviewedAt]);
    if (status) {
      await db.query(`INSERT INTO erp_rollout_cutover_window_review (window_id, status, reason, reviewed_by, reviewed_at)
        VALUES ($1, $2, 'PARECER-CORTE-RESERVADO', 'reviewer', $3)`, [id, status, reviewedAt]);
    }
    return `ROLLOUT-CUTOVER-WINDOW:${id}`;
  };
  const source = 'ROLLOUT_CUTOVER_WINDOW';
  const returnedWindow = await addCutoverWindow(mainWave, 1, 'RETURNED', recent);
  await addCutoverWindow(mainWave, 2, 'CONFIRMED', recent);
  await addCutoverWindow(mainWave, 3, null, recent);
  const historicWindow = await addCutoverWindow(mainWave, 4, 'RETURNED', '2020-03-29T03:00:00Z');
  const otherWindow = await addCutoverWindow(otherWave, 1, 'RETURNED', recent);
  const returnedWindows = { detailSource: source };
  const pendingWindows = await getIntegrationAlertCoverage(db, actor, returnedWindows);
  assert.deepEqual(pendingWindows.sources.find(row => row.source === source), evidenceCounts(source, '1', '0', '1'));
  assert.deepEqual(pendingWindows.detail.entries.map(row => row.evidenceReference), [returnedWindow]);
  const historicalWindows = await getIntegrationAlertCoverage(db, actor, { ...dates, ...returnedWindows });
  assert.deepEqual(historicalWindows.detail.entries.map(row => row.evidenceReference), [historicWindow]);
  const otherWindows = await getIntegrationAlertCoverage(db, otherBranch, returnedWindows);
  assert.deepEqual(otherWindows.detail.entries.map(row => row.evidenceReference), [otherWindow]);
  const scans = await Promise.all([scanBranchIntegrationAlerts(db, actor), scanBranchIntegrationAlerts(db, actor)]);
  assert.deepEqual(scans.map(row => row.created).sort(), [0, 1]);
  const materializedWindows = await getIntegrationAlertCoverage(db, actor, { ...returnedWindows, detailReference: returnedWindow.toLowerCase() });
  assert.deepEqual(materializedWindows.sources.find(row => row.source === source), evidenceCounts(source, '1', '1', '0'));
  const cutoverAlert = (await listOperationalAlerts(db, actor)).alerts.find(row => row.evidenceReference === returnedWindow);
  assert.equal(materializedWindows.detail.entries[0].alertId, cutoverAlert.id);
  assert.equal(cutoverAlert.severity, 'MEDIUM');
  assert.doesNotMatch(JSON.stringify({ materializedWindows, cutoverAlert }), /CORTE-RESERVAD/);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal(await detectIntegrationAlerts(db), 0);
  assert.ok((await listOperationalAlerts(db, otherBranch)).alerts.some(row => row.evidenceReference === otherWindow));
});
