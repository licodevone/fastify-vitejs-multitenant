import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createOperationalAlert, listOperationalAlerts } from './alerts.mjs';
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
    './099-operational-alerts.sql',
    '../migration/100-master-import-reconciliation.sql', '../opening-stock/103-opening-stock-reconciliation.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const actor = { id: 'ops', role: 'operations', companyId: 'co', branchId: 'main' };
  const addPreview = async ({ status, age, accessKey }) => {
    const id = randomUUID();
    const purchaseId = randomUUID();
    await db.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, 'co', 'main', '{}')", [purchaseId]);
    await db.query(`INSERT INTO erp_incoming_nfe
      (id, company_id, branch_id, purchase_id, access_key, preview, comparison, xml_bytes, source, imported_by, imported_at)
      VALUES ($1, 'co', 'main', $2, $3, '{"verification":"unverified"}', jsonb_build_object('status', $4::text),
        100, 'manual-homologation-upload', 'operator', now() - ($5::integer * interval '1 day'))`,
    [id, purchaseId, accessKey, status, age]);
    return id;
  };
  const accessKey = '7'.repeat(44);
  const preview = await addPreview({ status: 'REVIEW_REQUIRED', age: 6, accessKey });
  await addPreview({ status: 'REVIEW_REQUIRED', age: 8, accessKey: '9'.repeat(44) });
  await addPreview({ status: 'PARTIAL_ORDER_QUANTITY', age: 1, accessKey: '1'.repeat(44) });
  await addPreview({ status: 'MATCHES_ORDER_FIELDS', age: 1, accessKey: '2'.repeat(44) });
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
  ]);
  const manualScans = await Promise.all([scanBranchIntegrationAlerts(db, actor), scanBranchIntegrationAlerts(db, actor)]);
  assert.deepEqual(manualScans.sort((left, right) => left.created - right.created),
    [{ created: 0, batchLimit: 250 }, { created: 2, batchLimit: 250 }]);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, actor), { created: 0, batchLimit: 250 });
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
  ]);
  assert.deepEqual((await getIntegrationAlertCoverage(db, { ...actor, companyId: 'external' })).sources, [
    evidenceCounts('NFE_PREVIEW', '0', '0', '0'),
    evidenceCounts('MASTER_IMPORT', '1', '1', '0'),
    evidenceCounts('OPENING_STOCK_RECONCILIATION', '0', '0', '0'),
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
    CASE WHEN id = $1 THEN now() - interval '6 days' ELSE now() END FROM edge`, [oldestPending, newestPending]);
  assert.deepEqual(await scanBranchIntegrationAlerts(db, { ...actor, branchId: 'other' }), { created: 250, batchLimit: 250 });
  const edgeAlerts = () => db.query(`SELECT evidence_reference AS reference FROM erp_operational_alert
    WHERE company_id = 'co' AND branch_id = 'other' AND evidence_reference = ANY($1)
    ORDER BY reference`, [[oldestPending, newestPending].map(id => `MASTER-IMPORT:${id}`)]);
  assert.deepEqual((await edgeAlerts()).rows, [{ reference: `MASTER-IMPORT:${oldestPending}` }]);
  const remaining = await getIntegrationAlertCoverage(db, { ...actor, branchId: 'other' });
  assert.deepEqual(remaining.sources.find(row => row.source === 'MASTER_IMPORT'), evidenceCounts('MASTER_IMPORT', '252', '251', '1'));
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal((await edgeAlerts()).rowCount, 2);
  assert.equal(await detectIntegrationAlerts(db), 0);
});
