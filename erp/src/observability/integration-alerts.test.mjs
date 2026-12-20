import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createOperationalAlert, listOperationalAlerts } from './alerts.mjs';
import { detectIntegrationAlerts } from './integration-alerts.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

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
    '../fiscal/006-incoming-nfe.sql', './099-operational-alerts.sql', '../migration/100-master-import-reconciliation.sql']) {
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

  await assert.rejects(createOperationalAlert(db, actor, { reference: `auto-integration:nfe-preview:${preview}`, category: 'INTEGRATION',
    severity: 'MEDIUM', summary: 'Manual', evidenceReference: 'REF' }), { code: 'OPERATIONAL_ALERT_AUTOMATIC_REFERENCE' });
  const scanCounts = await Promise.all([detectIntegrationAlerts(db), detectIntegrationAlerts(db)]);
  assert.equal(scanCounts[0] + scanCounts[1], 3);
  assert.equal(await detectIntegrationAlerts(db), 0);
  for (const [companyId, branchId, evidenceReference] of [
    ['co', 'main', `NFE-PREVIEW:${preview}`], ['co', 'other', `MASTER-IMPORT:${rejected}`],
    ['external', 'main', `MASTER-IMPORT:${foreign}`],
  ]) {
    const { alerts } = await listOperationalAlerts(db, { ...actor, companyId, branchId });
    assert.equal(alerts.length, 1);
    const [alert] = alerts;
    assert.equal(alert.evidenceReference, evidenceReference);
    assert.equal(alert.category, 'INTEGRATION');
    assert.equal(alert.severity, 'MEDIUM');
    assert.equal(alert.createdBy, 'system:integration-evidence');
    const renderedAlert = JSON.stringify(alert);
    assert.ok(!renderedAlert.includes(accessKey));
    assert.ok(!renderedAlert.includes(confidentialReason));
    assert.ok(!renderedAlert.includes('private-evidence'));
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
  assert.equal(await detectIntegrationAlerts(db), 250);
  const edgeAlerts = () => db.query(`SELECT evidence_reference AS reference FROM erp_operational_alert
    WHERE company_id = 'co' AND branch_id = 'other' AND evidence_reference = ANY($1)
    ORDER BY reference`, [[oldestPending, newestPending].map(id => `MASTER-IMPORT:${id}`)]);
  assert.deepEqual((await edgeAlerts()).rows, [{ reference: `MASTER-IMPORT:${oldestPending}` }]);
  assert.equal(await detectIntegrationAlerts(db), 1);
  assert.equal((await edgeAlerts()).rowCount, 2);
  assert.equal(await detectIntegrationAlerts(db), 0);
});
