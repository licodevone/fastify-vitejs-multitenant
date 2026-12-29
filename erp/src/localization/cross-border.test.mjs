import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { buildCrossBorderPreflight, listCrossBorderSources } from './cross-border.mjs';
import { compareCrossBorderEvidence, createCrossBorderEvidence, exportCrossBorderEvidence, exportCrossBorderEvidenceRegistry, getCrossBorderEvidence,
  listCrossBorderEvidence, reviewCrossBorderEvidence } from './cross-border-evidence.mjs';
import { transaction } from '../platform/store.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { companyId: 'company', branchId: 'br', role: 'controller' };
const payload = { sourceKind: 'sales', sourceId: randomUUID(), businessDate: '2026-12-19' };

test('conferência transfronteiriça valida perfil e entrada antes da leitura', async () => {
  const db = { query: () => assert.fail('consulta antes da validação') };
  await assert.rejects(listCrossBorderSources(db, { ...actor, role: 'sales' }), { code: 'CROSS_BORDER_ACCESS_DENIED' });
  for (const patch of [{ sourceKind: 'invoice' }, { sourceId: 'x' }, { businessDate: '2026-02-30' }, { country: 'PT' }]) {
    await assert.rejects(buildCrossBorderPreflight(db, actor, { ...payload, ...patch }), { code: 'INVALID_CROSS_BORDER_PREFLIGHT' });
  }
});

test('conferência BR e PT deriva os dois lados do documento no escopo da filial', { skip: !testUrl }, async t => {
  const schema = `erp_corridor_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../master-data/008-partner-tax-country.sql', './064-cross-border-evidence.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('company','Empresa'), ('foreign','Outra empresa');
    INSERT INTO erp_branch VALUES ('company','br','São Paulo','BR-SP'), ('company','pt','Lisboa','PT'),
      ('company','other','Outra filial','BR-MG'), ('foreign','br','Externa','BR-SP');
    INSERT INTO erp_accounting_policy VALUES ('company','America/Sao_Paulo');`);
  const portuguesePartner = randomUUID();
  const brazilianPartner = randomUUID();
  const foreignPartner = randomUUID();
  await db.query(`INSERT INTO erp_partner (id,company_id,name,tax_id,tax_country,kind) VALUES
    ($1,'company','Parceiro português','500000050','PT','both'),
    ($2,'company','Parceiro brasileiro','11222333000181','BR','both'),
    ($3,'foreign','Parceiro externo','500000050','PT','both')`, [portuguesePartner, brazilianPartner, foreignPartner]);
  const baseline = { currency: 'EUR', totalMinor: '9007199254740995', status: 'CONFIRMED',
    timeline: [{ action: 'create', occurredAt: '2026-12-20T01:00:00Z' }] };
  const saleSnapshot = { ...baseline, customerPartner: { id: portuguesePartner, version: 1 } };
  const docOther = randomUUID();
  const docForeign = randomUUID();
  const wrongPartner = randomUUID();
  await db.query(`INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES
    ($1,'company','br',$2), ($3,'company','other',$2), ($4,'foreign','br',$5), ($6,'company','br',$5)`,
  [payload.sourceId, saleSnapshot, docOther, docForeign, { ...baseline, customerPartner: { id: foreignPartner, version: 1 } }, wrongPartner]);
  const purchaseId = randomUUID();
  await db.query(`INSERT INTO erp_purchase (id,company_id,branch_id,snapshot) VALUES ($1,'company','pt',$2)`, [
    purchaseId, { ...baseline, status: 'APPROVED', supplierPartner: { id: brazilianPartner, version: 1 } },
  ]);

  const listed = await listCrossBorderSources(db, actor);
  assert.deepEqual(listed, { truncated: false, sources: [{ sourceId: payload.sourceId, sourceKind: 'sales', status: 'CONFIRMED',
    currency: 'EUR', partnerName: 'Parceiro português', partnerCountry: 'PT' }] });
  const checked = await buildCrossBorderPreflight(db, actor, payload);
  assert.equal(checked.ready, true);
  assert.equal(checked.source.totalMinor, '9007199254740995');
  assert.deepEqual(checked.endpoints, { origin: { country: 'BR', jurisdiction: 'BR-SP', timeZone: 'America/Sao_Paulo' },
    destination: { country: 'PT', jurisdiction: 'PT', timeZone: 'Europe/Lisbon' } });
  assert.equal('taxId' in checked.partner, false);
  assert.deepEqual((await buildCrossBorderPreflight(db, actor, { ...payload, businessDate: '2026-12-18' })).issues, [{ code: 'DATE_BEFORE_SOURCE' }]);
  const portugal = await buildCrossBorderPreflight(db, { ...actor, branchId: 'pt' }, {
    sourceKind: 'purchase', sourceId: purchaseId, businessDate: '2026-12-20',
  });
  assert.equal(portugal.ready, true);
  assert.equal(portugal.endpoints.origin.country, 'BR');
  assert.equal(portugal.endpoints.destination.country, 'PT');
  assert.equal(portugal.endpoints.destination.timeZone, 'Europe/Lisbon');
  for (const sourceId of [docOther, docForeign]) {
    await assert.rejects(buildCrossBorderPreflight(db, actor, { ...payload, sourceId }), { code: 'CROSS_BORDER_SOURCE_NOT_FOUND' });
  }
  const inaccessiblePartner = await buildCrossBorderPreflight(db, actor, { ...payload, sourceId: wrongPartner });
  assert.equal(inaccessiblePartner.partner, null);
  assert.ok(inaccessiblePartner.issues.some(issue => issue.code === 'PARTNER_UNAVAILABLE'));

  await t.test('preserva evidência imutável, revisão independente e exportação estável', async evidenceTest => {
    const creator = { ...actor, id: 'creator' };
    const reviewer = { ...actor, id: 'reviewer', role: 'accounting_manager' };
    const draft = input => transaction(db, client => createCrossBorderEvidence(client, creator, { ...input, reason: 'Ensaio BR–PT' }));
    const review = (reviewActor, id, decision) => transaction(db, client => reviewCrossBorderEvidence(
      client, reviewActor, id, { decision, reason: 'Conferência concluída' },
    ));
    const reviewOptions = async (actor, id) => (await compareCrossBorderEvidence(db, actor, id, { reviewActions: '1' })).reviewActions;
    const option = (blocker = null) => ({ allowed: blocker === null, blocker });

    const record = await draft(payload);
    assert.equal(record.status, 'DRAFT');
    assert.equal(record.snapshot.source.totalMinor, '9007199254740995');
    assert.deepEqual(await compareCrossBorderEvidence(db, reviewer, record.id), {
      schemaVersion: 1, evidenceId: record.id, reviewStatus: 'DRAFT', capturedReady: true, comparisonStatus: 'MATCHED',
      currentReady: true, currentIssues: [], changedSections: [], canApprove: true,
    });
    assert.equal((await compareCrossBorderEvidence(db, creator, record.id)).canApprove, false);
    assert.equal((await compareCrossBorderEvidence(db, { ...reviewer, id: creator.id }, record.id)).canApprove, false);
    assert.deepEqual(await reviewOptions(reviewer, record.id), { approve: option(), return: option() });
    const roleBlocked = option('CROSS_BORDER_EVIDENCE_ACCESS_DENIED');
    assert.deepEqual(await reviewOptions(creator, record.id), { approve: roleBlocked, return: roleBlocked });
    const authorBlocked = option('CROSS_BORDER_EVIDENCE_SEGREGATION');
    assert.deepEqual(await reviewOptions({ ...reviewer, id: creator.id }, record.id), { approve: authorBlocked, return: authorBlocked });
    await assert.rejects(compareCrossBorderEvidence(db, reviewer, record.id, { reviewActions: '0' }),
      { code: 'INVALID_CROSS_BORDER_EVIDENCE_REVIEW_ACTIONS' });
    await assert.rejects(compareCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, record.id),
      { code: 'CROSS_BORDER_EVIDENCE_NOT_FOUND' });
    await assert.rejects(compareCrossBorderEvidence(db, { ...reviewer, role: 'warehouse' }, record.id),
      { code: 'CROSS_BORDER_EVIDENCE_ACCESS_DENIED' });
    await assert.rejects(exportCrossBorderEvidence(db, reviewer, record.id), { code: 'CROSS_BORDER_EVIDENCE_NOT_REVIEWED' });
    await assert.rejects(review({ ...reviewer, id: creator.id }, record.id, 'approve'), { code: 'CROSS_BORDER_EVIDENCE_SEGREGATION' });
    await assert.rejects(review({ ...reviewer, branchId: 'other' }, record.id, 'approve'), { code: 'CROSS_BORDER_EVIDENCE_NOT_FOUND' });
    const emptyRegistry = { records: [], truncated: false, summary: [] };
    assert.deepEqual(await listCrossBorderEvidence(db, { ...creator, branchId: 'other' }), emptyRegistry);
    assert.equal((await getCrossBorderEvidence(db, reviewer, record.id)).status, 'DRAFT');
    await assert.rejects(db.query("UPDATE erp_cross_border_evidence SET reason = 'alteração direta' WHERE id = $1", [record.id]), { code: 'P0001' });

    const decisions = await Promise.allSettled([review(reviewer, record.id, 'approve'), review(reviewer, record.id, 'approve')]);
    assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED');
    const exported = await exportCrossBorderEvidence(db, creator, record.id);
    assert.equal(exported.kind, 'INTERNAL_BR_PT_REVIEW_EVIDENCE');
    assert.equal(exported.formatVersion, 1);
    assert.equal(exported.record.status, 'APPROVED');
    const reviewed = option('CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED');
    assert.deepEqual(await reviewOptions(reviewer, record.id), { approve: reviewed, return: reviewed });
    await assert.rejects(db.query('DELETE FROM erp_cross_border_evidence_review WHERE evidence_id = $1', [record.id]), { code: 'P0001' });

    const incomplete = await draft({ ...payload, businessDate: '2026-12-18' });
    assert.deepEqual(await reviewOptions(reviewer, incomplete.id), { approve: option('CROSS_BORDER_EVIDENCE_NOT_READY'), return: option() });
    await assert.rejects(review(reviewer, incomplete.id, 'approve'), { code: 'CROSS_BORDER_EVIDENCE_NOT_READY' });
    assert.equal((await review(reviewer, incomplete.id, 'return')).status, 'RETURNED');
    const stale = await draft(payload);
    await db.query('UPDATE erp_partner SET version = 2 WHERE id = $1', [portuguesePartner]);
    const comparison = await compareCrossBorderEvidence(db, reviewer, stale.id);
    assert.deepEqual(comparison, {
      schemaVersion: 1, evidenceId: stale.id, reviewStatus: 'DRAFT', capturedReady: true, comparisonStatus: 'CHANGED',
      currentReady: false, currentIssues: ['PARTNER_VERSION_CHANGED'], changedSections: ['PARTNER', 'CHECKS'], canApprove: false,
    });
    assert.ok(!JSON.stringify(comparison).includes('Parceiro português'));
    assert.deepEqual(await reviewOptions(reviewer, stale.id), { approve: option('CROSS_BORDER_EVIDENCE_STALE'), return: option() });
    await db.query(`UPDATE erp_sales_order SET snapshot = jsonb_set(snapshot, '{totalMinor}', to_jsonb($2::numeric))
      WHERE id = $1`, [payload.sourceId, '9007199254740996']);
    const detailed = await compareCrossBorderEvidence(db, reviewer, stale.id, { details: true });
    assert.deepEqual(detailed.detail, {
      changes: [{ section: 'SOURCE', field: 'totalMinor', before: '9007199254740995', after: '9007199254740996' },
        { section: 'PARTNER', field: 'version', before: 1, after: 2 }],
      addedIssues: ['PARTNER_VERSION_CHANGED'], removedIssues: [],
    });
    assert.deepEqual(detailed.changedSections, ['SOURCE', 'PARTNER', 'CHECKS']);
    await db.query(`UPDATE erp_sales_order SET snapshot = jsonb_set(snapshot, '{totalMinor}', to_jsonb($2::numeric))
      WHERE id = $1`, [payload.sourceId, '9007199254740995']);
    await assert.rejects(review(reviewer, stale.id, 'approve'), { code: 'CROSS_BORDER_EVIDENCE_STALE' });
    assert.deepEqual(await exportCrossBorderEvidence(db, creator, record.id), exported);
    await db.query('UPDATE erp_partner SET version = 1 WHERE id = $1', [portuguesePartner]);
    await db.query(`INSERT INTO erp_cross_border_evidence
      (id, company_id, branch_id, snapshot, created_by, created_at, reason)
      SELECT gen_random_uuid(), $1, $2, $3, $4,
        date_trunc('second', statement_timestamp()) + interval '1 day' + (position / 2) * interval '1 microsecond',
        'Carga sintética para confirmar o limite da consulta'
      FROM generate_series(1, 101) AS fixture(position)`, [creator.companyId, creator.branchId, record.snapshot, creator.id]);
    const unfiltered = await listCrossBorderEvidence(db, reviewer);
    assert.equal(unfiltered.truncated, true);
    assert.ok(!unfiltered.records.some(row => row.id === record.id));
    const approvedSummary = [{ status: 'APPROVED', ready: true, count: '1' }];
    const returnedSummary = [{ status: 'RETURNED', ready: false, count: '1' }];
    assert.deepEqual(unfiltered.summary, [...approvedSummary, { status: 'DRAFT', ready: true, count: '102' }, ...returnedSummary]);
    assert.deepEqual(await listCrossBorderEvidence(db, reviewer, { status: 'APPROVED' }),
      { records: [exported.record], truncated: false, summary: approvedSummary });
    const exactEvidence = { evidenceId: record.id.toUpperCase(), readiness: 'READY' };
    const exactRegistry = await listCrossBorderEvidence(db, reviewer, exactEvidence);
    assert.deepEqual(exactRegistry, { records: [exported.record], truncated: false, summary: approvedSummary });
    const corridor = { status: 'APPROVED', partnerId: record.snapshot.partner.id.toUpperCase(),
      originCountry: record.snapshot.endpoints.origin.country, destinationCountry: record.snapshot.endpoints.destination.country, limit: '1' };
    const corridorPage = await listCrossBorderEvidence(db, reviewer, corridor);
    assert.deepEqual(corridorPage, { ...exactRegistry, nextCursor: null });
    const corridorExport = await exportCrossBorderEvidenceRegistry(db, reviewer, corridor);
    assert.deepEqual(corridorExport.filters, { ...corridor, partnerId: record.snapshot.partner.id, limit: 1 });
    assert.deepEqual(corridorExport.summary, approvedSummary);
    const { currency, totalMinor } = record.snapshot.source;
    const capturedAmounts = await listCrossBorderEvidence(db, reviewer, { ...corridor, currency });
    assert.deepEqual(capturedAmounts.amountSummary, [{ currency, captureCount: '1', valuedCount: '1', capturedTotalMinor: totalMinor }]);
    assert.deepEqual((await exportCrossBorderEvidenceRegistry(db, reviewer, { ...corridor, currency })).amountSummary, capturedAmounts.amountSummary);
    assert.deepEqual((await listCrossBorderEvidence(db, reviewer, { ...corridor, currency: 'USD' })).amountSummary, []);
    const exactAmountSelection = { currency, minCapturedMinor: totalMinor, maxCapturedMinor: totalMinor, limit: '1' };
    const amountPage = await listCrossBorderEvidence(db, reviewer, exactAmountSelection);
    assert.equal(amountPage.records.length, 1);
    assert.equal(amountPage.records[0].snapshot.source.totalMinor, totalMinor);
    assert.ok(amountPage.nextCursor);
    const amountNext = { ...exactAmountSelection, cursor: amountPage.nextCursor };
    const nextAmountPage = await listCrossBorderEvidence(db, reviewer, amountNext);
    const amountFile = await exportCrossBorderEvidenceRegistry(db, reviewer, amountNext);
    assert.notEqual(nextAmountPage.records[0].id, amountPage.records[0].id);
    assert.deepEqual(amountFile.filters, { status: null, ...amountNext, limit: 1 });
    assert.deepEqual(amountFile.summary, amountPage.summary);
    assert.deepEqual(amountFile.amountSummary, amountPage.amountSummary);
    assert.deepEqual(amountFile.records, nextAmountPage.records.map(({ id, status, createdAt, reviewedAt }) =>
      ({ id, status, createdAt, reviewedAt })));
    const below = (BigInt(totalMinor) - 1n).toString();
    const above = (BigInt(totalMinor) + 1n).toString();
    for (const bounds of [{ maxCapturedMinor: below }, { minCapturedMinor: above }]) {
      const excluded = await listCrossBorderEvidence(db, reviewer, { ...corridor, ...bounds });
      assert.deepEqual(excluded.records, []);
      assert.deepEqual(excluded.amountSummary, []);
    }
    assert.deepEqual((await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, exactAmountSelection)).records, []);
    for (const bounds of [{ minCapturedMinor: '01' }, { maxCapturedMinor: '2\n' }, { minCapturedMinor: above, maxCapturedMinor: totalMinor }]) {
      await assert.rejects(listCrossBorderEvidence(null, reviewer, bounds), { code: 'INVALID_CROSS_BORDER_EVIDENCE_AMOUNT_RANGE' });
    }
    await assert.rejects(listCrossBorderEvidence(null, reviewer, { currency: 'BRL\n' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_CURRENCY' });
    assert.deepEqual((await listCrossBorderEvidence(db, reviewer, { ...corridor, originCountry: corridor.destinationCountry })).records, []);
    assert.deepEqual((await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, corridor)).records, []);
    await assert.rejects(listCrossBorderEvidence(null, reviewer, { destinationCountry: 'PT\n' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_COUNTRY' });
    assert.deepEqual(await listCrossBorderEvidence(db, reviewer, { ...exactEvidence, readiness: 'INCOMPLETE' }), emptyRegistry);
    assert.deepEqual(await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, exactEvidence), emptyRegistry);
    await assert.rejects(listCrossBorderEvidence(db, reviewer, { readiness: 'UNKNOWN' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_READINESS' });
    await assert.rejects(listCrossBorderEvidence(db, reviewer, { evidenceId: 'unknown' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_ID' });
    const returned = await listCrossBorderEvidence(db, reviewer, { status: 'RETURNED' });
    assert.deepEqual(returned.records.map(row => row.id), [incomplete.id]);
    assert.equal(returned.truncated, false);
    const drafts = await listCrossBorderEvidence(db, reviewer, { status: 'DRAFT' });
    assert.equal(drafts.records.length, 100);
    assert.equal(drafts.truncated, true);
    assert.ok(drafts.records.every(row => row.status === 'DRAFT'));
    assert.deepEqual(await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, { status: 'APPROVED' }),
      emptyRegistry);
    await assert.rejects(listCrossBorderEvidence(db, reviewer, { status: 'PENDING' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_STATUS' });
    await assert.rejects(listCrossBorderEvidence(db, { ...reviewer, role: 'warehouse' }, { status: 'APPROVED' }),
      { code: 'CROSS_BORDER_EVIDENCE_ACCESS_DENIED' });
    const metadata = ({ id, status, createdAt, reviewedAt }) => ({ id, status, createdAt, reviewedAt });
    const expectedIssues = [{ code: 'DATE_BEFORE_SOURCE', count: '1' }];
    const issuesFirst = await listCrossBorderEvidence(db, reviewer, { summarizeIssues: '1', limit: '1' });
    assert.ok(issuesFirst.records[0].snapshot.ready);
    assert.deepEqual(issuesFirst.issueSummary, expectedIssues);
    const issuesPage = await listCrossBorderEvidence(db, reviewer, { summarizeIssues: '1', limit: '1', cursor: issuesFirst.nextCursor });
    assert.deepEqual(issuesPage.issueSummary, expectedIssues);
    const withAmounts = await listCrossBorderEvidence(db, reviewer, { limit: '1', summarizeAmounts: '1' });
    const nextAmounts = await exportCrossBorderEvidenceRegistry(db, reviewer, { limit: '1', summarizeAmounts: '1', cursor: withAmounts.nextCursor });
    assert.deepEqual(nextAmounts.amountSummary, withAmounts.amountSummary);
    assert.equal(nextAmounts.filters.summarizeAmounts, '1');
    assert.ok(withAmounts.amountSummary.some(row => BigInt(row.captureCount) > 1n));
    const issueSelection = { issueCode: 'DATE_BEFORE_SOURCE', limit: '1' };
    const byIssue = await listCrossBorderEvidence(db, reviewer, issueSelection);
    assert.deepEqual(byIssue.records.map(row => row.id), [incomplete.id]);
    assert.deepEqual(byIssue.issueSummary, expectedIssues);
    assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, reviewer, issueSelection), {
      schemaVersion: 1, filters: { status: null, ...issueSelection, limit: 1 }, ...byIssue, records: byIssue.records.map(metadata),
    });
    assert.deepEqual((await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, issueSelection)).issueSummary, []);
    assert.deepEqual((await listCrossBorderEvidence(db, reviewer, { ...issueSelection, readiness: 'READY' })).records, []);
    await assert.rejects(listCrossBorderEvidence(null, reviewer, { issueCode: 'DATE_BEFORE_SOURCE\n' }),
      { code: 'INVALID_CROSS_BORDER_EVIDENCE_ISSUE' });
    await assert.rejects(listCrossBorderEvidence(null, reviewer, { summarizeIssues: '0' }),
      { code: 'INVALID_CROSS_BORDER_EVIDENCE_ISSUE_SUMMARY' });
    const sourceSelection = { sourceKind: payload.sourceKind, sourceId: payload.sourceId.toUpperCase(),
      businessFrom: incomplete.snapshot.businessDate, businessTo: incomplete.snapshot.businessDate };
    const matchingSource = await listCrossBorderEvidence(db, reviewer, sourceSelection);
    assert.deepEqual(matchingSource, { records: [await getCrossBorderEvidence(db, reviewer, incomplete.id)], truncated: false,
      summary: returnedSummary });
    assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, reviewer, sourceSelection), {
      schemaVersion: 1, filters: { status: null, ...sourceSelection, sourceId: payload.sourceId }, records: matchingSource.records.map(metadata),
      truncated: false, summary: returnedSummary,
    });
    assert.deepEqual(await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, sourceSelection), emptyRegistry);
    assert.deepEqual(await listCrossBorderEvidence(db, reviewer, { ...sourceSelection, sourceKind: 'purchase' }), emptyRegistry);
    await assert.rejects(listCrossBorderEvidence(db, reviewer, { businessFrom: '2027-01-01', businessTo: '2026-12-31' }),
      { code: 'INVALID_CROSS_BORDER_EVIDENCE_DATE_RANGE' });
    assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, reviewer, { status: 'APPROVED' }), {
      schemaVersion: 1, filters: { status: 'APPROVED' }, records: [metadata(exported.record)], truncated: false, summary: approvedSummary,
    });
    assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, reviewer), {
      schemaVersion: 1, filters: { status: null }, records: unfiltered.records.map(metadata), truncated: true, summary: unfiltered.summary,
    });
    await evidenceTest.test('pagina por criação e UUID, exporta a página e preserva o resumo integral', async () => {
      const pageSelection = { status: 'DRAFT', readiness: 'READY', limit: '1' };
      const first = await listCrossBorderEvidence(db, reviewer, pageSelection);
      assert.deepEqual(first.records, drafts.records.slice(0, 1));
      assert.match(first.nextCursor, /\.000050Z\|/);
      const nextSelection = { ...pageSelection, cursor: first.nextCursor };
      const second = await listCrossBorderEvidence(db, reviewer, nextSelection);
      assert.deepEqual(second.records, drafts.records.slice(1, 2));
      assert.match(second.nextCursor, /\.000050Z\|/);
      assert.deepEqual(second.summary, first.summary);
      assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, reviewer, nextSelection), {
        schemaVersion: 1, filters: { ...nextSelection, limit: 1 }, ...second, records: second.records.map(metadata),
      });
      const tail = await listCrossBorderEvidence(db, reviewer, { ...pageSelection, limit: '100', cursor: second.nextCursor });
      const ids = [...first.records, ...second.records, ...tail.records].map(row => row.id);
      assert.equal(ids.length, 102);
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(tail.nextCursor, null);
      assert.equal(tail.truncated, false);
      assert.deepEqual(tail.summary, first.summary);
      assert.deepEqual(await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, nextSelection),
        { ...emptyRegistry, nextCursor: null });
      await assert.rejects(listCrossBorderEvidence(db, reviewer, { limit: '101' }), { code: 'INVALID_CROSS_BORDER_EVIDENCE_LIMIT' });
      await assert.rejects(listCrossBorderEvidence(db, reviewer, { cursor: first.nextCursor.replace(/^\d{4}-\d{2}-\d{2}/, '2026-02-30') }),
        { code: 'INVALID_CROSS_BORDER_EVIDENCE_CURSOR' });
    });
    assert.deepEqual(await exportCrossBorderEvidenceRegistry(db, { ...reviewer, branchId: 'other' }, { status: 'APPROVED' }), {
      schemaVersion: 1, filters: { status: 'APPROVED' }, ...emptyRegistry,
    });
    await assert.rejects(exportCrossBorderEvidenceRegistry(db, reviewer, { status: 'PENDING' }),
      { code: 'INVALID_CROSS_BORDER_EVIDENCE_STATUS' });
    await assert.rejects(exportCrossBorderEvidenceRegistry(db, { ...reviewer, role: 'warehouse' }),
      { code: 'CROSS_BORDER_EVIDENCE_ACCESS_DENIED' });
    const unavailableOrigin = await draft({ ...payload, sourceId: wrongPartner });
    await db.query('DELETE FROM erp_sales_order WHERE id = $1', [wrongPartner]);
    assert.deepEqual(await compareCrossBorderEvidence(db, reviewer, unavailableOrigin.id), {
      schemaVersion: 1, evidenceId: unavailableOrigin.id, reviewStatus: 'DRAFT', capturedReady: false,
      comparisonStatus: 'SOURCE_UNAVAILABLE', currentReady: null, currentIssues: [], changedSections: [], canApprove: false,
    });
    assert.equal((await compareCrossBorderEvidence(db, reviewer, unavailableOrigin.id, { details: true })).detail, null);
    await evidenceTest.test('recorta a data UTC do parecer antes do cursor e dos totais', async () => {
      const { rows: fixtures } = await db.query(`WITH records AS (
        INSERT INTO erp_cross_border_evidence (id, company_id, branch_id, snapshot, created_by, created_at, reason)
        SELECT gen_random_uuid(), $1, $2, $3, $4, '2000-01-01 UTC'::timestamptz + ordinal * interval '1 second', 'Evidência sintética'
        FROM generate_series(1, 3) ordinal RETURNING id, created_at
      ) INSERT INTO erp_cross_border_evidence_review (evidence_id, status, reviewed_by, reviewed_at, reason)
        SELECT id, 'APPROVED', $5, '2000-01-02 UTC'::timestamptz + times.offset_age, 'Parecer sintético' FROM records
        JOIN (VALUES (1, interval '0 seconds'), (2, interval '23:59:59.999999'), (3, interval '1 day')) AS times(ordinal, offset_age)
          ON records.created_at = '2000-01-01 UTC'::timestamptz + times.ordinal * interval '1 second'
        RETURNING evidence_id::text AS id`, [creator.companyId, creator.branchId, record.snapshot, creator.id, reviewer.id]);
      const selection = { reviewedFrom: '2000-01-02', reviewedTo: '2000-01-02', limit: '1' };
      const { first, second, download } = await transaction(db, async client => {
        await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
        const first = await listCrossBorderEvidence(client, reviewer, selection);
        const page = { ...selection, cursor: first.nextCursor };
        const second = await listCrossBorderEvidence(client, reviewer, page);
        const download = await exportCrossBorderEvidenceRegistry(client, reviewer, page);
        return { first, second, download };
      });
      assert.equal(first.truncated, true);
      assert.equal(second.nextCursor, null);
      assert.equal(new Set([...first.records, ...second.records].map(row => row.id)).size, 2);
      assert.ok([...first.records, ...second.records].every(row => fixtures.some(({ id }) => id === row.id) && row.status === 'APPROVED'));
      assert.deepEqual(first.summary, [{ status: 'APPROVED', ready: true, count: '2' }]);
      assert.deepEqual(second.summary, first.summary);
      assert.deepEqual(download, { schemaVersion: 1, filters: { status: null, ...selection, limit: 1, cursor: first.nextCursor },
        ...second, records: second.records.map(metadata) });
      assert.deepEqual((await listCrossBorderEvidence(db, reviewer, { ...selection, status: 'DRAFT' })).records, []);
      assert.deepEqual((await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, selection)).records, []);
      await assert.rejects(listCrossBorderEvidence(null, reviewer, { reviewedFrom: '2000-01-03', reviewedTo: '2000-01-02' }),
        { code: 'INVALID_CROSS_BORDER_EVIDENCE_REVIEW_RANGE' });
      await assert.rejects(listCrossBorderEvidence(null, reviewer, { reviewedTo: '2000-02-30' }),
        { code: 'INVALID_CROSS_BORDER_EVIDENCE_REVIEW_RANGE' });
      const historicalSelection = { asOf: '2000-01-02', limit: '1', summarizeIssues: '1' };
      const historicalAmount = await listCrossBorderEvidence(db, reviewer, { ...historicalSelection, ...exactAmountSelection });
      assert.deepEqual(historicalAmount.summary, [{ status: 'APPROVED', ready: true, count: '2' }, { status: 'DRAFT', ready: true, count: '1' }]);
      assert.deepEqual(historicalAmount.amountSummary, [{ currency, captureCount: '3', valuedCount: '3', capturedTotalMinor: (3n * BigInt(totalMinor)).toString() }]);
      await transaction(db, async client => {
        await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
        const historical = await listCrossBorderEvidence(client, reviewer, historicalSelection);
        const draft = historical.records[0];
        assert.ok(fixtures.some(({ id }) => id === draft.id));
        assert.deepEqual([draft.status, draft.reviewedAt, draft.reviewedBy, draft.reviewReason], ['DRAFT', null, null, null]);
        const historicalDossier = await getCrossBorderEvidence(client, reviewer, draft.id, { asOf: historicalSelection.asOf });
        assert.deepEqual([historicalDossier.status, historicalDossier.reviewReason, historicalDossier.asOf], ['DRAFT', null, '2000-01-02']);
        assert.deepEqual(historicalDossier.snapshot, draft.snapshot);
        const historicalComparison = await compareCrossBorderEvidence(client, reviewer, draft.id,
          { asOf: '2000-01-02', details: true, reviewActions: '1' });
        assert.equal(historicalComparison.reviewStatus, 'DRAFT');
        assert.equal(historicalComparison.asOf, '2000-01-02');
        assert.equal(historicalComparison.sourceBasis, 'CURRENT');
        assert.equal(historicalComparison.canApprove, false);
        const historicalBlock = option('CROSS_BORDER_EVIDENCE_HISTORICAL_REVIEW');
        assert.deepEqual(historicalComparison.reviewActions, { approve: historicalBlock, return: historicalBlock });
        assert.equal((await compareCrossBorderEvidence(client, reviewer, draft.id, { asOf: '2000-01-03' })).reviewStatus, 'APPROVED');
        await assert.rejects(compareCrossBorderEvidence(client, reviewer, draft.id, { asOf: '1999-12-31' }),
          { code: 'CROSS_BORDER_EVIDENCE_NOT_FOUND' });
        await assert.rejects(compareCrossBorderEvidence(client, { ...reviewer, branchId: 'other' }, draft.id, { asOf: '2000-01-02' }),
          { code: 'CROSS_BORDER_EVIDENCE_NOT_FOUND' });
        await assert.rejects(exportCrossBorderEvidence(client, reviewer, draft.id, { asOf: '2000-01-02' }),
          { code: 'CROSS_BORDER_EVIDENCE_NOT_REVIEWED' });
        await assert.rejects(getCrossBorderEvidence(client, reviewer, draft.id, { asOf: '1999-12-31' }),
          { code: 'CROSS_BORDER_EVIDENCE_NOT_FOUND' });
        assert.deepEqual(historical.summary, [
          { status: 'APPROVED', ready: true, count: '2' },
          { status: 'DRAFT', ready: true, count: '1' },
        ]);
        assert.deepEqual(historical.issueSummary, []);
        const next = { ...historicalSelection, cursor: historical.nextCursor };
        const second = await listCrossBorderEvidence(client, reviewer, next);
        assert.equal(second.records[0].status, 'APPROVED');
        assert.deepEqual(second.summary, historical.summary);
        assert.deepEqual(await exportCrossBorderEvidenceRegistry(client, reviewer, next), {
          schemaVersion: 1, filters: { status: null, ...next, limit: 1 }, ...second, records: second.records.map(metadata),
        });
        assert.deepEqual((await listCrossBorderEvidence(client, reviewer, {
          ...historicalSelection, evidenceId: draft.id, reviewedFrom: '2000-01-02',
        })).records, []);
        const afterReview = await listCrossBorderEvidence(client, reviewer, { asOf: '2000-01-03', evidenceId: draft.id });
        assert.equal(afterReview.records[0].reviewReason, 'Parecer sintético');
        const dossierExport = await exportCrossBorderEvidence(client, reviewer, draft.id, { asOf: '2000-01-03' });
        assert.equal(dossierExport.record.asOf, '2000-01-03');
        assert.equal(dossierExport.record.reviewReason, 'Parecer sintético');
      });
      assert.deepEqual((await listCrossBorderEvidence(db, { ...reviewer, branchId: 'other' }, historicalSelection)).records, []);
      await assert.rejects(listCrossBorderEvidence(null, reviewer, { asOf: '2000-02-30' }),
        { code: 'INVALID_CROSS_BORDER_EVIDENCE_AS_OF' });
      await assert.rejects(compareCrossBorderEvidence(null, reviewer, fixtures[0].id, { asOf: '2000-02-30' }),
        { code: 'INVALID_CROSS_BORDER_EVIDENCE_AS_OF' });
    });
  });

  const saved = await db.query('SELECT snapshot, updated_at FROM erp_sales_order WHERE id = $1', [payload.sourceId]);
  await db.query('UPDATE erp_partner SET version = 2, active = false WHERE id = $1', [portuguesePartner]);
  const stale = await buildCrossBorderPreflight(db, actor, payload);
  assert.equal(stale.ready, false);
  assert.deepEqual(stale.issues.map(issue => issue.code), ['PARTNER_UNAVAILABLE', 'PARTNER_VERSION_CHANGED']);
  assert.deepEqual((await listCrossBorderSources(db, actor)).sources, []);
  assert.deepEqual((await db.query('SELECT snapshot, updated_at FROM erp_sales_order WHERE id = $1', [payload.sourceId])).rows, saved.rows);
});
