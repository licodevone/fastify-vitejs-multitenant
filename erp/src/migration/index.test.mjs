import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createProduct, reviseProduct } from '../master-data/index.mjs';
import { applyMasterImport, previewMasterImport } from './index.mjs';
import { compareMasterImportBatch, compareMasterImportCutovers, compareMasterImportQuality, createMasterImportManifestEvidence,
  exportMasterImportBatch, exportMasterImportRegistry, getMasterImportBatch, getMasterImportManifestEvidence, listMasterImportBatches,
  listMasterImportManifestEvidence, readMasterImportCutover, readMasterImportGroupSourceCount, readMasterImportSourceCount,
  readMasterImportSourceManifest, reviewMasterImportBatch, reviewMasterImportManifestEvidence } from './reconciliation.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'analyst-1', role: 'master_data', companyId: 'a', branchId: 'sp' };
const supplier = { name: 'Fornecedor de teste', taxId: '04.252.011/0001-10', kind: 'supplier' };
const product = (sku) => ({ sku, name: 'Produto de teste', unit: 'UN' });

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function fixtures(t) {
  const schema = `master_migration_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const path of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', '../master-data/008-partner-tax-country.sql',
    './100-master-import-reconciliation.sql', './215-master-import-manifest-evidence.sql']) {
    await pool.query(await readFile(new URL(path, import.meta.url), 'utf8'));
  }
  await pool.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
  await pool.query("INSERT INTO erp_branch VALUES ('a', 'sp', 'São Paulo', 'BR-SP'), ('a', 'mg', 'Minas Gerais', 'BR-MG'), ('b', 'sp', 'São Paulo', 'BR-SP')");
  return pool;
}

test('confronta chaves do manifesto sem expor valores e detecta substituições com a mesma contagem', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const portuguese = { taxCountry: 'PT', taxId: '500000050' };
  const first = await withTransaction(db, client => applyMasterImport(client, actor, {
    partners: [supplier], products: [product('PRIMEIRO-SKU')],
  }));
  const second = await withTransaction(db, client => applyMasterImport(client, actor, {
    partners: [{ ...supplier, ...portuguese }], products: [product('SEGUNDO-SKU')],
  }));
  const options = { batchIds: `${first.batchId},${second.batchId}`, cutoffDate: '9999-12-30',
    partners: [{ taxId: supplier.taxId }, portuguese], products: ['primeiro-sku', 'SEGUNDO-SKU'] };
  const matched = await readMasterImportSourceManifest(db, reviewer, options);
  assert.deepEqual(matched.checks, { manifestMatches: true, originEvidenceComplete: true,
    recordsWithoutOccurrences: true, independentReviewApproved: false });
  assert.deepEqual(matched.collections.map(row => [row.collection, row.status, row.matched]), [
    ['partners', 'MATCHES', 2], ['products', 'MATCHES', 2],
  ]);
  const replaced = await readMasterImportSourceManifest(db, reviewer, { ...options, products: ['primeiro-sku', 'SUBSTITUTO-SKU'] });
  assert.deepEqual(replaced.collections[1], { collection: 'products', status: 'DIVERGENT', expected: 2, matched: 1,
    unmatchedSourceRows: [2], unexpectedImportRows: [{ batchId: second.batchId, row: 1 }], unknownImportRows: [], repeatedImportRows: [] });
  assert.equal(replaced.checks.manifestMatches, false);
  assert.doesNotMatch(JSON.stringify(replaced), /04252011000110|04\.252\.011|500000050|PRIMEIRO-SKU|SEGUNDO-SKU|SUBSTITUTO-SKU|entityId/);
  await assert.rejects(readMasterImportSourceManifest(db, { ...reviewer, branchId: 'mg' }, options),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(readMasterImportSourceManifest(null, reviewer, { ...options, products: ['A', 'a'] }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST' });
  await db.query("DELETE FROM erp_master_change WHERE entity = 'partner' AND entity_id = $1",
    [first.created.find(row => row.collection === 'partners').record.id]);
  const inconclusive = await readMasterImportSourceManifest(db, reviewer, options);
  assert.equal(inconclusive.collections[0].status, 'INCONCLUSIVE');
  assert.deepEqual(inconclusive.collections[0].unknownImportRows, [{ batchId: first.batchId, row: 1 }]);
  assert.deepEqual(inconclusive.collections[0].unmatchedSourceRows, [1]);
  assert.equal(inconclusive.checks.originEvidenceComplete, false);
});

test('preserva a evidência de manifesto no corte e exige parecer independente', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const { batchId } = await withTransaction(db, client => applyMasterImport(client, actor, { products: [product('SKU-ACEITE')] }));
  const selection = { batchIds: batchId, cutoffDate: '9999-12-30', sourceReference: 'Extracao-01', partners: [], products: ['SKU-ACEITE'] };
  const before = await createMasterImportManifestEvidence(db, actor, selection);
  assert.equal(before.report.checks.independentReviewApproved, false);
  assert.doesNotMatch(JSON.stringify(before), /SKU-ACEITE/);
  await withTransaction(db, client => reviewMasterImportBatch(client, reviewer, batchId, {
    decision: 'approve', reason: 'Lote conferido', evidenceReference: 'Extracao-01',
  }));
  await assert.rejects(reviewMasterImportManifestEvidence(db, reviewer, before.id, { decision: 'approve', reason: 'Conferido' }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_READY' });
  const evidence = await createMasterImportManifestEvidence(db, actor, selection);
  assert.ok(Object.values(evidence.report.checks).every(Boolean));
  await assert.rejects(getMasterImportManifestEvidence(db, { ...reviewer, branchId: 'mg' }, evidence.id),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  await assert.rejects(reviewMasterImportManifestEvidence(db, { ...reviewer, id: actor.id }, evidence.id,
    { decision: 'approve', reason: 'Conferido' }), { code: 'MASTER_IMPORT_RECONCILIATION_SEGREGATION' });
  const approved = await reviewMasterImportManifestEvidence(db, reviewer, evidence.id, { decision: 'approve', reason: 'Conferido' });
  assert.equal(approved.decision, 'approve');
  assert.equal(approved.reviewedBy, reviewer.id);
  assert.deepEqual(approved.report, evidence.report);
  await assert.rejects(reviewMasterImportManifestEvidence(db, reviewer, evidence.id, { decision: 'reject', reason: 'Reavaliado' }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_REVIEWED' });
  const registry = await listMasterImportManifestEvidence(db, reviewer);
  assert.deepEqual(registry.evidence.map(row => row.id), [evidence.id, before.id]);
  assert.deepEqual((await listMasterImportManifestEvidence(db, reviewer, { cursor: evidence.id })).evidence.map(row => row.id), [before.id]);
  assert.equal((await listMasterImportManifestEvidence(db, { ...reviewer, branchId: 'mg' })).evidence.length, 0);
  const historicalId = randomUUID();
  await db.query(`INSERT INTO erp_master_import_manifest_evidence
    (id, company_id, branch_id, source_reference, report, created_by, created_at)
    VALUES ($1,$2,$3,'Extracao-UTC',$4,$5,'2001-01-01T23:59:59.999999Z')`,
  [historicalId, actor.companyId, actor.branchId, approved.report, actor.id]);
  await db.query(`INSERT INTO erp_master_import_manifest_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
    VALUES ($1,'approve','Parecer posterior ao corte',$2,'2001-01-02T00:00:00Z')`, [historicalId, reviewer.id]);
  const asOf = '2001-01-01';
  const historical = await listMasterImportManifestEvidence(db, reviewer, { asOf, status: 'PENDING' });
  assert.equal(historical.total, '1');
  assert.deepEqual(historical.filters, { asOf, status: 'PENDING' });
  assert.deepEqual(historical.evidence.map(row => [row.id, row.decision, row.reviewedAt]), [[historicalId, null, null]]);
  assert.doesNotMatch(JSON.stringify(historical), /Parecer posterior/);
  const historicalDossier = await getMasterImportManifestEvidence(db, reviewer, historicalId, { asOf });
  assert.equal(historicalDossier.asOf, asOf);
  assert.deepEqual(historicalDossier.report, approved.report);
  assert.equal(historicalDossier.decision, null);
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { asOf, status: 'APPROVED' })).total, '0');
  const after = await listMasterImportManifestEvidence(db, reviewer, { asOf: '2001-01-02', status: 'APPROVED' });
  assert.deepEqual(after.evidence.map(row => [row.id, row.decision]), [[historicalId, 'approve']]);
  const reviewWindow = { reviewedFrom: '2001-01-02', reviewedTo: '2001-01-02' };
  const byReview = await listMasterImportManifestEvidence(db, reviewer, { ...reviewWindow, status: 'APPROVED', result: 'MATCHES' });
  assert.deepEqual(byReview.filters, { asOf: null, ...reviewWindow, status: 'APPROVED', result: 'MATCHES' });
  assert.equal(byReview.total, '1');
  assert.deepEqual(byReview.evidence.map(row => row.id), [historicalId]);
  assert.deepEqual((await listMasterImportManifestEvidence(db, reviewer, { ...reviewWindow, cursor: historicalId })).evidence, []);
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { ...reviewWindow, asOf })).total, '0');
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { reviewedTo: asOf })).total, '0');
  const registrationWindow = { createdFrom: asOf, createdTo: asOf };
  const byRegistration = await listMasterImportManifestEvidence(db, reviewer, registrationWindow);
  assert.deepEqual(byRegistration.filters, { asOf: null, status: null, ...registrationWindow });
  assert.equal(byRegistration.total, '1');
  assert.deepEqual(byRegistration.evidence.map(row => [row.id, row.decision]), [[historicalId, 'approve']]);
  assert.deepEqual((await listMasterImportManifestEvidence(db, reviewer, { ...registrationWindow, asOf }))
    .evidence.map(row => [row.id, row.decision]), [[historicalId, null]]);
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { createdFrom: '2001-01-02', asOf })).total, '0');
  const registeredNext = await listMasterImportManifestEvidence(db, reviewer, { ...registrationWindow, cursor: historicalId });
  assert.equal(registeredNext.total, '1');
  assert.deepEqual(registeredNext.evidence, []);
  await assert.rejects(listMasterImportManifestEvidence(db, reviewer, { ...registrationWindow, cursor: evidence.id }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  for (const filters of [{ createdFrom: '2001-01-02', createdTo: asOf }, { createdTo: '2001-02-29' }]) {
    await assert.rejects(listMasterImportManifestEvidence(null, reviewer, filters), { code: 'INVALID_MASTER_IMPORT_MANIFEST_CREATED_WINDOW' });
  }
  assert.equal((await listMasterImportManifestEvidence(db, { ...reviewer, branchId: 'mg' }, reviewWindow)).total, '0');
  await assert.rejects(listMasterImportManifestEvidence(db, reviewer, { ...reviewWindow, cursor: evidence.id }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { reviewedFrom: '2001-01-03', reviewedTo: '2001-01-02' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_REVIEW_WINDOW' });
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { reviewedTo: '2001-02-29' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_REVIEW_WINDOW' });
  const cutoffWindow = { cutoffFrom: selection.cutoffDate, cutoffTo: selection.cutoffDate };
  const byOriginalCutoff = await listMasterImportManifestEvidence(db, reviewer, { ...cutoffWindow, asOf });
  assert.deepEqual(byOriginalCutoff.filters, { asOf, status: null, ...cutoffWindow });
  assert.equal(byOriginalCutoff.total, '1');
  assert.deepEqual(byOriginalCutoff.evidence.map(row => [row.id, row.decision]), [[historicalId, null]]);
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { cutoffTo: '9999-12-29', asOf })).total, '0');
  await assert.rejects(listMasterImportManifestEvidence(db, reviewer, { cutoffTo: '9999-12-29', cursor: historicalId }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { cutoffFrom: '2001-01-03', cutoffTo: '2001-01-02' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_CUTOFF_WINDOW' });
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { asOf, cursor: historicalId })).total, '1');
  assert.deepEqual((await listMasterImportManifestEvidence(db, reviewer, { asOf, cursor: historicalId })).evidence, []);
  await assert.rejects(listMasterImportManifestEvidence(db, reviewer, { asOf, cursor: evidence.id }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  await assert.rejects(getMasterImportManifestEvidence(db, reviewer, historicalId, { asOf: '2000-12-31' }),
    { code: 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND' });
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { asOf: '2001-02-29' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_AS_OF' });
  await assert.rejects(db.query('UPDATE erp_master_import_manifest_evidence SET report = \'{}\' WHERE id = $1', [evidence.id]),
    /evidence is immutable/);
  await assert.rejects(db.query('DELETE FROM erp_master_import_manifest_review WHERE evidence_id = $1', [evidence.id]), /evidence is immutable/);
  const divergent = await createMasterImportManifestEvidence(db, actor, { ...selection, products: ['SKU-DIVERGENTE'] });
  const inconclusiveId = randomUUID();
  await db.query(`INSERT INTO erp_master_import_manifest_evidence
    (id, company_id, branch_id, source_reference, report, created_by)
    VALUES ($1, $2, $3, 'Extração inconclusiva', $4, $5)`, [inconclusiveId, actor.companyId, actor.branchId,
    { ...divergent.report, collections: [{ collection: 'partners', status: 'INCONCLUSIVE' }, { collection: 'products', status: 'DIVERGENT' }] }, actor.id]);
  for (const [result, expectedId] of [['DIVERGENT', divergent.id], ['INCONCLUSIVE', inconclusiveId]]) {
    const filtered = await listMasterImportManifestEvidence(db, reviewer, { status: 'PENDING', result });
    assert.equal(filtered.total, '1');
    assert.deepEqual(filtered.evidence.map(row => [row.id, row.manifestResult]), [[expectedId, result]]);
    const afterCursor = await listMasterImportManifestEvidence(db, reviewer, { status: 'PENDING', result, cursor: expectedId });
    assert.equal(afterCursor.total, '1');
    assert.deepEqual(afterCursor.evidence, []);
  }
  const historicalResult = await listMasterImportManifestEvidence(db, reviewer, { asOf, status: 'PENDING', result: 'MATCHES' });
  assert.deepEqual(historicalResult.evidence.map(row => [row.id, row.manifestResult, row.decision]), [[historicalId, 'MATCHES', null]]);
  assert.equal((await listMasterImportManifestEvidence(db, { ...reviewer, branchId: 'mg' }, { result: 'ALL' })).total, '0');
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { result: 'APPROVED' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_RESULT' });
  const failedApproval = { status: 'PENDING', result: 'MATCHES', failedCheck: 'independentReviewApproved' };
  const pendingAtRegistration = await listMasterImportManifestEvidence(db, reviewer, failedApproval);
  assert.deepEqual(pendingAtRegistration.filters, { asOf: null, ...failedApproval });
  assert.equal(pendingAtRegistration.total, '1');
  assert.deepEqual(pendingAtRegistration.evidence.map(row => row.id), [before.id]);
  const exhausted = await listMasterImportManifestEvidence(db, reviewer, { ...failedApproval, cursor: before.id });
  assert.equal(exhausted.total, '1');
  assert.deepEqual(exhausted.evidence, []);
  const divergence = await listMasterImportManifestEvidence(db, reviewer, { result: 'DIVERGENT', failedCheck: 'manifestMatches' });
  assert.deepEqual(divergence.evidence.map(row => row.id), [divergent.id]);
  assert.equal((await listMasterImportManifestEvidence(db, reviewer, { asOf, ...failedApproval })).total, '0');
  assert.equal((await listMasterImportManifestEvidence(db, { ...reviewer, branchId: 'mg' }, failedApproval)).total, '0');
  await assert.rejects(listMasterImportManifestEvidence(null, reviewer, { failedCheck: 'unknown' }),
    { code: 'INVALID_MASTER_IMPORT_MANIFEST_CHECK' });
});

test('nega a importação sem o perfil e valida o limite total antes de consultar o banco', async () => {
  await assert.rejects(previewMasterImport(null, { ...actor, role: 'requester' }, { partners: [supplier] }),
    { statusCode: 403, code: 'MASTER_DATA_ACCESS_DENIED' });
  await assert.rejects(previewMasterImport(null, actor, { partners: [supplier], products: Array(100).fill(product('A')) }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT_SIZE' });
  await assert.rejects(previewMasterImport(null, actor, { companyId: 'b', products: [product('A')] }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT' });
});

test('prévia sem efeitos, posição dos erros, duplicatas normalizadas e rastreio cadastral', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const otherActor = { ...actor, companyId: 'b' };
  await withTransaction(db, client => applyMasterImport(client, otherActor, { partners: [supplier], products: [product('A')] }));

  const valid = { partners: [supplier], products: [product('A'), product('X')] };
  const preview = await previewMasterImport(db, actor, valid);
  assert.equal(preview.ready, true);
  assert.equal(preview.rows[0].key, '04252011000110');
  assert.equal((await db.query("SELECT * FROM erp_master_change WHERE company_id = 'a'")).rowCount, 0);

  const bad = { partners: [supplier, { ...supplier, taxId: '04252011000110' }],
    products: [product('lowercase'), { ...product('B'), active: false }, null] };
  const problems = await previewMasterImport(db, actor, bad);
  assert.deepEqual(problems.rows.map(row => [row.collection, row.row, row.issues[0].code]), [
    ['partners', 1, 'DUPLICATE_IMPORT_KEY'], ['partners', 2, 'DUPLICATE_IMPORT_KEY'],
    ['products', 1, 'INVALID_SKU'], ['products', 2, 'INVALID_IMPORT_ROW'], ['products', 3, 'INVALID_IMPORT_ROW'],
  ]);
  await assert.rejects(withTransaction(db, client => applyMasterImport(client, actor, bad)),
    { statusCode: 422, code: 'INVALID_MASTER_IMPORT_ROWS', details: problems });
  assert.equal((await db.query("SELECT * FROM erp_product WHERE company_id = 'a'")).rowCount, 0);

  const imported = await withTransaction(db, client => applyMasterImport(client, actor, valid));
  assert.equal(imported.created.length, 3);
  assert.deepEqual(imported.created.map(record => [record.collection, record.row]),
    [['partners', 1], ['products', 1], ['products', 2]]);
  const audit = await db.query("SELECT entity, actor_id FROM erp_master_change WHERE company_id = 'a' ORDER BY id");
  assert.deepEqual(audit.rows, [
    { entity: 'partner', actor_id: actor.id }, { entity: 'product', actor_id: actor.id }, { entity: 'product', actor_id: actor.id },
  ]);
  const conflicts = await previewMasterImport(db, actor, valid);
  assert.equal(conflicts.ready, false);
  await assert.rejects(withTransaction(db, client => applyMasterImport(client, actor, valid)),
    { statusCode: 409, code: 'MASTER_IMPORT_CONFLICT', details: conflicts });
});

test('um conflito concorrente reverte as linhas anteriores do mesmo lote', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const concurrent = await db.connect();
  let onContendedInsert;
  const importReachedConflict = new Promise(resolve => { onContendedInsert = resolve; });
  try {
    await concurrent.query('BEGIN');
    await createProduct(concurrent, actor, product('Z-CONTENDED'));
    const result = withTransaction(db, client => applyMasterImport({
      query(sql, parameters) {
        if (sql.includes('INSERT INTO erp_product') && parameters[1] === 'Z-CONTENDED') onContendedInsert();
        return client.query(sql, parameters);
      },
    }, actor, { products: [product('A-FIRST'), product('Z-CONTENDED')] }));
    const checked = assert.rejects(result, error => error.statusCode === 409
      && error.code === 'MASTER_IMPORT_CONFLICT' && error.details.rows[1].row === 2
      && error.details.rows[1].issues[0].code === 'DUPLICATE_PRODUCT');
    await Promise.race([importReachedConflict, checked]);
    await concurrent.query('COMMIT');
    await checked;
    const { rows } = await db.query("SELECT sku FROM erp_product WHERE company_id = 'a' ORDER BY sku");
    assert.deepEqual(rows, [{ sku: 'Z-CONTENDED' }]);
    assert.equal((await db.query("SELECT * FROM erp_master_change WHERE company_id = 'a'")).rowCount, 1);
    assert.deepEqual(await listMasterImportBatches(db, actor), { batches: [], truncated: false });
  } finally {
    await concurrent.query('ROLLBACK');
    concurrent.release();
  }
});

test('ocorrências de corte cruzam origem e versões atuais sem divulgar os dados cadastrais', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const { batchId } = await withTransaction(db, client => applyMasterImport(client, actor, {
    partners: [supplier], products: [product('INACTIVE'), product('MISSING')],
  }));
  const clean = await readMasterImportCutover(db, reviewer, batchId);
  assert.deepEqual(clean.summary, { total: 3, distinctAuditMatches: 3, affected: 0,
    byIssue: { AUDIT_MISSING: 0, RECORD_MISSING: 0, RECORD_INACTIVE: 0, RECORD_REVISED: 0 } });
  assert.deepEqual(clean.lines, []);
  await withTransaction(db, client => reviseProduct(client, actor, 'INACTIVE', { version: 1, active: false }));
  await withTransaction(db, client => createProduct(client, { ...actor, companyId: 'b' }, product('MISSING')));
  await db.query("DELETE FROM erp_product WHERE company_id = 'a' AND sku = 'MISSING'");
  await db.query("DELETE FROM erp_master_change WHERE company_id = 'a' AND entity = 'partner'");
  const report = await readMasterImportCutover(db, reviewer, batchId);
  assert.deepEqual(report.summary, { total: 3, distinctAuditMatches: 2, affected: 3,
    byIssue: { AUDIT_MISSING: 1, RECORD_MISSING: 1, RECORD_INACTIVE: 1, RECORD_REVISED: 1 } });
  assert.deepEqual(report.lines.map(line => [line.collection, line.row, line.currentVersion, line.issues]), [
    ['partners', 1, 1, ['AUDIT_MISSING']], ['products', 1, 2, ['RECORD_INACTIVE', 'RECORD_REVISED']],
    ['products', 2, null, ['RECORD_MISSING']],
  ]);
  assert.equal(report.lines[0].auditEventId, null);
  assert.match(report.lines[2].auditEventId, /^\d+$/);
  assert.deepEqual(Object.keys(report.lines[0]).sort(), ['auditEventId', 'collection', 'currentVersion', 'entityId', 'issues', 'recordVersion', 'row']);
  const filters = { issue: 'RECORD_REVISED', collection: 'products' };
  const filtered = await readMasterImportCutover(db, reviewer, batchId, filters);
  assert.deepEqual(filtered, { ...report, filters, lines: [report.lines[1]] });
  const empty = await readMasterImportCutover(db, reviewer, batchId, { ...filters, collection: 'partners' });
  assert.deepEqual(empty.lines, []);
  const entityFilters = { ...filters, entityId: 'inactive', detail: '1', limit: 1 };
  assert.deepEqual(await readMasterImportCutover(db, reviewer, batchId, entityFilters), {
    ...report, filters: entityFilters, lines: [{ ...report.lines[1], changedFields: ['active'] }],
    filteredCount: '1', nextCursor: null,
  });
  const partnerLine = report.lines[0];
  const byPartnerId = await readMasterImportCutover(db, reviewer, batchId,
    { collection: 'partners', entityId: partnerLine.entityId.toUpperCase(), detail: '1' });
  assert.deepEqual(byPartnerId.lines, [{ ...partnerLine, changedFields: null }]);
  const prefix = await readMasterImportCutover(db, reviewer, batchId, { entityId: 'INACT', limit: 1 });
  assert.deepEqual(prefix.lines, []);
  assert.equal(prefix.filteredCount, '0');
  const firstPage = await readMasterImportCutover(db, reviewer, batchId, { collection: 'products', limit: '1' });
  assert.deepEqual(firstPage, { ...report, filters: { issue: null, collection: 'products', limit: 1 },
    lines: [report.lines[1]], filteredCount: '2', nextCursor: 2 });
  const secondPage = await readMasterImportCutover(db, reviewer, batchId, { collection: 'products', limit: '1', cursor: String(firstPage.nextCursor) });
  assert.deepEqual(secondPage, { ...firstPage, filters: { ...firstPage.filters, cursor: 2 }, lines: [report.lines[2]], nextCursor: null });
  const afterLast = await readMasterImportCutover(db, reviewer, batchId, { collection: 'products', cursor: '3' });
  assert.equal(afterLast.filteredCount, '2');
  assert.deepEqual(afterLast.lines, []);
  const byField = await readMasterImportCutover(db, reviewer, batchId, { changedField: 'active', limit: '1' });
  assert.deepEqual(byField.lines, [{ ...report.lines[1], changedFields: ['active'] }]);
  assert.equal(byField.filteredCount, '1');
  assert.deepEqual(byField.fieldSummary, { changed: 1, unchanged: 0, unavailable: 2,
    byField: { active: 1, kind: 0, name: 0, taxCountry: 0, taxId: 0, unit: 0 } });
  const absentField = await readMasterImportCutover(db, reviewer, batchId, { changedField: 'name', limit: 1 });
  assert.deepEqual(absentField.lines, []);
  assert.deepEqual(absentField.fieldSummary, byField.fieldSummary);
  const secondWithFieldSummary = await readMasterImportCutover(db, reviewer, batchId,
    { collection: 'products', fieldSummary: '1', limit: 1, cursor: 2 });
  assert.equal(secondWithFieldSummary.fieldSummary.byField.active, 1);
  assert.equal(secondWithFieldSummary.fieldSummary.unavailable, 1);
  assert.equal(secondWithFieldSummary.lines[0].changedFields, null);
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { changedField: 'taxIdValue' }),
    { code: 'INVALID_MASTER_IMPORT_CUTOVER_CHANGED_FIELD' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { limit: '101' }), { code: 'INVALID_MASTER_IMPORT_CUTOFF_LIMIT' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { cursor: '4' }), { code: 'INVALID_MASTER_IMPORT_CUTOFF_CURSOR' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { issue: 'unknown' }), { code: 'INVALID_MASTER_IMPORT_CUTOVER_ISSUE' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { collection: 'unknown' }), { code: 'INVALID_MASTER_IMPORT_CUTOVER_COLLECTION' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { collection: 'partners', entityId: 'NOT-UUID' }),
    { code: 'INVALID_MASTER_IMPORT_CUTOVER_ENTITY_ID' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { detail: '0' }), { code: 'INVALID_MASTER_IMPORT_CUTOVER_DETAIL' });
  await assert.rejects(readMasterImportCutover(db, { ...reviewer, branchId: 'mg' }, batchId), { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(readMasterImportCutover(db, { ...reviewer, role: 'warehouse' }, batchId), { code: 'MASTER_IMPORT_RECONCILIATION_DENIED' });
});

test('resume a evidência de origem dos lotes antes do filtro por cobertura e da página', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const apply = (owner, products) => withTransaction(db, client => applyMasterImport(client, owner, { products }));
  const complete = await apply(actor, [product('COB-COMPLETO')]);
  const partial = await apply(actor, [product('COB-PARCIAL-1'), product('COB-PARCIAL-2')]);
  const missing = await apply(actor, [product('COB-AUSENTE')]);
  const other = await apply({ ...actor, branchId: 'mg' }, [product('COB-OUTRA')]);
  await db.query("DELETE FROM erp_master_change WHERE company_id = 'a' AND entity_id IN ('COB-PARCIAL-2', 'COB-AUSENTE')");

  const coverage = { evidenceCoverage: '1', limit: '1' };
  const first = await listMasterImportBatches(db, reviewer, coverage);
  assert.deepEqual(first.evidenceSummary, { complete: '1', partial: '1', missing: '1' });
  assert.equal(first.filteredCount, '3');
  assert.deepEqual(first.batches.map(row => [row.id, row.evidenceStatus, row.matchedRecords, row.missingRecords]),
    [[missing.batchId, 'MISSING', 0, 1]]);
  const second = await listMasterImportBatches(db, reviewer, { ...coverage, cursor: first.nextCursor });
  assert.deepEqual(second.evidenceSummary, first.evidenceSummary);
  assert.deepEqual(second.batches.map(row => [row.id, row.evidenceStatus, row.matchedRecords, row.missingRecords]),
    [[partial.batchId, 'PARTIAL', 1, 1]]);
  const exportReport = await exportMasterImportRegistry(db, reviewer, { evidenceStatus: 'COMPLETE', limit: '1' });
  assert.deepEqual(exportReport.evidenceSummary, first.evidenceSummary);
  assert.deepEqual(exportReport.filters, { status: null, searchApplied: false, evidenceStatus: 'COMPLETE', limit: 1 });
  assert.equal(exportReport.filteredCount, '1');
  assert.deepEqual(exportReport.batches.map(row => row.id), [complete.batchId]);
  assert.equal('rows' in exportReport.batches[0], false);
  const remote = await listMasterImportBatches(db, { ...reviewer, branchId: 'mg' }, coverage);
  assert.deepEqual(remote.evidenceSummary, { complete: '1', partial: '0', missing: '0' });
  assert.deepEqual(remote.batches.map(row => row.id), [other.batchId]);
  await assert.rejects(listMasterImportBatches(null, reviewer, { evidenceStatus: 'INVALID' }),
    { code: 'INVALID_MASTER_IMPORT_EVIDENCE_COVERAGE' });
});

test('dossiê distingue as causas da falta de trilha sem expor valores e identidades da auditoria', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const batchId = randomUUID();
  const rows = ['FOUND', 'NON-INITIAL', 'ABSENT', 'NOT-INSERTION', 'OTHER-AUTHOR'].map((entityId, index) => ({
    collection: 'products', row: index + 1, entityId, recordVersion: index === 1 ? 2 : 1,
  }));
  await db.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    VALUES ($1, $2, $3, 0, $4, $5, $6)`, [batchId, actor.companyId, actor.branchId, rows.length, JSON.stringify(rows), actor.id]);
  await db.query(`INSERT INTO erp_master_change (company_id, entity, entity_id, version, actor_id, before_snapshot, after_snapshot)
    VALUES ('a','product','FOUND',1,$1,NULL,'{"name":"Valor confidencial"}'),
      ('a','product','NON-INITIAL',1,$1,NULL,'{}'),
      ('b','product','ABSENT',1,$1,NULL,'{}'),
      ('a','product','NOT-INSERTION',1,$1,'{"name":"Valor anterior confidencial"}','{}'),
      ('a','product','OTHER-AUTHOR',1,'Autor confidencial',NULL,'{}')`, [actor.id]);

  const report = await getMasterImportBatch(db, reviewer, batchId, { originDiagnostics: '1' });
  assert.equal(report.audit.matched, 1);
  assert.deepEqual(report.audit.lines.map(row => row.originIssue), [
    null, 'NON_INITIAL_VERSION', 'INSERTION_NOT_FOUND', 'INITIAL_EVENT_NOT_INSERTION', 'AUTHOR_MISMATCH',
  ]);
  assert.deepEqual(report.audit.originIssueCounts, {
    NON_INITIAL_VERSION: 1, INSERTION_NOT_FOUND: 1, INITIAL_EVENT_NOT_INSERTION: 1, AUTHOR_MISMATCH: 1,
  });
  assert.ok(report.audit.lines.slice(1).every(row => row.auditEventId === null && row.occurredAt === null));
  assert.doesNotMatch(JSON.stringify(report), /confidencial/);
  const missingBatchId = randomUUID();
  await db.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    VALUES ($1, $2, $3, 0, 1, $4, $5)`, [missingBatchId, actor.companyId, actor.branchId,
    JSON.stringify([{ collection: 'products', row: 1, entityId: 'ABSENT-2', recordVersion: 1 }]), actor.id]);
  const scopeByCause = { originIssue: 'INSERTION_NOT_FOUND', limit: '1' };
  const firstPage = await listMasterImportBatches(db, reviewer, scopeByCause);
  assert.equal(firstPage.filteredCount, '2');
  const nextPage = await listMasterImportBatches(db, reviewer, { ...scopeByCause, cursor: firstPage.nextCursor });
  assert.deepEqual(new Set([firstPage.batches[0].id, nextPage.batches[0].id]), new Set([batchId, missingBatchId]));
  assert.deepEqual(firstPage.originIssueSummary, [
    { issue: 'AUTHOR_MISMATCH', batches: '1', lines: '1' }, { issue: 'INITIAL_EVENT_NOT_INSERTION', batches: '1', lines: '1' },
    { issue: 'INSERTION_NOT_FOUND', batches: '2', lines: '2' }, { issue: 'NON_INITIAL_VERSION', batches: '1', lines: '1' },
  ]);
  assert.deepEqual(nextPage.originIssueSummary, firstPage.originIssueSummary);
  const filtered = await exportMasterImportRegistry(db, reviewer, { ...scopeByCause, evidenceStatus: 'PARTIAL' });
  assert.equal(filtered.filteredCount, '1');
  assert.equal(filtered.filters.originIssue, 'INSERTION_NOT_FOUND');
  assert.deepEqual(filtered.batches[0].originIssueCounts, report.audit.originIssueCounts);
  assert.ok(filtered.originIssueSummary.every(row => row.batches === '1' && row.lines === '1'));
  assert.doesNotMatch(JSON.stringify(filtered), /confidencial|ABSENT/);
  assert.ok((await listMasterImportBatches(db, { ...reviewer, branchId: 'mg' }, scopeByCause))
    .originIssueSummary.every(row => row.batches === '0' && row.lines === '0'));
  await assert.rejects(listMasterImportBatches(null, reviewer, { originIssue: 'INVALID' }),
    { code: 'INVALID_MASTER_IMPORT_ORIGIN_ISSUE_FILTER' });
  assert.equal((await getMasterImportBatch(db, reviewer, batchId, { includeAudit: true })).audit.originIssueCounts, undefined);
  await assert.rejects(getMasterImportBatch(db, { ...reviewer, branchId: 'mg' }, batchId, { originDiagnostics: '1' }),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(getMasterImportBatch(null, reviewer, batchId, { originDiagnostics: '0' }),
    { code: 'INVALID_MASTER_IMPORT_ORIGIN_DIAGNOSTICS' });
});

test('a fila histórica considera registros e evidências disponíveis no corte UTC antes do cursor', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  await withTransaction(db, async client => {
    await client.query(`SET LOCAL TIME ZONE 'America/Sao_Paulo';
      ALTER TABLE erp_master_import_batch ALTER COLUMN created_at SET DEFAULT '2026-04-10 23:59:59.999999+00'::timestamptz;
      ALTER TABLE erp_master_import_review ALTER COLUMN reviewed_at SET DEFAULT '2026-04-11 00:00:00+00'::timestamptz`);
    const { batchId } = await applyMasterImport(client, actor, { products: [product('CORTE-FILA')] });
    await client.query(`ALTER TABLE erp_master_import_batch ALTER COLUMN created_at SET DEFAULT '2026-04-10 22:59:59.999999+00'::timestamptz`);
    const { batchId: otherBatch } = await applyMasterImport(client, actor, { products: [product('CORTE-OUTRO')] });
    await client.query(`ALTER TABLE erp_master_import_batch ALTER COLUMN created_at SET DEFAULT '2026-04-11 00:00:00+00'::timestamptz`);
    const { batchId: futureBatch } = await applyMasterImport(client, actor, { products: [product('CORTE-FUTURO')] });
    await client.query(`UPDATE erp_master_change SET occurred_at = CASE entity_id WHEN 'CORTE-FILA'
      THEN '2026-04-11 00:00:00+00'::timestamptz ELSE '2026-04-10 23:59:59.999999+00'::timestamptz END`);
    await reviewMasterImportBatch(client, reviewer, batchId, {
      decision: 'approve', reason: 'Conferido depois do corte', evidenceReference: 'PARECER-CORTE-FILA',
    });
    const selection = { asOf: '2026-04-10', status: 'PENDING', originIssueSummary: '1', limit: '1' };
    const first = await listMasterImportBatches(client, reviewer, selection);
    const second = await listMasterImportBatches(client, reviewer, { ...selection, cursor: first.nextCursor });
    assert.equal(first.filteredCount, '2');
    assert.equal(second.filteredCount, '2');
    assert.equal(second.nextCursor, null);
    assert.deepEqual(first.evidenceSummary, { complete: '1', partial: '0', missing: '1' });
    assert.deepEqual(second.evidenceSummary, first.evidenceSummary);
    assert.deepEqual(first.originIssueSummary.find(row => row.issue === 'INSERTION_NOT_FOUND'),
      { issue: 'INSERTION_NOT_FOUND', batches: '1', lines: '1' });
    const historical = [...first.batches, ...second.batches].find(row => row.id === batchId);
    assert.deepEqual([historical.status, historical.evidenceStatus, historical.reviewedAt, historical.evidenceReference],
      ['PENDING', 'MISSING', null, null]);
    const exported = await exportMasterImportRegistry(client, reviewer, { ...selection, originIssue: 'INSERTION_NOT_FOUND' });
    assert.equal(exported.filters.asOf, selection.asOf);
    assert.deepEqual(exported.batches.map(row => [row.id, row.status, row.evidenceStatus]), [[batchId, 'PENDING', 'MISSING']]);
    assert.ok(!('evidenceReference' in exported.batches[0]));
    const ageSelection = { ...selection, minPendingHours: '1' };
    const aged = await listMasterImportBatches(client, reviewer, ageSelection);
    assert.deepEqual(aged.batches.map(row => row.id), [otherBatch]);
    assert.equal(aged.filteredCount, '1');
    assert.equal(aged.nextCursor, null);
    assert.equal((await exportMasterImportRegistry(client, reviewer, ageSelection)).filters.minPendingHours, 1);
    assert.equal((await listMasterImportBatches(client, reviewer, { ...ageSelection, minPendingHours: '2' })).filteredCount, '0');
    assert.equal((await listMasterImportBatches(client, reviewer, { ...ageSelection, minPendingHours: '0' })).filteredCount, '2');
    assert.equal((await listMasterImportBatches(client, reviewer, { q: batchId, minPendingHours: '0' })).filteredCount, '0');
    await assert.rejects(listMasterImportBatches(null, reviewer, { minPendingHours: '0.5' }),
      { code: 'INVALID_MASTER_IMPORT_BATCH_PENDING_HOURS' });
    const approved = await listMasterImportBatches(client, reviewer, { asOf: '2026-04-11', status: 'APPROVED', evidenceCoverage: '1' });
    assert.deepEqual(approved.batches.map(row => [row.id, row.status, row.evidenceStatus]), [[batchId, 'APPROVED', 'COMPLETE']]);
    assert.deepEqual((await listMasterImportBatches(client, reviewer, { asOf: selection.asOf, q: 'PARECER-CORTE-FILA' })).batches, []);
    assert.ok([...first.batches, ...second.batches].some(row => row.id === otherBatch));
    assert.deepEqual((await listMasterImportBatches(client, { ...reviewer, branchId: 'mg' }, selection)).batches, []);
    await assert.rejects(listMasterImportBatches(client, reviewer, { ...selection, cursor: futureBatch }),
      { code: 'INVALID_MASTER_IMPORT_BATCH_CURSOR' });
    await assert.rejects(listMasterImportBatches(client, reviewer, { asOf: '2026-04-31' }), { code: 'INVALID_MASTER_IMPORT_BATCH_AS_OF' });
  });
});

test('reconstitui as ocorrências e a situação da revisão no fim da data de corte UTC', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  await db.query(`ALTER TABLE erp_master_import_batch ALTER COLUMN created_at SET DEFAULT '2026-04-09 20:00:00+00'::timestamptz;
    ALTER TABLE erp_master_import_review ALTER COLUMN reviewed_at SET DEFAULT '2026-04-11 00:00:00+00'::timestamptz`);
  const sku = 'MOTOR-CORTE';
  const { batchId } = await withTransaction(db, client => applyMasterImport(client, actor, { products: [product(sku)] }));
  await withTransaction(db, client => reviseProduct(client, actor, sku, { version: 1, active: false }));
  await withTransaction(db, client => reviseProduct(client, actor, sku, { version: 2, active: true }));
  const { rows: events } = await db.query(`UPDATE erp_master_change SET occurred_at = (CASE version
    WHEN 1 THEN '2026-04-09 19:59:59.999999+00'
    WHEN 2 THEN '2026-04-10 23:59:59.999999+00'
    ELSE '2026-04-11 00:00:00+00' END)::timestamptz
    WHERE company_id = 'a' AND entity = 'product' AND entity_id = $1 RETURNING id::text, version`, [sku]);
  const eventId = version => events.find(event => event.version === version).id;
  await withTransaction(db, client => reviewMasterImportBatch(client, reviewer, batchId, {
    decision: 'approve', reason: 'Conferido depois do corte', evidenceReference: 'EVID-CORTE',
  }));
  const filters = { cutoffDate: '2026-04-10', issue: 'RECORD_INACTIVE', collection: 'products' };
  const historical = await readMasterImportCutover(db, reviewer, batchId, filters);
  assert.equal(historical.batchStatus, 'PENDING');
  assert.deepEqual(historical.filters, filters);
  assert.equal(historical.summary.distinctAuditMatches, 1);
  assert.deepEqual(historical.lines, [{ collection: 'products', row: 1, entityId: sku, recordVersion: 1,
    cutoffVersion: 2, cutoffEventId: eventId(2), auditEventId: eventId(1), issues: ['RECORD_INACTIVE', 'RECORD_REVISED'] }]);
  const historicalPage = await readMasterImportCutover(db, reviewer, batchId, { ...filters, limit: '1' });
  assert.deepEqual(historicalPage, { ...historical, filters: { ...filters, limit: 1 }, filteredCount: '1', nextCursor: null });
  const historicalDetail = await readMasterImportCutover(db, reviewer, batchId, { ...filters, detail: '1' });
  assert.deepEqual(historicalDetail.lines, [{ ...historical.lines[0], changedFields: ['active'] }]);
  const earlier = await readMasterImportCutover(db, reviewer, batchId, { cutoffDate: '2026-04-09' });
  assert.equal(earlier.summary.affected, 0);
  assert.equal(earlier.batchStatus, 'PENDING');
  const later = await readMasterImportCutover(db, actor, batchId, { cutoffDate: '2026-04-11' });
  assert.equal(later.batchStatus, 'APPROVED');
  assert.equal(later.lines[0].cutoffVersion, 3);
  assert.equal(later.lines[0].cutoffEventId, eventId(3));
  assert.deepEqual(later.lines[0].issues, ['RECORD_REVISED']);
  const sourceSelection = { cutoffDate: '2026-04-10', expectedPartners: '1', expectedProducts: '0' };
  const sourceCount = await readMasterImportSourceCount(db, reviewer, batchId, sourceSelection);
  assert.deepEqual(sourceCount.checks, { countsMatch: false, originEvidenceComplete: true,
    recordsWithoutOccurrences: false, independentReviewApproved: false });
  assert.deepEqual(sourceCount.collections.map(({ collection, expected, imported, delta, countStatus, affected }) =>
    [collection, expected, imported, delta, countStatus, affected]), [
    ['partners', 1, 0, -1, 'SHORTFALL', 0],
    ['products', 0, 1, 1, 'EXCESS', 1],
  ]);
  assert.deepEqual(sourceCount.collections[1].byIssue, { AUDIT_MISSING: 0, RECORD_MISSING: 0, RECORD_INACTIVE: 1, RECORD_REVISED: 1 });
  assert.doesNotMatch(JSON.stringify(sourceCount), /MOTOR-CORTE|entityId/);
  const matchedSource = await readMasterImportSourceCount(db, actor, batchId,
    { cutoffDate: '2026-04-11', expectedPartners: 0, expectedProducts: 1 });
  assert.deepEqual(matchedSource.checks, { countsMatch: true, originEvidenceComplete: true,
    recordsWithoutOccurrences: false, independentReviewApproved: true });
  await assert.rejects(readMasterImportSourceCount(db, { ...reviewer, branchId: 'mg' }, batchId, sourceSelection),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(readMasterImportSourceCount(db, reviewer, batchId, { ...sourceSelection, expectedPartners: '9007199254740992' }),
    { code: 'INVALID_MASTER_IMPORT_SOURCE_COUNTS' });
  const repeatedBatchId = randomUUID();
  await db.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by, created_at)
    SELECT $2, company_id, branch_id, partner_count, product_count, lines, created_by, created_at
    FROM erp_master_import_batch WHERE id = $1`, [batchId, repeatedBatchId]);
  const groupSelection = { cutoffDate: '2026-04-11', expectedPartners: '0', expectedProducts: '1',
    batchIds: `${batchId.toUpperCase()}, ${repeatedBatchId}` };
  const group = await readMasterImportGroupSourceCount(db, reviewer, groupSelection);
  assert.deepEqual(group.checks, { countsMatch: true, noRepeatedRecords: false, originEvidenceComplete: true,
    recordsWithoutOccurrences: false, independentReviewApproved: false });
  assert.deepEqual(group.collections[1], { collection: 'products', expected: 1, importedRows: 2, uniqueRecords: 1,
    repeatedRows: 1, delta: 0, countStatus: 'MATCHES', affectedRows: 2,
    byIssue: { AUDIT_MISSING: 0, RECORD_MISSING: 0, RECORD_INACTIVE: 0, RECORD_REVISED: 2 } });
  assert.deepEqual(group.batches.map(batch => [batch.batchId, batch.batchStatus]), [[batchId, 'APPROVED'], [repeatedBatchId, 'PENDING']]);
  assert.doesNotMatch(JSON.stringify(group), /MOTOR-CORTE|entityId|reviewReason/);
  await assert.rejects(readMasterImportGroupSourceCount(null, reviewer, { ...groupSelection, batchIds: `${batchId},${batchId.toUpperCase()}` }),
    { code: 'INVALID_MASTER_IMPORT_SOURCE_BATCH_IDS' });
  await assert.rejects(readMasterImportGroupSourceCount(db, { ...reviewer, branchId: 'mg' }, groupSelection),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(readMasterImportGroupSourceCount(db, reviewer, { ...groupSelection, cutoffDate: '2026-04-08' }),
    { code: 'MASTER_IMPORT_BATCH_AFTER_CUTOFF' });
  const laterDetail = await readMasterImportCutover(db, actor, batchId, { cutoffDate: '2026-04-11', detail: '1' });
  assert.deepEqual(laterDetail.lines, [{ ...later.lines[0], changedFields: [] }]);
  const laterField = await readMasterImportCutover(db, actor, batchId, { cutoffDate: '2026-04-11', changedField: 'active' });
  assert.equal(laterField.fieldSummary.unchanged, 1);
  assert.deepEqual(laterField.lines, []);
  const comparison = { from: '2026-04-10', to: '2026-04-11' };
  const acrossCuts = await compareMasterImportCutovers(db, actor, batchId, comparison);
  assert.deepEqual(acrossCuts.review, { from: 'PENDING', to: 'APPROVED' });
  assert.deepEqual(acrossCuts.counts, { added: 0, resolved: 1, persisting: 1 });
  assert.deepEqual(acrossCuts.lines, [{ collection: 'products', row: 1, entityId: sku,
    added: [], resolved: ['RECORD_INACTIVE'], persisting: ['RECORD_REVISED'] }]);
  const introduced = await compareMasterImportCutovers(db, actor, batchId, { ...comparison, from: '2026-04-09', movement: 'added' });
  assert.deepEqual(introduced.lines[0].added, ['RECORD_REVISED']);
  const empty = await compareMasterImportCutovers(db, actor, batchId, { ...comparison, movement: 'added' });
  assert.deepEqual(empty.lines, []);
  assert.deepEqual(empty.counts, acrossCuts.counts);
  await assert.rejects(compareMasterImportCutovers(db, { ...reviewer, branchId: 'mg' }, batchId, comparison),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(compareMasterImportCutovers(db, reviewer, batchId, { from: comparison.to, to: comparison.from }),
    { code: 'INVALID_MASTER_IMPORT_CUTOVER_WINDOW' });
  assert.equal((await readMasterImportCutover(db, actor, batchId, { ...filters, changedField: 'active' })).fieldSummary.byField.active, 1);
  assert.equal((await readMasterImportCutover(db, reviewer, batchId)).lines[0].currentVersion, 3);
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { cutoffDate: '2026-04-08' }),
    { statusCode: 409, code: 'MASTER_IMPORT_BATCH_AFTER_CUTOFF' });
  await assert.rejects(readMasterImportCutover(db, reviewer, batchId, { cutoffDate: '2026-02-30' }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT_CUTOFF_DATE' });
  const { batchId: otherBatchId } = await withTransaction(db, client => applyMasterImport(client, actor,
    { products: [product('MOTOR-CORTE-B'), product('MOTOR-CORTE-C')] }));
  await withTransaction(db, client => reviseProduct(client, actor, 'MOTOR-CORTE-B', { version: 1, active: false }));
  await db.query(`UPDATE erp_master_change SET occurred_at = (CASE version
    WHEN 1 THEN '2026-04-09 20:00:00+00' ELSE '2026-04-10 20:00:00+00' END)::timestamptz
    WHERE company_id = 'a' AND entity = 'product' AND entity_id IN ('MOTOR-CORTE-B', 'MOTOR-CORTE-C')`);
  const selection = { otherBatchId, cutoffDate: '2026-04-10' };
  const quality = await compareMasterImportQuality(db, actor, batchId, selection);
  assert.deepEqual(quality.baseline, { batchId, status: 'PENDING', records: 1 });
  assert.deepEqual(quality.compared, { batchId: otherBatchId, status: 'PENDING', records: 2 });
  assert.deepEqual(quality.metrics.find(row => row.code === 'RECORD_INACTIVE'), {
    code: 'RECORD_INACTIVE', baselineCount: 1, comparedCount: 1, countDelta: 0,
    baselineBasisPoints: 10000, comparedBasisPoints: 5000, basisPointDelta: -5000,
  });
  assert.deepEqual(quality.metrics.find(row => row.code === 'AUDIT_MATCHED'), {
    code: 'AUDIT_MATCHED', baselineCount: 1, comparedCount: 2, countDelta: 1,
    baselineBasisPoints: 10000, comparedBasisPoints: 10000, basisPointDelta: 0,
  });
  assert.doesNotMatch(JSON.stringify(quality), /MOTOR-CORTE/);
  await assert.rejects(compareMasterImportQuality(db, { ...reviewer, branchId: 'mg' }, batchId, selection),
    { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  await assert.rejects(compareMasterImportQuality(db, reviewer, batchId, { ...selection, otherBatchId: batchId.toUpperCase() }),
    { code: 'INVALID_MASTER_IMPORT_QUALITY_COMPARISON' });
  await assert.rejects(readMasterImportCutover(db, { ...reviewer, branchId: 'mg' }, batchId, filters),
    { statusCode: 404, code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
});

test('concilia o lote pela trilha original, preserva o escopo e exige uma decisão independente', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const reviewer = { ...actor, id: 'controller-1', role: 'controller' };
  const { batchId, created } = await withTransaction(db, client => applyMasterImport(client, actor, {
    partners: [supplier], products: [product('MOTOR-01')],
  }));
  const detail = await getMasterImportBatch(db, reviewer, batchId);
  assert.deepEqual(await exportMasterImportBatch(db, actor, batchId), { schemaVersion: 1, batch: detail });
  assert.equal(detail.status, 'PENDING');
  assert.equal(detail.total, 2);
  assert.equal(detail.partnerCount, 1);
  const auditOptions = { includeAudit: true };
  const auditedBatch = await getMasterImportBatch(db, reviewer, batchId, auditOptions);
  assert.deepEqual([auditedBatch.audit.matched, auditedBatch.audit.total, auditedBatch.audit.complete], [2, 2, true]);
  assert.deepEqual(auditedBatch.audit.lines.map(({ auditEventId, occurredAt, ...line }) => line), detail.rows);
  assert.ok(auditedBatch.audit.lines.every(line => /^[1-9][0-9]*$/.test(line.auditEventId) && line.occurredAt instanceof Date));
  assert.deepEqual(await exportMasterImportBatch(db, actor, batchId, auditOptions), { schemaVersion: 1, batch: auditedBatch });
  assert.equal(detail.productCount, 1);
  assert.deepEqual(detail.rows, [
    { collection: 'partners', row: 1, entityId: created[0].record.id, recordVersion: 1 },
    { collection: 'products', row: 1, entityId: 'MOTOR-01', recordVersion: 1 },
  ]);
  const initialComparison = await compareMasterImportBatch(db, reviewer, batchId);
  assert.deepEqual(initialComparison.counts, { unchanged: 2, revised: 0, missing: 0 });
  assert.deepEqual(initialComparison.lines, detail.rows.map(row => ({ ...row, currentVersion: 1, active: true, status: 'UNCHANGED' })));
  await withTransaction(db, client => reviseProduct(client, actor, 'MOTOR-01', { version: 1, active: false }));
  const revisedComparison = await compareMasterImportBatch(db, actor, batchId);
  assert.deepEqual(revisedComparison.counts, { unchanged: 1, revised: 1, missing: 0 });
  assert.deepEqual(revisedComparison.lines[1], { ...detail.rows[1], currentVersion: 2, active: false, status: 'REVISED' });
  const firstPage = await compareMasterImportBatch(db, reviewer, batchId, { limit: '1' });
  assert.deepEqual(firstPage, { ...revisedComparison, filters: { status: null, collection: null, active: null, limit: 1 },
    lines: [revisedComparison.lines[0]], filteredCount: '2', nextCursor: 1 });
  assert.deepEqual(await compareMasterImportBatch(db, reviewer, batchId, { limit: '1', cursor: String(firstPage.nextCursor) }),
    { ...firstPage, filters: { ...firstPage.filters, cursor: 1 }, lines: [revisedComparison.lines[1]], nextCursor: null });
  const productFilters = { status: 'REVISED', collection: 'products', active: 'false' };
  assert.deepEqual(await compareMasterImportBatch(db, reviewer, batchId, productFilters),
    { ...revisedComparison, filters: { ...productFilters, active: false, limit: 100 },
      lines: [revisedComparison.lines[1]], filteredCount: '1', nextCursor: null });
  assert.deepEqual((await compareMasterImportBatch(db, reviewer, batchId, { ...productFilters, active: 'true' })).lines, []);
  for (const [filters, code] of [[{ status: 'PENDING' }, 'STATUS'], [{ collection: 'orders' }, 'COLLECTION'],
    [{ active: 'yes' }, 'ACTIVITY'], [{ limit: '101' }, 'LIMIT'], [{ cursor: '3' }, 'CURSOR']]) {
    await assert.rejects(compareMasterImportBatch(db, reviewer, batchId, filters), { code: `INVALID_MASTER_IMPORT_COMPARISON_${code}` });
  }
  await withTransaction(db, client => createProduct(client, { ...actor, companyId: 'b' }, product('MOTOR-01')));
  await db.query("DELETE FROM erp_product WHERE company_id = 'a' AND sku = 'MOTOR-01'");
  const missingComparison = await compareMasterImportBatch(db, actor, batchId);
  assert.deepEqual(missingComparison.counts, { unchanged: 1, revised: 0, missing: 1 });
  assert.deepEqual(missingComparison.lines[1], { ...detail.rows[1], currentVersion: null, active: null, status: 'MISSING' });
  assert.deepEqual((await compareMasterImportBatch(db, reviewer, batchId, { status: 'MISSING', active: false })).lines, []);
  const foreignBranch = { ...reviewer, branchId: 'mg' };
  assert.deepEqual(await listMasterImportBatches(db, foreignBranch), { batches: [], truncated: false });
  for (const outsider of [foreignBranch, { ...reviewer, companyId: 'b' }]) {
    await assert.rejects(getMasterImportBatch(db, outsider, batchId), { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
    await assert.rejects(exportMasterImportBatch(db, outsider, batchId), { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
    await assert.rejects(compareMasterImportBatch(db, outsider, batchId), { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
    await assert.rejects(compareMasterImportBatch(db, outsider, batchId, productFilters), { code: 'MASTER_IMPORT_BATCH_NOT_FOUND' });
  }
  await assert.rejects(exportMasterImportBatch(db, { ...reviewer, role: 'warehouse' }, batchId), { code: 'MASTER_IMPORT_RECONCILIATION_DENIED' });
  await assert.rejects(compareMasterImportBatch(db, { ...reviewer, role: 'warehouse' }, batchId), { code: 'MASTER_IMPORT_RECONCILIATION_DENIED' });
  await assert.rejects(exportMasterImportBatch(db, reviewer, 'invalid'), { code: 'INVALID_MASTER_IMPORT_BATCH' });
  const payload = { decision: 'approve', reason: 'Conferência com fonte aprovada', evidenceReference: 'LISTA-REV-1' };
  await assert.rejects(withTransaction(db, client => reviewMasterImportBatch(client, { ...reviewer, id: actor.id }, batchId, payload)),
    { code: 'MASTER_IMPORT_RECONCILIATION_SEGREGATION' });
  const reviews = await Promise.allSettled([reviewer, { ...reviewer, id: 'controller-2' }].map(identity =>
    withTransaction(db, client => reviewMasterImportBatch(client, identity, batchId, payload))));
  const confirmed = reviews.find(result => result.status === 'fulfilled');
  assert.equal(confirmed.value.status, 'APPROVED');
  assert.equal(confirmed.value.evidenceReference, 'LISTA-REV-1');
  const dossier = await exportMasterImportBatch(db, reviewer, batchId);
  assert.deepEqual(dossier, { schemaVersion: 1, batch: confirmed.value });
  assert.deepEqual(dossier.batch.rows, detail.rows);
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'MASTER_IMPORT_RECONCILIATION_REVIEWED');
  const rejected = await withTransaction(db, client => applyMasterImport(client, actor, { products: [product('MOTOR-02')] }));
  await withTransaction(db, client => reviewMasterImportBatch(client, reviewer, rejected.batchId, { ...payload, decision: 'reject' }));
  await db.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by, created_at)
    SELECT pending.id, batch.company_id, batch.branch_id, batch.partner_count, batch.product_count, batch.lines, batch.created_by, '2099-04-04 23:59:59.999999+00'::timestamptz
      FROM erp_master_import_batch batch CROSS JOIN unnest($2::uuid[]) AS pending(id) WHERE batch.id = $1`,
  [batchId, Array.from({ length: 101 }, () => randomUUID())]);
  const all = await listMasterImportBatches(db, reviewer);
  assert.equal(all.batches.length, 100);
  assert.equal(all.truncated, true);
  assert.ok(all.batches.every(batch => batch.status === 'PENDING'));
  assert.deepEqual((await listMasterImportBatches(db, reviewer, { status: 'PENDING' })).batches, all.batches);
  const approvedByEvidence = await listMasterImportBatches(db, reviewer, { status: 'APPROVED', q: ' lista-rev ' });
  assert.deepEqual(approvedByEvidence.batches.map(batch => batch.id), [batchId]);
  assert.equal(approvedByEvidence.truncated, false);
  const registryProjection = ({ id, partnerCount, productCount, total, status, createdAt, reviewedAt }) =>
    ({ id, partnerCount, productCount, total, status, createdAt, reviewedAt });
  const pendingPage = await listMasterImportBatches(db, reviewer, { status: 'PENDING', limit: '100' });
  assert.equal(pendingPage.filteredCount, '101');
  assert.equal(pendingPage.nextCursor, pendingPage.batches.at(-1).id);
  const terminalSelection = { status: 'PENDING', limit: 100, cursor: pendingPage.nextCursor };
  const terminalPage = await listMasterImportBatches(db, reviewer, terminalSelection);
  assert.equal(terminalPage.filteredCount, '101');
  assert.equal(terminalPage.nextCursor, null);
  assert.equal(terminalPage.batches.length, 1);
  assert.ok(pendingPage.batches.every(batch => batch.id !== terminalPage.batches[0].id));
  assert.deepEqual(await exportMasterImportRegistry(db, reviewer, terminalSelection), {
    schemaVersion: 1, ...terminalPage, batches: terminalPage.batches.map(registryProjection),
    filters: { ...terminalSelection, searchApplied: false },
  });
  await assert.rejects(listMasterImportBatches(db, foreignBranch, terminalSelection), { code: 'INVALID_MASTER_IMPORT_BATCH_CURSOR' });
  await assert.rejects(listMasterImportBatches(null, reviewer, { limit: '101' }), { code: 'INVALID_MASTER_IMPORT_BATCH_LIMIT' });
  const importedDay = new Date(detail.createdAt).toISOString().slice(0, 10);
  const migrationFilters = { composition: 'MIXED', importedFrom: importedDay, importedTo: importedDay };
  const byImportDate = await listMasterImportBatches(db, reviewer, migrationFilters);
  assert.deepEqual(byImportDate, approvedByEvidence);
  assert.deepEqual(await exportMasterImportRegistry(db, reviewer, { ...migrationFilters, q: ' lista-rev ' }), {
    schemaVersion: 1, filters: { status: null, searchApplied: true, ...migrationFilters },
    batches: byImportDate.batches.map(registryProjection), truncated: false,
  });
  const reviewDay = new Date(dossier.batch.reviewedAt).toISOString().slice(0, 10);
  const reviewedSelection = { reviewedFrom: reviewDay, reviewedTo: reviewDay, status: 'APPROVED', limit: 1 };
  const reviewedPage = await listMasterImportBatches(db, reviewer, reviewedSelection);
  assert.deepEqual(reviewedPage, { ...approvedByEvidence, filteredCount: '1', nextCursor: null });
  assert.deepEqual(await exportMasterImportRegistry(db, reviewer, reviewedSelection), {
    schemaVersion: 1, ...reviewedPage, batches: reviewedPage.batches.map(registryProjection),
    filters: { ...reviewedSelection, searchApplied: false },
  });
  assert.deepEqual(await listMasterImportBatches(db, reviewer, { status: 'PENDING', reviewedTo: reviewDay }), { batches: [], truncated: false });
  assert.deepEqual(await listMasterImportBatches(db, foreignBranch, { reviewedFrom: reviewDay }), { batches: [], truncated: false });
  await assert.rejects(listMasterImportBatches(db, reviewer, { reviewedFrom: '2099-04-05', reviewedTo: '2099-04-04' }),
    { code: 'INVALID_MASTER_IMPORT_BATCH_REVIEW_DATE_RANGE' });
  assert.deepEqual(await listMasterImportBatches(db, reviewer, { composition: 'MIXED', importedTo: '2099-04-04', importedFrom: '2099-04-04' }), all);
  assert.deepEqual(await listMasterImportBatches(db, reviewer, { importedFrom: '2099-04-05' }), { batches: [], truncated: false });
  assert.deepEqual((await listMasterImportBatches(db, reviewer, { composition: 'PRODUCTS' })).batches.map(batch => batch.id), [rejected.batchId]);
  assert.deepEqual((await listMasterImportBatches(db, reviewer, { composition: 'PARTNERS' })).batches, []);
  assert.deepEqual((await listMasterImportBatches(db, foreignBranch, migrationFilters)).batches, []);
  await assert.rejects(listMasterImportBatches(db, reviewer, { importedFrom: '2099-04-05', importedTo: '2099-04-04' }),
    { code: 'INVALID_MASTER_IMPORT_BATCH_DATE_RANGE' });
  await assert.rejects(listMasterImportBatches(db, reviewer, { composition: 'ALL' }), { code: 'INVALID_MASTER_IMPORT_BATCH_COMPOSITION' });
  assert.deepEqual(await exportMasterImportRegistry(db, reviewer, { status: 'APPROVED', q: ' lista-rev ' }), {
    schemaVersion: 1, filters: { status: 'APPROVED', searchApplied: true },
    batches: approvedByEvidence.batches.map(registryProjection), truncated: false,
  });
  assert.deepEqual(await exportMasterImportRegistry(db, reviewer, { q: ' ' }), {
    schemaVersion: 1, filters: { status: null, searchApplied: false },
    batches: all.batches.map(registryProjection), truncated: true,
  });
  assert.deepEqual((await exportMasterImportRegistry(db, foreignBranch, { q: 'lista-rev' })).batches, []);
  await assert.rejects(exportMasterImportRegistry(db, reviewer, { q: 'x'.repeat(161) }), { code: 'INVALID_MASTER_IMPORT_BATCH_SEARCH' });
  await assert.rejects(exportMasterImportRegistry(db, { ...reviewer, role: 'warehouse' }), { code: 'MASTER_IMPORT_RECONCILIATION_DENIED' });
  const approvedById = await listMasterImportBatches(db, reviewer, { q: batchId.toUpperCase() });
  assert.deepEqual(approvedById, approvedByEvidence);
  assert.deepEqual(await listMasterImportBatches(db, reviewer, { status: 'PENDING', q: 'lista-rev' }), { batches: [], truncated: false });
  assert.deepEqual(await listMasterImportBatches(db, reviewer, { q: '%' }), { batches: [], truncated: false });
  assert.deepEqual(await listMasterImportBatches(db, foreignBranch, { q: batchId }), { batches: [], truncated: false });
  await assert.rejects(listMasterImportBatches(db, reviewer, { q: 'x'.repeat(161) }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT_BATCH_SEARCH' });
  for (const [status, id] of [['APPROVED', batchId], ['REJECTED', rejected.batchId]]) {
    const report = await listMasterImportBatches(db, reviewer, { status });
    assert.deepEqual(report.batches.map(batch => [batch.id, batch.status]), [[id, status]]);
    assert.equal(report.truncated, false);
    for (const outsider of [foreignBranch, { ...reviewer, companyId: 'b' }]) {
      assert.deepEqual(await listMasterImportBatches(db, outsider, { status }), { batches: [], truncated: false });
    }
  }
  await assert.rejects(listMasterImportBatches(db, reviewer, { status: '' }), { statusCode: 400, code: 'INVALID_MASTER_IMPORT_BATCH_STATUS' });
  const unsupportedBatch = randomUUID();
  await db.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    SELECT $2, company_id, branch_id, partner_count, product_count, lines, 'other-author'
    FROM erp_master_import_batch WHERE id = $1`, [batchId, unsupportedBatch]);
  const unverified = (await getMasterImportBatch(db, reviewer, unsupportedBatch, auditOptions)).audit;
  assert.deepEqual([unverified.matched, unverified.total, unverified.complete], [0, 2, false]);
  assert.ok(unverified.lines.every(line => line.auditEventId === null && line.occurredAt === null));
  await assert.rejects(withTransaction(db, client => reviewMasterImportBatch(client, reviewer, unsupportedBatch, payload)),
    { code: 'MASTER_IMPORT_AUDIT_MISMATCH' });
  await assert.rejects(listMasterImportBatches(db, { ...reviewer, role: 'warehouse' }, { status: 'APPROVED' }),
    { statusCode: 403, code: 'MASTER_IMPORT_RECONCILIATION_DENIED' });
  await assert.rejects(db.query('UPDATE erp_master_import_batch SET created_at = now() WHERE id = $1', [batchId]), /evidence is immutable/);
  await assert.rejects(db.query('DELETE FROM erp_master_import_review WHERE batch_id = $1', [batchId]), /evidence is immutable/);
});
