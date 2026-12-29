import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { registerReviewRoutes } from '../platform/review-routes.mjs';
import { transaction } from '../platform/store.mjs';
import { compareTaxRuleVersion, createTaxRule, exportTaxRules, listTaxRules, reviewTaxRule, simulateTaxRule } from './index.mjs';
import { createTaxCatalogPublication, exportTaxCatalogPublicationDossier, exportTaxCatalogPublications,
  listTaxCatalogPublications, reviewTaxCatalogPublication } from './publications.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const writer = { id: 'registra', companyId: 'a', role: 'tax_rule_maker' };
const reviewer = { id: 'revisa', companyId: 'a', role: 'tax_rule_checker' };
const scope = { country: 'BR', jurisdiction: 'BR-SP', capability: 'taxDetermination', operation: 'goods', regime: 'synthetic' };
const rule = { ...scope, ruleKey: 'REGRA-ENSAIO', effectiveFrom: '2026-04-01', effectiveUntil: '2026-05-01',
  sourceReference: 'Cenário inteiramente hipotético', rateBasisPoints: 5000 };
const simulation = { ...scope, taxDate: '2026-04-01', baseMinor: '1' };

test('valida escopo, entradas exatas e ambiente de homologação antes de consultar o banco', async () => {
  await assert.rejects(listTaxRules(null, { ...writer, role: 'requester' }), { code: 'TAX_RULE_ACCESS_DENIED' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, environment: 'production' }), { code: 'INVALID_TAX_RULE_INPUT' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, country: 'PT' }), { code: 'INVALID_TAX_RULE_JURISDICTION' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, rateBasisPoints: 0.5 }), { code: 'INVALID_TAX_RULE_RATE' });
  await assert.rejects(createTaxRule(null, writer, { ...rule, effectiveFrom: '2026-02-30' }), { code: 'INVALID_TAX_RULE_DATE' });
  await assert.rejects(simulateTaxRule(null, writer, randomUUID(), { ...simulation, baseMinor: 1 }), { code: 'INVALID_TAX_RULE_BASE' });
  await assert.rejects(simulateTaxRule(null, writer, randomUUID(), { ...simulation, environment: 'production' }), { code: 'INVALID_TAX_RULE_INPUT' });
  await assert.rejects(compareTaxRuleVersion(null, writer, randomUUID(), { baseMinor: '1\n' }), { code: 'INVALID_TAX_RULE_BASE' });
  for (const baselineVersion of ['', '0', '1\n', '1e2', '2147483648', ['1', '2']]) {
    await assert.rejects(compareTaxRuleVersion(null, writer, randomUUID(), { baselineVersion }), { code: 'INVALID_TAX_RULE_BASELINE_VERSION' });
  }
  await assert.rejects(compareTaxRuleVersion(null, { ...writer, role: 'requester' }, randomUUID()), { code: 'TAX_RULE_ACCESS_DENIED' });
});

test('seleciona versões aprovadas explicitamente e produz rastreio exato sem gravar efeitos fiscais', { skip: !testUrl }, async t => {
  const schema = `erp_tax_rule_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      '../regulatory/024-regulatory-changes.sql', './025-tax-rule-versions.sql', './094-tax-catalog-publications.sql']) {
      await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'), ('a','mg','Minas Gerais','BR-MG'), ('b','sp','São Paulo','BR-SP')");
  });
  const create = (input = rule) => transaction(db, client => createTaxRule(client, writer, input));
  const review = (who, id, decision) => transaction(db,
    client => reviewTaxRule(client, who, id, { decision, reason: 'Cenário revisado para homologação' }));
  const race = await Promise.allSettled([create(), create()]);
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'TAX_RULE_PENDING_VERSION');
  const v1 = race.find(result => result.status === 'fulfilled').value;
  assert.equal(v1.version, 1);
  assert.equal(v1.sourceKind, 'synthetic');
  assert.equal(v1.environment, 'sandbox');
  await assert.rejects(simulateTaxRule(db, writer, v1.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  await assert.rejects(review({ ...reviewer, id: writer.id }, v1.id, 'approve'), { code: 'TAX_RULE_SEGREGATION_REQUIRED' });
  await assert.rejects(review({ ...reviewer, companyId: 'b' }, v1.id, 'approve'), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  const approved = await review(reviewer, v1.id, 'approve');
  assert.equal(approved.status, 'APPROVED');
  await assert.rejects(review(reviewer, v1.id, 'reject'), { code: 'TAX_RULE_ALREADY_REVIEWED' });

  const trace = await simulateTaxRule(db, reviewer, v1.id, simulation);
  assert.deepEqual(trace.output, { baseMinor: '1', rateBasisPoints: 5000, synthetic: true, taxMinor: '1' });
  assert.equal(trace.ruleVersionId, v1.id);
  assert.equal(trace.simulation, true);
  assert.deepEqual(trace.rule.source, { kind: 'synthetic', reference: rule.sourceReference });
  assert.equal(trace.context.environment, 'sandbox');
  assert.equal(trace.rule.review.approvedBy, reviewer.id);
  await assert.rejects(simulateTaxRule(db, writer, v1.id, { ...simulation, taxDate: rule.effectiveUntil }), { code: 'LOCALIZATION_MISSING' });
  await assert.rejects(simulateTaxRule(db, writer, v1.id, { ...simulation, jurisdiction: 'BR-MG' }), { code: 'LOCALIZATION_MISSING' });
  await assert.rejects(simulateTaxRule(db, { ...writer, companyId: 'b' }, v1.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  await assert.rejects(create({ ...rule, operation: 'other' }), { code: 'IMMUTABLE_TAX_RULE_SCOPE' });

  const v2 = await create({ ...rule, rateBasisPoints: 10000 });
  await review(reviewer, v2.id, 'approve');
  const baseMinor = '999999999999999999999999999999';
  assert.equal((await simulateTaxRule(db, writer, v2.id, { ...simulation, baseMinor })).output.taxMinor, baseMinor);
  assert.deepEqual((await simulateTaxRule(db, reviewer, v1.id, simulation)).output, trace.output);
  const v3 = await create({ ...rule, rateBasisPoints: 1 });
  await review(reviewer, v3.id, 'reject');
  await assert.rejects(simulateTaxRule(db, writer, v3.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  assert.equal((await listTaxRules(db, { ...writer, companyId: 'b' })).rules.length, 0);
  assert.equal((await listTaxRules(db, writer, { ruleKey: rule.ruleKey })).rules.length, 3);
  const registry = await listTaxRules(db, writer, { ruleKey: rule.ruleKey });
  const cursor = registry.rules[0].id;
  const page = await listTaxRules(db, writer, { ruleKey: rule.ruleKey, cursor });
  assert.equal(page.rules.length, 2);
  assert.deepEqual(await exportTaxRules(db, writer, { ruleKey: rule.ruleKey, cursor: cursor.toUpperCase() }), {
    schemaVersion: 1, filters: { ruleKey: rule.ruleKey, cursor }, ...page,
  });
  const approvedFilters = { ruleKey: rule.ruleKey, status: 'APPROVED' };
  const approvedPage = await listTaxRules(db, writer, approvedFilters);
  assert.deepEqual(approvedPage.rules, registry.rules.filter(row => row.status === 'APPROVED'));
  assert.equal(approvedPage.rules.length, 2);
  const approvedCursor = approvedPage.rules[0].id;
  assert.deepEqual(await exportTaxRules(db, writer, { ...approvedFilters, cursor: approvedCursor.toUpperCase() }), {
    schemaVersion: 1, filters: { ...approvedFilters, cursor: approvedCursor }, rules: approvedPage.rules.slice(1), nextCursor: null,
  });
  assert.deepEqual((await listTaxRules(db, writer, { ...approvedFilters, status: 'PENDING' })).rules, []);
  assert.deepEqual((await listTaxRules(db, { ...writer, companyId: 'b' }, approvedFilters)).rules, []);
  await assert.rejects(listTaxRules(db, writer, { status: 'invalid' }), { code: 'TAX_RULE_INVALID_STATUS' });
  assert.deepEqual((await exportTaxRules(db, { ...writer, companyId: 'b' }, { ruleKey: rule.ruleKey })).rules, []);
  await assert.rejects(exportTaxRules(db, { ...writer, role: 'requester' }), { code: 'TAX_RULE_ACCESS_DENIED' });
  await assert.rejects(exportTaxRules(db, writer, { cursor: 'invalid' }), { code: 'INVALID_CURSOR' });
  await t.test('compara versão pendente com a última aprovação anterior, inclusive em vigências consecutivas', async () => {
    const first = await compareTaxRuleVersion(db, reviewer, v1.id);
    assert.equal(first.baseline, null);
    assert.equal(first.validityRelation, null);
    assert.equal(first.impact, null);
    const overlap = await compareTaxRuleVersion(db, reviewer, v2.id, { baseMinor: '1' });
    assert.equal(overlap.baseline.id, v1.id);
    assert.equal(overlap.validityRelation, 'OVERLAP');
    assert.equal(overlap.impact.differenceMinor, '0');
    const pending = await create({ ...rule, sourceReference: 'Variação no cenário', effectiveFrom: '2026-05-01',
      effectiveUntil: null, rateBasisPoints: 0 });
    const comparison = await compareTaxRuleVersion(db, reviewer, pending.id.toUpperCase(), { baseMinor });
    assert.equal(comparison.version.status, 'PENDING');
    assert.equal(comparison.baseline.id, v2.id);
    assert.equal(comparison.validityRelation, 'CONTIGUOUS_AFTER');
    assert.deepEqual(comparison.changes, ['rateBasisPoints', 'effectiveFrom', 'effectiveUntil', 'sourceReference']);
    assert.deepEqual(comparison.impact, { baseMinor, currentTaxMinor: '0', previousTaxMinor: baseMinor, differenceMinor: `-${baseMinor}` });
    const selected = await compareTaxRuleVersion(db, reviewer, pending.id, { baseMinor: '1001', baselineVersion: String(v1.version) });
    assert.equal(selected.baseline.id, v1.id);
    assert.deepEqual(selected.impact, { baseMinor: '1001', currentTaxMinor: '0', previousTaxMinor: '501', differenceMinor: '-501' });
    await assert.rejects(compareTaxRuleVersion(db, reviewer, pending.id, { baselineVersion: String(v3.version) }),
      { code: 'TAX_RULE_BASELINE_NOT_FOUND' });
    await assert.rejects(compareTaxRuleVersion(db, reviewer, pending.id, { baselineVersion: String(pending.version) }),
      { code: 'TAX_RULE_BASELINE_NOT_FOUND' });
    await assert.rejects(compareTaxRuleVersion(db, reviewer, v1.id, { baselineVersion: String(v2.version) }),
      { code: 'TAX_RULE_BASELINE_NOT_FOUND' });
    await assert.rejects(compareTaxRuleVersion(db, { ...reviewer, companyId: 'b' }, pending.id), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
    await assert.rejects(simulateTaxRule(db, reviewer, pending.id, simulation), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
  });
  await t.test('preserva evidências de publicação sintética e confirma somente após revisão independente', async () => {
    const publishingWriter = { ...writer, branchId: 'sp' };
    const publishingReviewer = { ...reviewer, branchId: 'sp' };
    const changeId = randomUUID();
    await db.query(`INSERT INTO erp_regulatory_change
      (id,company_id,branch_id,title,jurisdiction,effective_date,source_url,impact,status,created_by)
      VALUES ($1,'a','sp','Mudança de teste','BR-SP','2026-04-01','https://example.invalid/reference','Teste','APPROVED','regulator')`, [changeId]);
    const draft = { ruleVersionId: v1.id, regulatoryChangeId: changeId, reference: 'PUB-01', evidenceReference: 'QA-01', reason: 'Ensaiar a versão aprovada' };
    const submit = (actor = publishingWriter, input = draft) => transaction(db, client => createTaxCatalogPublication(client, actor, input));
    const decide = (id, decision = 'confirm', actor = publishingReviewer) => transaction(db,
      client => reviewTaxCatalogPublication(client, actor, id, { decision, reason: 'Conferência do ensaio' }));
    await assert.rejects(submit(publishingReviewer), { code: 'TAX_CATALOG_PUBLICATION_DENIED' });
    await assert.rejects(submit(publishingWriter, { ...draft, environment: 'production' }), { code: 'INVALID_TAX_CATALOG_PUBLICATION' });
    await assert.rejects(submit(publishingWriter, { ...draft, ruleVersionId: v3.id }), { code: 'TAX_CATALOG_RULE_NOT_ELIGIBLE' });
    await assert.rejects(submit({ ...publishingWriter, companyId: 'b' }), { code: 'TAX_RULE_VERSION_NOT_FOUND' });
    await assert.rejects(submit({ ...publishingWriter, branchId: 'mg' }), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
    const proposals = await Promise.allSettled([submit(), submit(publishingWriter, { ...draft, reference: 'PUB-02' })]);
    const [proposal] = proposals.filter(result => result.status === 'fulfilled').map(result => result.value);
    assert.equal(proposals.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(proposals.find(result => result.status === 'rejected').reason.code, 'TAX_CATALOG_PUBLICATION_CONFLICT');
    assert.equal(proposal.regulatoryChangeId, changeId);
    assert.equal(proposal.status, 'PENDING');
    assert.equal(proposal.environment, 'sandbox');
    const actionQuery = { ruleVersionId: v1.id, reviewAction: '1' };
    const reviewCases = [
      [publishingReviewer, { allowed: true, blocker: null }],
      [publishingWriter, { allowed: false, blocker: 'TAX_CATALOG_PUBLICATION_DENIED' }],
      [{ ...publishingReviewer, id: publishingWriter.id }, { allowed: false, blocker: 'TAX_CATALOG_PUBLICATION_SEGREGATION' }],
    ];
    for (const [actor, expected] of reviewCases) {
      const queue = await listTaxCatalogPublications(db, actor, actionQuery);
      assert.deepEqual(queue.publications[0].reviewAction, expected);
      assert.deepEqual(await exportTaxCatalogPublications(db, actor, actionQuery), { schemaVersion: 1, filters: actionQuery, ...queue });
      const dossier = await exportTaxCatalogPublicationDossier(db, actor, proposal.id, actionQuery);
      assert.deepEqual(dossier.publication, queue.publications[0]);
    }
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { reviewAction: '0' }),
      { code: 'INVALID_TAX_CATALOG_PUBLICATION_REVIEW_ACTION' });
    await assert.rejects(decide(proposal.id, 'confirm', { ...publishingReviewer, id: writer.id }), { code: 'TAX_CATALOG_PUBLICATION_SEGREGATION' });
    await assert.rejects(decide(proposal.id, 'confirm', { ...publishingReviewer, branchId: 'mg' }), { code: 'TAX_CATALOG_PUBLICATION_NOT_FOUND' });
    assert.equal((await decide(proposal.id, 'reject')).status, 'REJECTED');
    assert.deepEqual((await listTaxCatalogPublications(db, publishingReviewer, actionQuery)).publications[0].reviewAction,
      { allowed: false, blocker: 'TAX_CATALOG_PUBLICATION_ALREADY_REVIEWED' });
    const retry = await submit(publishingWriter, { ...draft, reference: 'PUB-03' });
    const decisions = await Promise.allSettled([decide(retry.id), decide(retry.id)]);
    assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'TAX_CATALOG_PUBLICATION_ALREADY_REVIEWED');
    const registry = await listTaxCatalogPublications(db, publishingReviewer, { ruleVersionId: v1.id });
    const { publications } = registry;
    assert.deepEqual(publications.map(record => record.status), ['CONFIRMED', 'REJECTED']);
    assert.equal(publications[0].sourceReference, rule.sourceReference);
    assert.deepEqual(await listTaxCatalogPublications(db, { ...publishingReviewer, branchId: 'mg' }), { publications: [], truncated: false });
    assert.deepEqual(await exportTaxCatalogPublications(db, publishingReviewer, { ruleVersionId: v1.id.toUpperCase() }), {
      schemaVersion: 1, filters: { ruleVersionId: v1.id }, ...registry,
    });
    for (const actor of [{ ...publishingReviewer, branchId: 'mg' }, { ...publishingReviewer, companyId: 'b' }]) {
      assert.deepEqual(await exportTaxCatalogPublications(db, actor), {
        schemaVersion: 1, filters: { ruleVersionId: null }, publications: [], truncated: false,
      });
    }
    await assert.rejects(exportTaxCatalogPublications(db, { ...publishingReviewer, role: 'requester' }), { code: 'TAX_CATALOG_PUBLICATION_DENIED' });
    await assert.rejects(exportTaxCatalogPublications(db, publishingReviewer, { ruleVersionId: 'invalid' }), { code: 'INVALID_TAX_CATALOG_PUBLICATION' });
    await assert.rejects(exportTaxCatalogPublications(db, publishingReviewer, { status: 'INVALID' }), { code: 'TAX_CATALOG_PUBLICATION_INVALID_STATUS' });
    await db.query(`INSERT INTO erp_tax_catalog_publication (id, company_id, branch_id, rule_version_id, reference,
      evidence_reference, reason, status, created_by, created_at, reviewed_by, reviewed_at, review_reason)
      SELECT gen_random_uuid(), $1, $2, $3, 'PUB-HIST-' || i, 'EVIDÊNCIA', 'Cenário de teste', 'REJECTED', 'maker',
        $4::timestamptz + interval '1 minute', 'checker', $4::timestamptz + interval '2 minutes', 'Decisão de teste'
      FROM generate_series(1, 101) i`, [publishingWriter.companyId, publishingWriter.branchId, v1.id, retry.createdAt]);
    const confirmedSelection = { ruleVersionId: v1.id.toUpperCase(), status: 'CONFIRMED' };
    const pageSelection = { ruleVersionId: v1.id, status: 'REJECTED' };
    const first = await listTaxCatalogPublications(db, publishingReviewer, pageSelection);
    assert.equal(first.publications.length, 100);
    assert.equal(first.truncated, true);
    assert.equal(first.nextCursor, first.publications[99].id);
    const nextSelection = { ...pageSelection, cursor: first.nextCursor.toUpperCase() };
    const nextPage = await listTaxCatalogPublications(db, publishingReviewer, nextSelection);
    assert.equal(nextPage.publications.length, 2);
    const all = [...first.publications, ...nextPage.publications];
    assert.equal(new Set(all.map(row => row.id)).size, 102);
    assert.equal(all[101].id, proposal.id);
    assert.ok(all.slice(0, 101).every((row, index) => index === 0 || all[index - 1].id > row.id));
    assert.deepEqual(await exportTaxCatalogPublications(db, publishingReviewer, nextSelection), {
      schemaVersion: 1, filters: { ...pageSelection, cursor: first.nextCursor }, ...nextPage,
    });
    assert.deepEqual(await listTaxCatalogPublications(db, { ...publishingReviewer, branchId: 'mg' }, nextSelection),
      { publications: [], truncated: false });
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { cursor: 'invalid' }), { code: 'INVALID_TAX_CATALOG_PUBLICATION' });
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { limit: '101' }), { code: 'TAX_CATALOG_PUBLICATION_INVALID_LIMIT' });
    const confirmed = await listTaxCatalogPublications(db, publishingReviewer, confirmedSelection);
    assert.deepEqual(confirmed, { publications: [publications[0]], truncated: false });
    assert.deepEqual(await exportTaxCatalogPublications(db, publishingReviewer, confirmedSelection), {
      schemaVersion: 1, filters: { ruleVersionId: v1.id, status: 'CONFIRMED' }, ...confirmed,
    });
    const publicationSearch = { reference: ' pub-03 ', regulatoryChangeId: changeId.toUpperCase() };
    assert.deepEqual(await listTaxCatalogPublications(db, publishingReviewer, publicationSearch), confirmed);
    assert.deepEqual(await exportTaxCatalogPublications(db, publishingReviewer, publicationSearch), {
      schemaVersion: 1, filters: { ruleVersionId: null, reference: 'pub-03', regulatoryChangeId: changeId }, ...confirmed,
    });
    assert.deepEqual(await listTaxCatalogPublications(db, publishingReviewer, { reference: '%' }), { publications: [], truncated: false });
    const dossier = await exportTaxCatalogPublicationDossier(db, publishingReviewer, retry.id.toUpperCase());
    assert.deepEqual(dossier.publication, publications[0]);
    assert.equal(dossier.linkedRegulatoryChange.id, changeId);
    assert.equal(dossier.linkedRegulatoryChange.jurisdiction, publications[0].jurisdiction);
    await assert.rejects(exportTaxCatalogPublicationDossier(db, { ...publishingReviewer, branchId: 'mg' }, retry.id),
      { code: 'TAX_CATALOG_PUBLICATION_NOT_FOUND' });
    assert.deepEqual(await listTaxCatalogPublications(db, publishingReviewer, { ...confirmedSelection, status: 'PENDING' }),
      { publications: [], truncated: false });
    assert.deepEqual(await listTaxCatalogPublications(db, { ...publishingReviewer, branchId: 'mg' }, confirmedSelection),
      { publications: [], truncated: false });
    const historicalChangeId = randomUUID();
    await db.query(`INSERT INTO erp_regulatory_change
      (id, company_id, branch_id, title, jurisdiction, effective_date, source_url, impact, status, created_by, created_at)
      VALUES ($1, 'a', 'sp', 'Ativação de teste', 'BR-SP', '2020-01-01', 'https://example.invalid/reference',
        'Teste', 'ACTIVATION_RECORDED', 'regulator', '2019-12-31T00:00:00Z')`, [historicalChangeId]);
    await db.query(`INSERT INTO erp_regulatory_change_event
      (change_id, action, previous_status, next_status, actor_id, reason, evidence_reference, occurred_at)
      VALUES ($1, 'approve', 'IN_REVIEW', 'APPROVED', 'regulator', 'Revisão de teste', null, '2019-12-31T23:59:59Z'),
        ($1, 'record_activation', 'APPROVED', 'ACTIVATION_RECORDED', 'releaser', 'Ativação de teste', 'EVIDÊNCIA', '2020-01-02T00:00:00Z')`,
    [historicalChangeId]);
    await db.query(`INSERT INTO erp_tax_catalog_publication (id, company_id, branch_id, rule_version_id, reference,
      evidence_reference, reason, status, created_by, created_at, reviewed_by, reviewed_at, review_reason, regulatory_change_id)
      SELECT gen_random_uuid(), $1, $2, $3, 'PUB-UTC-' || staged.code, 'EVIDÊNCIA', 'Cenário de teste', 'REJECTED', 'maker',
        '2020-01-01T00:00:00Z', 'checker', staged.reviewed_at, 'Decisão de teste', $4
      FROM (VALUES ('ANTES', '2020-01-01T23:59:59.999999Z'::timestamptz), ('INICIO', '2020-01-02T00:00:00Z'),
        ('FIM', '2020-01-02T23:59:59.999999Z'), ('DEPOIS', '2020-01-03T00:00:00Z')) staged(code, reviewed_at)`,
    [publishingWriter.companyId, publishingWriter.branchId, v1.id, historicalChangeId]);
    const reviewedDay = { ruleVersionId: v1.id, reference: 'PUB-UTC-', reviewedFrom: '2020-01-02', reviewedTo: '2020-01-02', limit: 1 };
    const reviewedFirst = await listTaxCatalogPublications(db, publishingReviewer, reviewedDay);
    const reviewedNextSelection = { ...reviewedDay, cursor: reviewedFirst.nextCursor };
    const reviewedNext = await listTaxCatalogPublications(db, publishingReviewer, reviewedNextSelection);
    assert.deepEqual([...reviewedFirst.publications, ...reviewedNext.publications].map(row => row.reference).sort(), ['PUB-UTC-FIM', 'PUB-UTC-INICIO']);
    assert.equal(reviewedNext.truncated, false);
    assert.deepEqual(await exportTaxCatalogPublications(db, publishingReviewer, reviewedNextSelection),
      { schemaVersion: 1, filters: reviewedNextSelection, ...reviewedNext });
    const { publications: unavailableReviews } = await listTaxCatalogPublications(db, publishingReviewer, {
      ...reviewedDay, asOf: '2020-01-01', status: 'PENDING',
    });
    assert.deepEqual(unavailableReviews, []);
    assert.deepEqual(await listTaxCatalogPublications(db, publishingReviewer, { ...reviewedDay, asOf: '2020-01-02' }), reviewedFirst);
    const beforeReview = { asOf: '2020-01-01' };
    const historicalQueue = await listTaxCatalogPublications(db, publishingReviewer, { ...beforeReview, reference: 'PUB-UTC-INICIO' });
    const [historicalPublication] = historicalQueue.publications;
    const historicalDossier = await exportTaxCatalogPublicationDossier(db, publishingReviewer, historicalPublication.id, beforeReview);
    assert.equal(historicalDossier.asOf, beforeReview.asOf);
    assert.deepEqual(historicalDossier.publication, historicalPublication);
    assert.equal(historicalPublication.status, 'PENDING');
    assert.deepEqual([historicalPublication.reviewedBy, historicalPublication.reviewedAt, historicalPublication.reviewReason], [null, null, null]);
    assert.equal(historicalDossier.linkedRegulatoryChange.status, 'APPROVED');
    const summarySelection = { ...beforeReview, reference: 'PUB-UTC-', summary: '1', limit: 1 };
    const summaryPage = await listTaxCatalogPublications(db, publishingReviewer, summarySelection);
    assert.equal(summaryPage.publications.length, 1);
    assert.ok(summaryPage.nextCursor);
    assert.deepEqual(summaryPage.summary, { total: '4', pending: '3', confirmed: '0', rejected: '1' });
    const summaryNext = { ...summarySelection, cursor: summaryPage.nextCursor };
    assert.deepEqual((await exportTaxCatalogPublications(db, publishingReviewer, summaryNext)).summary, summaryPage.summary);
    assert.deepEqual((await listTaxCatalogPublications(db, publishingReviewer, { ...summarySelection, status: 'PENDING' })).summary,
      { total: '3', pending: '3', confirmed: '0', rejected: '0' });
    assert.deepEqual(await listTaxCatalogPublications(db, publishingReviewer, { ...summarySelection, status: 'CONFIRMED' }),
      { publications: [], truncated: false, summary: { total: '0', pending: '0', confirmed: '0', rejected: '0' } });
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { summary: 'true' }),
      { code: 'TAX_CATALOG_PUBLICATION_INVALID_SUMMARY' });
    const app = Fastify();
    t.after(() => app.close());
    registerReviewRoutes(app, db, { requireActor: () => publishingReviewer });
    const actionReport = await app.inject({
      method: 'GET',
      url: `/api/tax-rules/publications?asOf=${beforeReview.asOf}&reference=PUB-UTC-INICIO&reviewAction=1`,
    });
    assert.equal(actionReport.statusCode, 200, actionReport.payload);
    assert.equal(actionReport.headers['cache-control'], 'private, no-store');
    const [publicationWithAction] = actionReport.json().publications;
    assert.equal(publicationWithAction.id, historicalPublication.id);
    assert.equal(publicationWithAction.status, 'PENDING');
    assert.deepEqual(publicationWithAction.reviewAction, { allowed: false, blocker: 'TAX_CATALOG_PUBLICATION_HISTORICAL_READ_ONLY' });
    const report = await app.inject({
      method: 'GET',
      url: `/api/tax-rules/publications/${historicalPublication.id}/export?asOf=${beforeReview.asOf}`,
    });
    assert.equal(report.statusCode, 200, report.payload);
    assert.equal(report.headers['cache-control'], 'private, no-store');
    assert.equal(report.headers['content-disposition'], 'attachment; filename="dossie-publicacao-tributaria-teste.json"');
    assert.deepEqual(report.json(), JSON.parse(JSON.stringify(historicalDossier)));
    const actionDossier = await exportTaxCatalogPublicationDossier(db, publishingReviewer, historicalPublication.id,
      { ...beforeReview, reviewAction: '1' });
    assert.deepEqual(JSON.parse(JSON.stringify(actionDossier.publication)), publicationWithAction);
    const afterReview = await exportTaxCatalogPublicationDossier(db, publishingReviewer, historicalPublication.id, { asOf: '2020-01-02' });
    assert.equal(afterReview.publication.status, 'REJECTED');
    assert.equal(afterReview.publication.reviewedBy, 'checker');
    assert.equal(afterReview.linkedRegulatoryChange.status, 'ACTIVATION_RECORDED');
    await assert.rejects(exportTaxCatalogPublicationDossier(db, publishingReviewer, historicalPublication.id, { asOf: '2019-12-31' }),
      { code: 'TAX_CATALOG_PUBLICATION_NOT_FOUND' });
    await assert.rejects(exportTaxCatalogPublicationDossier(db, { ...publishingReviewer, branchId: 'mg' }, historicalPublication.id, beforeReview),
      { code: 'TAX_CATALOG_PUBLICATION_NOT_FOUND' });
    await assert.rejects(exportTaxCatalogPublicationDossier(db, publishingReviewer, historicalPublication.id, { asOf: '2020-02-30' }),
      { code: 'TAX_CATALOG_PUBLICATION_INVALID_CUTOFF' });
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { reviewedFrom: '2020-02-30' }),
      { code: 'TAX_CATALOG_PUBLICATION_INVALID_REVIEW_RANGE' });
    await assert.rejects(listTaxCatalogPublications(db, publishingReviewer, { reviewedFrom: '2020-01-03', reviewedTo: '2020-01-02' }),
      { code: 'TAX_CATALOG_PUBLICATION_INVALID_REVIEW_RANGE' });
    await assert.rejects(db.query('UPDATE erp_tax_catalog_publication SET evidence_reference = $1 WHERE id = $2', ['MUTATED', retry.id]), /append-only/);
    await assert.rejects(db.query('DELETE FROM erp_tax_catalog_publication WHERE id = $1', [retry.id]), /append-only/);
    assert.deepEqual((await simulateTaxRule(db, publishingReviewer, v1.id, simulation)).output, trace.output);
  });
  assert.equal((await db.query('SELECT 1 FROM erp_ledger_entry')).rowCount, 0);
  await assert.rejects(db.query('DELETE FROM erp_tax_rule_version WHERE id = $1', [v1.id]), /append-only/);
});
