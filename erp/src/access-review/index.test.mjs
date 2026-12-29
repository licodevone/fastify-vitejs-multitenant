import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { compareAccessReview, compareAccessReviewCuts, createAccessReview, decideAccessReview, exportAccessReview, exportAccessReviewRegistry,
  listAccessGrants, listAccessReviews, readAccessReviewCoverage, readAccessReviewFollowUp, recordAccessRemovalEvidence,
  verifyAccessRemovalEvidence } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const requester = { id: 'horizonte-sp-access_review_requester', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'access_review_requester' };
const reviewer = { ...requester, id: 'horizonte-sp-access_review_reviewer', role: 'access_review_reviewer' };
const backup = { ...requester, id: 'horizonte-sp-risk_reviewer', role: 'risk_reviewer' };
const remote = { ...reviewer, branchId: 'horizonte-mg', id: 'horizonte-mg-access_review_reviewer' };

test('concessões consultadas têm escopo de filial e nenhuma identidade fora dela', async () => {
  assert.throws(() => listAccessGrants(null, { ...requester, role: 'approver' }), { code: 'ACCESS_REVIEW_DENIED' });
  const { grants } = listAccessGrants(null, requester);
  assert.ok(grants.length > 1);
  assert.ok(grants.every(grant => grant.personaId.startsWith('horizonte-sp-')));
  assert.deepEqual(grants.find(grant => grant.role === 'approver'),
    { personaId: 'horizonte-sp-approver', role: 'approver', approvalLimitMinor: 10_000_000 });
  assert.deepEqual(listAccessGrants(null, { ...remote, companyId: 'vertice' }).grants, []);
});

test('revisão preserva a concessão original, controla acesso e registra só uma decisão concorrente', { skip: !url }, async t => {
  const schema = `erp_access_review_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './041-access-review.sql', './209-access-removal-evidence.sql', './225-access-removal-verification.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('horizonte','Horizonte'), ('vertice','Vértice');
    INSERT INTO erp_branch VALUES ('horizonte','horizonte-sp','São Paulo','BR-SP'),
      ('horizonte','horizonte-mg','Minas Gerais','BR-MG'), ('vertice','vertice-pr','Paraná','BR-PR');`);

  const input = { personaId: 'horizonte-sp-approver', reference: 'PILOTO-ACESSO-01', reason: 'Revisão de limite' };
  const create = (actor, payload = input) => transaction(db, client => createAccessReview(client, actor, payload));
  const decide = (actor, id, decision = 'retain') => transaction(db, client => decideAccessReview(client, actor, id,
    { decision, reason: 'Justificativa da decisão' }));

  await assert.rejects(create(reviewer), { code: 'ACCESS_REVIEW_DENIED' });
  await assert.rejects(create(requester, { ...input, personaId: 'horizonte-mg-approver' }), { code: 'ACCESS_GRANT_NOT_FOUND' });
  await assert.rejects(create(requester, { ...input, grantRole: 'controller' }), { code: 'INVALID_ACCESS_REVIEW_INPUT' });
  const pending = await create(requester);
  assert.equal(pending.status, 'PENDING');
  const initialCoverage = await readAccessReviewCoverage(db, requester);
  assert.deepEqual(initialCoverage.totals, { withoutDecision: initialCoverage.coverage.length, matchingDecision: 0, changedGrant: 0, pending: 1 });
  assert.deepEqual(initialCoverage.coverage.find(row => row.grant.personaId === input.personaId), {
    grant: pending.grant, latestDecision: null, pendingReviewId: pending.id, changedFields: [],
  });
  assert.equal(pending.grant.approvalLimitMinor, 10_000_000);
  const dossier = review => ({ schemaVersion: 1, companyId: requester.companyId, branchId: requester.branchId, review });
  assert.deepEqual(await exportAccessReview(db, requester, pending.id.toUpperCase()), dossier(pending));
  await assert.rejects(exportAccessReview(db, { ...requester, role: 'approver' }, pending.id), { code: 'ACCESS_REVIEW_DENIED' });
  for (const actor of [remote, { ...reviewer, companyId: 'vertice' }]) {
    await assert.rejects(exportAccessReview(db, actor, pending.id), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  }
  for (const id of ['inválido', randomUUID()]) {
    await assert.rejects(exportAccessReview(db, reviewer, id), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  }
  await assert.rejects(create(requester, { ...input, reference: 'PILOTO-ACESSO-DUPLICADO' }), { code: 'ACCESS_REVIEW_CONFLICT' });
  assert.deepEqual(await listAccessReviews(db, remote), { reviews: [], truncated: false });
  await assert.rejects(decide(remote, pending.id), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(decide(requester, pending.id), { code: 'ACCESS_REVIEW_DENIED' });
  await assert.rejects(decide({ ...reviewer, id: requester.id }, pending.id), { code: 'ACCESS_REVIEW_SEGREGATION' });
  await assert.rejects(db.query('UPDATE erp_access_review SET grant_role = $1 WHERE id = $2', ['controller', pending.id]), { code: '23514' });
  const results = await Promise.allSettled([decide(reviewer, pending.id, 'remove'), decide(backup, pending.id, 'retain')]);
  const successful = results.filter(result => result.status === 'fulfilled');
  assert.equal(successful.length, 1);
  assert.equal(successful[0].value.status, 'REVIEWED');
  const reviewedExport = await exportAccessReview(db, reviewer, pending.id);
  assert.deepEqual(JSON.parse(JSON.stringify(reviewedExport)), JSON.parse(JSON.stringify(dossier(successful[0].value))));
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'ACCESS_REVIEW_ALREADY_DECIDED');
  const next = await create(requester, { ...input, reference: 'PILOTO-ACESSO-02', personaId: reviewer.id });
  await assert.rejects(decide(reviewer, next.id), { code: 'ACCESS_REVIEW_SEGREGATION' });
  assert.equal((await decide(backup, next.id, 'investigate')).decision, 'investigate');
  await assert.rejects(db.query('DELETE FROM erp_access_review WHERE id = $1', [pending.id]), { code: '23514' });
  assert.ok(listAccessGrants(null, requester).grants.some(grant => grant.personaId === input.personaId && grant.role === 'approver'));
  assert.equal((await listAccessReviews(db, reviewer)).reviews.length, 2);
  await db.query(`INSERT INTO erp_access_review (id, company_id, branch_id, persona_id, grant_role, reference, reason, created_by)
    SELECT id, $2, $3, 'perfil-' || position, 'approver', 'PENDENTE-' || position, 'Conferência do filtro', $4
    FROM unnest($1::uuid[]) WITH ORDINALITY AS fixture(id, position)`,
  [Array.from({ length: 101 }, () => randomUUID()), requester.companyId, requester.branchId, requester.id]);
  const all = await listAccessReviews(db, reviewer);
  assert.equal(all.reviews.length, 100);
  assert.equal(all.truncated, true);
  const firstRegistryPage = await listAccessReviews(db, reviewer, { limit: '50' });
  const secondRegistryPage = await listAccessReviews(db, reviewer, { limit: '50', cursor: firstRegistryPage.nextCursor });
  const lastRegistryPage = await listAccessReviews(db, reviewer, { limit: '50', cursor: secondRegistryPage.nextCursor });
  const reviewIds = [firstRegistryPage, secondRegistryPage, lastRegistryPage].flatMap(page => page.reviews.map(row => row.id));
  assert.equal(String(reviewIds.length), firstRegistryPage.total);
  assert.equal(new Set(reviewIds).size, reviewIds.length);
  assert.equal(secondRegistryPage.total, firstRegistryPage.total);
  assert.equal(lastRegistryPage.nextCursor, null);
  const registryExport = await exportAccessReviewRegistry(db, reviewer, { limit: '50', cursor: firstRegistryPage.nextCursor });
  assert.deepEqual(registryExport.reviews.map(row => row.id), secondRegistryPage.reviews.map(row => row.id));
  assert.equal(registryExport.nextCursor, secondRegistryPage.nextCursor);
  assert.doesNotMatch(JSON.stringify(registryExport), /personaId|createdBy|decisionReason/);
  await assert.rejects(listAccessReviews(db, remote, { cursor: firstRegistryPage.nextCursor }), { code: 'INVALID_ACCESS_REVIEW_PAGE_CURSOR' });
  assert.ok(!all.reviews.some(review => review.id === pending.id));
  const pendingPage = await listAccessReviews(db, requester, { status: 'PENDING' });
  assert.deepEqual(pendingPage, all);
  const reviewedPage = await listAccessReviews(db, reviewer, { status: 'REVIEWED' });
  assert.deepEqual(reviewedPage.reviews.map(review => review.id), [next.id, pending.id]);
  assert.equal(reviewedPage.truncated, false);
  const minimized = ({ id, status, decision, createdAt, decidedAt }) => ({ id, status, decision, createdAt, decidedAt });
  assert.deepEqual(await exportAccessReviewRegistry(db, reviewer, { status: 'REVIEWED' }),
    { schemaVersion: 1, filters: { status: 'REVIEWED' }, reviews: reviewedPage.reviews.map(minimized), truncated: false });
  assert.deepEqual(await exportAccessReviewRegistry(db, requester),
    { schemaVersion: 1, filters: { status: null }, reviews: all.reviews.map(minimized), truncated: true });
  const opened = next.createdAt.toISOString().slice(0, 10);
  const previousDay = new Date(next.createdAt.getTime() - 86_400_000).toISOString().slice(0, 10);
  const exact = { id: next.id.toUpperCase(), status: 'REVIEWED', decision: 'investigate', openedFrom: opened, openedTo: opened };
  assert.deepEqual(await listAccessReviews(db, reviewer, exact), { reviews: reviewedPage.reviews.slice(0, 1), truncated: false });
  assert.deepEqual(await exportAccessReviewRegistry(db, reviewer, exact), {
    schemaVersion: 1, filters: { ...exact, id: next.id }, reviews: [minimized(reviewedPage.reviews[0])], truncated: false,
  });
  const decided = reviewedPage.reviews[0].decidedAt.toISOString().slice(0, 10);
  const decisionDates = { decidedFrom: decided, decidedTo: decided, limit: '1' };
  const datePage = await listAccessReviews(db, reviewer, { ...exact, ...decisionDates });
  assert.deepEqual(datePage, { reviews: [reviewedPage.reviews[0]], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await exportAccessReviewRegistry(db, reviewer, { ...exact, ...decisionDates }), {
    schemaVersion: 1, filters: { ...exact, ...decisionDates, id: next.id, limit: 1 },
    ...datePage, reviews: datePage.reviews.map(minimized),
  });
  assert.deepEqual((await listAccessReviews(db, reviewer, { status: 'PENDING', ...decisionDates })).reviews, []);
  assert.deepEqual(await listAccessReviews(db, reviewer, { decision: 'investigate' }),
    { reviews: reviewedPage.reviews.slice(0, 1), truncated: false });
  assert.deepEqual(await listAccessReviews(db, reviewer, { ...exact, openedFrom: undefined, openedTo: previousDay }), { reviews: [], truncated: false });
  assert.deepEqual(await listAccessReviews(db, reviewer, { ...exact, status: 'PENDING' }), { reviews: [], truncated: false });
  assert.deepEqual(await listAccessReviews(db, remote, exact), { reviews: [], truncated: false });
  for (const [filters, code] of [
    [{ decision: 'INVALID' }, 'INVALID_ACCESS_REVIEW_DECISION_FILTER'],
    [{ id: 'incompleto' }, 'INVALID_ACCESS_REVIEW_ID_FILTER'],
    [{ id: `${next.id}\n` }, 'INVALID_ACCESS_REVIEW_ID_FILTER'],
    [{ openedFrom: opened, openedTo: previousDay }, 'INVALID_ACCESS_REVIEW_OPENED_WINDOW'],
    [{ openedFrom: '2025-02-29' }, 'INVALID_ACCESS_REVIEW_OPENED_WINDOW'],
    [{ decidedFrom: '2027-01-01', decidedTo: '2026-12-31' }, 'INVALID_ACCESS_REVIEW_DECIDED_WINDOW'],
  ]) {
    await assert.rejects(listAccessReviews(null, reviewer, filters), { code });
  }
  for (const actor of [remote, { ...reviewer, companyId: 'vertice' }]) {
    assert.deepEqual(await exportAccessReviewRegistry(db, actor, { status: 'REVIEWED' }),
      { schemaVersion: 1, filters: { status: 'REVIEWED' }, reviews: [], truncated: false });
  }
  await assert.rejects(exportAccessReviewRegistry(db, reviewer, { status: 'INVALID' }), { code: 'INVALID_ACCESS_REVIEW_STATUS' });
  await assert.rejects(exportAccessReviewRegistry(db, { ...reviewer, role: 'approver' }), { code: 'ACCESS_REVIEW_DENIED' });
  assert.deepEqual(await listAccessReviews(db, remote, { status: 'REVIEWED' }), { reviews: [], truncated: false });
  assert.deepEqual(await listAccessReviews(db, { ...reviewer, companyId: 'vertice' }, { status: 'PENDING' }), { reviews: [], truncated: false });
  await assert.rejects(listAccessReviews(db, reviewer, { status: 'INVALID' }), { code: 'INVALID_ACCESS_REVIEW_STATUS' });
  await assert.rejects(listAccessReviews(db, { ...requester, role: 'approver' }, { status: 'PENDING' }), { code: 'ACCESS_REVIEW_DENIED' });

  const matched = await compareAccessReview(db, reviewer, pending.id);
  assert.deepEqual(matched, {
    schemaVersion: 1, companyId: requester.companyId, branchId: requester.branchId, reviewId: pending.id,
    reviewStatus: 'REVIEWED', comparisonStatus: 'MATCHED', recordedGrant: pending.grant, currentGrant: pending.grant, changedFields: [],
  });
  const [changedId, unavailableId] = [randomUUID(), randomUUID()];
  await db.query(`INSERT INTO erp_access_review
    (id, company_id, branch_id, persona_id, grant_role, approval_limit_minor, reference, reason, created_by)
    VALUES ($1, $3, $4, $5, 'controller', NULL, 'PILOTO-ACESSO-ALTERADO', 'Concessão anterior', $6),
      ($2, $3, $4, 'horizonte-mg-approver', 'approver', 1000, 'PILOTO-ACESSO-INDISPONÍVEL', 'Concessão anterior', $6)`,
  [changedId, unavailableId, requester.companyId, requester.branchId, input.personaId, requester.id]);
  const changed = await compareAccessReview(db, requester, changedId);
  assert.equal(changed.comparisonStatus, 'CHANGED');
  assert.deepEqual(changed.changedFields, ['role', 'approvalLimitMinor']);
  assert.equal(changed.recordedGrant.role, 'controller');
  assert.deepEqual(changed.currentGrant, pending.grant);
  const withPending = await readAccessReviewCoverage(db, reviewer);
  const approved = successful[0].value;
  assert.deepEqual(withPending.coverage.find(row => row.grant.personaId === input.personaId), {
    grant: pending.grant, latestDecision: { reviewId: pending.id, decision: approved.decision, decidedAt: approved.decidedAt },
    pendingReviewId: changedId, changedFields: [],
  });
  assert.deepEqual(withPending.totals, { withoutDecision: withPending.coverage.length - 2, matchingDecision: 2, changedGrant: 0, pending: 1 });
  const pendingFollowUp = await readAccessReviewFollowUp(db, reviewer, { reason: 'PENDING_REVIEW', minimumAge: '0' });
  assert.equal(pendingFollowUp.summary.matching, 1);
  assert.equal(pendingFollowUp.summary.byReason.REVIEW_AGE, 2);
  assert.equal(pendingFollowUp.summary.byReason.WITHOUT_DECISION, withPending.coverage.length - 2);
  assert.equal(pendingFollowUp.entries[0].pendingReviewId, changedId);
  assert.equal(pendingFollowUp.entries[0].pendingAgeDays, 0);
  assert.ok(pendingFollowUp.entries[0].pendingOpenedAt instanceof Date);
  assert.ok(pendingFollowUp.entries[0].reasons.includes('REVIEW_AGE'));
  const pendingAgeOnly = await readAccessReviewFollowUp(db, reviewer, { minimumPendingAge: '0' });
  assert.equal(pendingAgeOnly.filters.minimumPendingAge, 0);
  assert.deepEqual(pendingAgeOnly.entries.map(row => row.pendingReviewId), [changedId]);
  const olderThanNew = await readAccessReviewFollowUp(db, reviewer, { reason: 'PENDING_REVIEW', minimumPendingAge: '1' });
  assert.deepEqual(olderThanNew.entries, []);
  assert.equal(olderThanNew.summary.byReason.PENDING_REVIEW, 1);
  const changedDecision = await decide(backup, changedId, 'investigate');
  const priorComparison = await compareAccessReview(db, reviewer, changedId, { includePrevious: '1' });
  assert.equal(priorComparison.decisionHistory.currentDecision, 'investigate');
  assert.equal(priorComparison.decisionHistory.previousDecision.reviewId, pending.id);
  assert.equal(priorComparison.decisionHistory.previousDecision.decision, approved.decision);
  assert.ok(Date.parse(priorComparison.decisionHistory.previousDecision.decidedAt) <= changedDecision.createdAt.getTime());
  assert.deepEqual((await compareAccessReview(db, reviewer, pending.id, { includePrevious: '1' })).decisionHistory,
    { currentDecision: approved.decision, previousDecision: null });
  await assert.rejects(compareAccessReview(null, reviewer, pending.id, { includePrevious: 'no' }),
    { code: 'INVALID_ACCESS_REVIEW_COMPARISON_HISTORY' });
  const coverage = await readAccessReviewCoverage(db, reviewer);
  assert.deepEqual(coverage.coverage.find(row => row.grant.personaId === input.personaId), {
    grant: pending.grant, latestDecision: { reviewId: changedId, decision: 'investigate', decidedAt: changedDecision.decidedAt },
    pendingReviewId: null, changedFields: ['role', 'approvalLimitMinor'],
  });
  assert.deepEqual(coverage.totals, { withoutDecision: coverage.coverage.length - 2, matchingDecision: 1, changedGrant: 1, pending: 0 });
  const investigate = await readAccessReviewFollowUp(db, reviewer, { reason: 'INVESTIGATION_RECOMMENDED' });
  assert.equal(investigate.filters.minimumAge, 90);
  assert.equal(investigate.summary.byReason.REVIEW_AGE, 0);
  assert.equal(investigate.summary.byReason.GRANT_CHANGED, 1);
  assert.deepEqual(investigate.entries.find(row => row.grant.personaId === input.personaId).reasons,
    ['INVESTIGATION_RECOMMENDED', 'GRANT_CHANGED']);
  assert.equal(investigate.entries[0].pendingAgeDays, null);
  const selectedRole = pending.grant.role;
  const selected = await readAccessReviewFollowUp(db, reviewer, { grantRole: selectedRole, latestDecision: 'investigate' });
  assert.deepEqual(selected.entries, investigate.entries.filter(row => row.grant.role === selectedRole));
  assert.ok(selected.entries.some(row => row.grant.personaId === input.personaId));
  assert.deepEqual(selected.summary, { ...investigate.summary, matching: selected.entries.length });
  assert.deepEqual(selected.filters, { minimumAge: 90, reason: null, grantRole: selectedRole, latestDecision: 'investigate' });
  const historicalRole = await readAccessReviewFollowUp(db, reviewer, { grantRole: 'controller', latestDecision: 'investigate' });
  assert.ok(!historicalRole.entries.some(row => row.grant.personaId === input.personaId));
  assert.deepEqual(historicalRole.summary.byReason, investigate.summary.byReason);
  const undecided = await readAccessReviewFollowUp(db, reviewer, { latestDecision: 'NONE' });
  assert.ok(undecided.entries.length > 0);
  assert.ok(undecided.entries.every(row => row.latestDecision === null));
  assert.equal(undecided.summary.matching, undecided.summary.byReason.WITHOUT_DECISION);
  const followUpPage = await readAccessReviewFollowUp(db, reviewer, { latestDecision: 'NONE', limit: '1' });
  assert.deepEqual(followUpPage.entries, undecided.entries.slice(0, 1));
  assert.deepEqual(followUpPage.summary, undecided.summary);
  assert.equal(followUpPage.nextCursor, followUpPage.entries[0].grant.personaId);
  const followUpNext = await readAccessReviewFollowUp(db, reviewer, { latestDecision: 'NONE', limit: '1', cursor: followUpPage.nextCursor });
  assert.deepEqual(followUpNext.entries, undecided.entries.slice(1, 2));
  assert.deepEqual(followUpNext.summary, undecided.summary);
  await assert.rejects(readAccessReviewFollowUp(db, reviewer, { latestDecision: 'investigate', cursor: followUpPage.nextCursor }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_CURSOR' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { limit: '101' }), { code: 'INVALID_ACCESS_FOLLOW_UP_LIMIT' });
  const agingId = randomUUID();
  await db.query(`INSERT INTO erp_access_review
    (id, company_id, branch_id, persona_id, grant_role, reference, reason, created_by, created_at)
    VALUES ($1, $2, $3, $4, 'controller', 'PILOTO-ACESSO-PENDENTE-ANTIGO', 'Revisão em aberto', $5, now() - interval '73 hours')`,
  [agingId, requester.companyId, requester.branchId, input.personaId, requester.id]);
  const aged = await readAccessReviewFollowUp(db, reviewer, { reason: 'INVESTIGATION_RECOMMENDED', minimumPendingAge: '3' });
  assert.deepEqual(aged.entries.map(row => [row.pendingReviewId, row.pendingAgeDays]), [[agingId, 3]]);
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, { minimumPendingAge: '3' })).entries, []);
  const remoteFollowUp = await readAccessReviewFollowUp(db, remote, { reason: 'INVESTIGATION_RECOMMENDED' });
  assert.equal(remoteFollowUp.summary.byReason.INVESTIGATION_RECOMMENDED, 0);
  assert.deepEqual(remoteFollowUp.entries, []);
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, { grantRole: selectedRole, latestDecision: 'investigate' })).entries, []);
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { minimumAge: '3651' }), { code: 'INVALID_ACCESS_FOLLOW_UP_AGE' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { minimumPendingAge: '3651' }), { code: 'INVALID_ACCESS_FOLLOW_UP_PENDING_AGE' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { reason: 'ANY' }), { code: 'INVALID_ACCESS_FOLLOW_UP_REASON' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { grantRole: 'UNKNOWN' }), { code: 'INVALID_ACCESS_FOLLOW_UP_GRANT_ROLE' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { latestDecision: 'UNKNOWN' }), { code: 'INVALID_ACCESS_FOLLOW_UP_LATEST_DECISION' });
  await assert.rejects(readAccessReviewFollowUp(null, { ...reviewer, role: 'controller' }), { code: 'ACCESS_REVIEW_DENIED' });
  const remoteCoverage = await readAccessReviewCoverage(db, remote);
  assert.deepEqual(remoteCoverage.totals, { withoutDecision: remoteCoverage.coverage.length, matchingDecision: 0, changedGrant: 0, pending: 0 });
  assert.ok(remoteCoverage.coverage.every(row => row.grant.personaId.startsWith('horizonte-mg-')));
  await assert.rejects(readAccessReviewCoverage(null, { ...reviewer, role: 'controller' }), { code: 'ACCESS_REVIEW_DENIED' });
  const unavailable = await compareAccessReview(db, reviewer, unavailableId);
  assert.equal(unavailable.comparisonStatus, 'UNAVAILABLE');
  assert.equal(unavailable.currentGrant, null);
  await assert.rejects(compareAccessReview(db, remote, unavailableId), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(compareAccessReview(db, { ...reviewer, role: 'controller' }, changedId), { code: 'ACCESS_REVIEW_DENIED' });

  const roleOnlyGrant = listAccessGrants(null, reviewer).grants.find(grant =>
    grant.role !== 'controller' && grant.approvalLimitMinor === null && ![reviewer.id, requester.id].includes(grant.personaId));
  await db.query(`INSERT INTO erp_access_review
    (id, company_id, branch_id, persona_id, grant_role, reference, reason, created_by, decision, decision_reason, decided_by, decided_at)
    VALUES ($1, $2, $3, $4, 'controller', 'PILOTO-ACESSO-PAPEL', 'Concessão anterior', $5, 'retain', 'Parecer histórico', $6, now())`,
  [randomUUID(), requester.companyId, requester.branchId, roleOnlyGrant.personaId, requester.id, reviewer.id]);

  const approvalLimitChanges = await readAccessReviewFollowUp(db, reviewer, { changedField: 'approvalLimitMinor', limit: '1' });
  assert.equal(approvalLimitChanges.filters.changedField, 'approvalLimitMinor');
  assert.deepEqual(approvalLimitChanges.entries.map(row => row.grant.personaId), [input.personaId]);
  assert.deepEqual(approvalLimitChanges.summary.byChangedField, { role: 2, approvalLimitMinor: 1 });
  assert.equal(approvalLimitChanges.nextCursor, null);

  const roleChanges = await readAccessReviewFollowUp(db, reviewer, { changedField: 'role', limit: '1' });
  assert.equal(roleChanges.summary.matching, 2);
  assert.equal(roleChanges.nextCursor, input.personaId);
  const roleChangesNext = await readAccessReviewFollowUp(db, reviewer, { changedField: 'role', limit: '1', cursor: roleChanges.nextCursor });
  assert.deepEqual(roleChangesNext.entries.map(row => row.grant.personaId), [roleOnlyGrant.personaId]);
  assert.deepEqual(roleChangesNext.summary, roleChanges.summary);
  const remoteChanges = await readAccessReviewFollowUp(db, remote, { changedField: 'role' });
  assert.deepEqual(remoteChanges.entries, []);
  assert.deepEqual(remoteChanges.summary.byChangedField, { role: 0, approvalLimitMinor: 0 });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { changedField: 'UNKNOWN' }), { code: 'INVALID_ACCESS_FOLLOW_UP_CHANGED_FIELD' });

  const initialRemovals = await listAccessReviews(db, reviewer, { removalEvidence: 'ALL', limit: '1' });
  const removal = await create(requester, { ...input, personaId: requester.id, reference: 'DESLIGAMENTO-SOLICITANTE' });
  const evidenceInput = { reference: 'IAM-EXT-123' };
  const record = (actor, id, payload = evidenceInput) =>
    transaction(db, client => recordAccessRemovalEvidence(client, actor, id, payload));
  await assert.rejects(record(requester, removal.id), { code: 'ACCESS_REMOVAL_RECOMMENDATION_REQUIRED' });
  await decide(reviewer, removal.id, 'remove');
  const evidenceSelection = id => ({ id, evidenceAction: '1' });
  const evidenceAction = async (actor, id) => (await listAccessReviews(db, actor, evidenceSelection(id))).reviews[0]?.evidenceAction;
  assert.deepEqual(await evidenceAction(requester, removal.id), { allowed: false, blocker: 'ACCESS_REMOVAL_SEGREGATION' });
  await assert.rejects(record(requester, removal.id), { code: 'ACCESS_REMOVAL_SEGREGATION' });
  const withdrawal = await create(requester, { ...input, personaId: backup.id, reference: 'DESLIGAMENTO-EXTERNO' });
  await decide(reviewer, withdrawal.id, 'remove');
  const allowedEvidenceAction = { allowed: true, blocker: null };
  assert.deepEqual(await evidenceAction(requester, withdrawal.id), allowedEvidenceAction);
  assert.deepEqual(await evidenceAction(reviewer, withdrawal.id), { allowed: false, blocker: 'ACCESS_REVIEW_DENIED' });
  assert.equal(await evidenceAction(remote, withdrawal.id), undefined);
  assert.equal((await listAccessReviews(db, requester, { id: withdrawal.id })).reviews[0].evidenceAction, undefined);
  const beforeEvidenceDossier = await exportAccessReview(db, requester, withdrawal.id, { evidenceAction: '1' });
  assert.deepEqual(beforeEvidenceDossier.evidenceAction, allowedEvidenceAction);
  await assert.rejects(listAccessReviews(null, requester, { evidenceAction: '0' }), { code: 'INVALID_ACCESS_REMOVAL_EVIDENCE_ACTION' });
  await assert.rejects(record(reviewer, withdrawal.id), { code: 'ACCESS_REVIEW_DENIED' });
  await assert.rejects(record({ ...requester, branchId: remote.branchId }, withdrawal.id), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(record(requester, withdrawal.id, { ...evidenceInput, recordedBy: 'forged' }), { code: 'INVALID_ACCESS_REMOVAL_EVIDENCE' });
  const writes = await Promise.allSettled([record(requester, withdrawal.id), record(requester, withdrawal.id)]);
  const recorded = writes.find(result => result.status === 'fulfilled').value;
  assert.equal(writes.find(result => result.status === 'rejected').reason.code, 'ACCESS_REMOVAL_EVIDENCE_EXISTS');
  assert.deepEqual(await evidenceAction(requester, withdrawal.id), { allowed: false, blocker: 'ACCESS_REMOVAL_EVIDENCE_EXISTS' });
  const evidenceAsOf = recorded.recordedAt.toISOString().slice(0, 10);
  const historicalEvidenceDossier = await exportAccessReview(db, requester, withdrawal.id, { evidenceAction: '1', asOf: evidenceAsOf });
  assert.deepEqual(historicalEvidenceDossier.evidenceAction, { allowed: false, blocker: 'ACCESS_REMOVAL_HISTORICAL_READ_ONLY' });
  const evidenceRegistryFile = await exportAccessReviewRegistry(db, requester, evidenceSelection(withdrawal.id));
  assert.equal(evidenceRegistryFile.reviews[0].evidenceAction, undefined);
  const verificationInput = { note: 'Conferência do chamado de teste IAM-EXT' };
  const verify = (actor, id, payload = verificationInput) => transaction(db, client => verifyAccessRemovalEvidence(client, actor, id, payload));
  await assert.rejects(verify(requester, withdrawal.id), { code: 'ACCESS_REVIEW_DENIED' });
  await assert.rejects(verify(remote, withdrawal.id), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(verify(backup, removal.id), { code: 'ACCESS_REMOVAL_EVIDENCE_REQUIRED' });
  for (const actor of [reviewer, backup, { ...reviewer, id: requester.id }]) {
    await assert.rejects(verify(actor, withdrawal.id), { code: 'ACCESS_REMOVAL_VERIFICATION_SEGREGATION' });
  }
  await assert.rejects(verify(backup, withdrawal.id, { ...verificationInput, verifiedBy: backup.id }),
    { code: 'INVALID_ACCESS_REMOVAL_VERIFICATION' });
  const verificationTarget = await create(requester, { ...input, personaId: roleOnlyGrant.personaId, reference: 'DESLIGAMENTO-CONFERENCIA' });
  await decide(reviewer, verificationTarget.id, 'remove');
  const verificationEvidence = await record(requester, verificationTarget.id);
  const awaiting = await listAccessReviews(db, reviewer, { id: verificationTarget.id, removalEvidence: 'AWAITING_VERIFICATION', limit: '1' });
  assert.equal(awaiting.total, '1');
  assert.equal(awaiting.reviews[0].removalVerifiedAt, undefined);
  const verificationSelection = { id: verificationTarget.id, verificationAction: '1' };
  const actionable = (await listAccessReviews(db, backup, verificationSelection)).reviews[0];
  assert.deepEqual(actionable.verificationAction, { allowed: true, blocker: null });
  assert.equal(actionable.removalRecordedBy, undefined);
  assert.equal((await listAccessReviews(db, reviewer, verificationSelection)).reviews[0].verificationAction.blocker,
    'ACCESS_REMOVAL_VERIFICATION_SEGREGATION');
  assert.equal((await listAccessReviews(db, { ...backup, id: requester.id }, verificationSelection)).reviews[0].verificationAction.blocker,
    'ACCESS_REMOVAL_VERIFICATION_SEGREGATION');
  const verificationDossier = await exportAccessReview(db, backup, verificationTarget.id, { verificationAction: '1' });
  assert.deepEqual(verificationDossier.verificationAction, actionable.verificationAction);
  const historicalVerification = await exportAccessReview(db, backup, verificationTarget.id,
    { verificationAction: '1', asOf: verificationEvidence.recordedAt.toISOString().slice(0, 10) });
  assert.equal(historicalVerification.verificationAction.blocker, 'ACCESS_REMOVAL_HISTORICAL_READ_ONLY');
  await assert.rejects(db.query(`INSERT INTO erp_access_removal_verification (review_id, note, verified_by)
    VALUES ($1, $2, $3)`, [verificationTarget.id, verificationInput.note, reviewer.id]), { code: '23514' });
  await assert.rejects(db.query(`INSERT INTO erp_access_removal_verification (review_id, note, verified_by, verified_at)
    VALUES ($1, $2, $3, '2000-01-01')`, [verificationTarget.id, verificationInput.note, backup.id]), { code: '23514' });
  const verificationWrites = await Promise.allSettled([verify(backup, verificationTarget.id), verify(backup, verificationTarget.id)]);
  const verification = verificationWrites.find(result => result.status === 'fulfilled').value;
  assert.equal(verificationWrites.find(result => result.status === 'rejected').reason.code, 'ACCESS_REMOVAL_VERIFICATION_EXISTS');
  assert.equal(verification.verifiedBy, backup.id);
  assert.equal((await listAccessReviews(db, backup, verificationSelection)).reviews[0].verificationAction.blocker,
    'ACCESS_REMOVAL_VERIFICATION_EXISTS');
  assert.ok(verification.verifiedAt >= verificationEvidence.recordedAt);
  assert.deepEqual((await exportAccessReview(db, reviewer, verificationTarget.id)).removalVerification, verification);
  const verificationExport = await exportAccessReviewRegistry(db, reviewer, { id: verificationTarget.id, removalEvidence: 'VERIFIED', limit: '1' });
  assert.equal(verificationExport.total, '1');
  assert.deepEqual(verificationExport.reviews[0].removalVerifiedAt, verification.verifiedAt);
  assert.doesNotMatch(JSON.stringify(verificationExport), /IAM-EXT|verifiedBy|recordedBy/);
  assert.equal((await listAccessReviews(db, reviewer, { id: verificationTarget.id, removalEvidence: 'AWAITING_VERIFICATION', limit: '1' })).total, '0');
  await assert.rejects(db.query('DELETE FROM erp_access_removal_verification WHERE review_id = $1', [verificationTarget.id]), { code: '23514' });
  assert.equal(recorded.reference, evidenceInput.reference);
  assert.equal(recorded.recordedBy, requester.id);
  assert.equal((await listAccessReviews(db, reviewer, { id: withdrawal.id })).reviews[0].removalRecordedAt.getTime(),
    recorded.recordedAt.getTime());
  assert.deepEqual((await exportAccessReview(db, reviewer, withdrawal.id)).removalEvidence, recorded);
  assert.doesNotMatch(JSON.stringify(await exportAccessReviewRegistry(db, reviewer, { id: withdrawal.id })), /IAM-EXT|recordedBy/);
  const recommendations = await listAccessReviews(db, reviewer, { removalEvidence: 'ALL', limit: '1' });
  assert.equal(recommendations.reviews.length, 1);
  assert.equal(recommendations.total, String(BigInt(initialRemovals.total) + 3n));
  assert.deepEqual(recommendations.removalSummary, {
    pending: String(BigInt(initialRemovals.removalSummary.pending) + 1n),
    recorded: String(BigInt(initialRemovals.removalSummary.recorded) + 2n),
  });
  const pendingRemoval = await listAccessReviews(db, reviewer, { removalEvidence: 'PENDING', id: removal.id, limit: '1' });
  assert.deepEqual(pendingRemoval.reviews.map(row => row.id), [removal.id]);
  assert.deepEqual(pendingRemoval.removalSummary, { pending: '1', recorded: '0' });
  const recordedRemoval = await exportAccessReviewRegistry(db, reviewer, { removalEvidence: 'RECORDED', id: withdrawal.id, limit: '1' });
  assert.equal(recordedRemoval.reviews[0].removalRecordedAt.getTime(), recorded.recordedAt.getTime());
  assert.deepEqual(recordedRemoval.removalSummary, { pending: '0', recorded: '1' });
  assert.doesNotMatch(JSON.stringify(recordedRemoval), /IAM-EXT|recordedBy/);
  assert.deepEqual((await listAccessReviews(db, remote, { removalEvidence: 'ALL' })).removalSummary, { pending: '0', recorded: '0' });
  await assert.rejects(listAccessReviews(null, reviewer, { removalEvidence: 'UNKNOWN' }), { code: 'INVALID_ACCESS_REMOVAL_EVIDENCE_FILTER' });
  await assert.rejects(db.query('DELETE FROM erp_access_removal_evidence WHERE review_id = $1', [withdrawal.id]), { code: '23514' });

  const latestRemovals = { latestRemovalEvidence: 'ALL', removalDeadlineDays: '0' };
  const allRemovalEvidence = await readAccessReviewFollowUp(db, reviewer, latestRemovals);
  assert.deepEqual(allRemovalEvidence.entries.find(row => row.grant.personaId === requester.id).removalFollowUp,
    { status: 'PENDING', recordedAt: null, elapsedDays: 0, overdue: true });
  assert.deepEqual(allRemovalEvidence.entries.find(row => row.grant.personaId === backup.id).removalFollowUp,
    { status: 'RECORDED', recordedAt: recorded.recordedAt, elapsedDays: 0, overdue: false,
      verificationStatus: 'AWAITING_VERIFICATION', verifiedAt: null });
  const verifiedFollowUp = await readAccessReviewFollowUp(db, reviewer, { ...latestRemovals, latestRemovalEvidence: 'VERIFIED' });
  assert.deepEqual(verifiedFollowUp.entries.map(row => row.latestDecision.reviewId), [verificationTarget.id]);
  assert.deepEqual(verifiedFollowUp.entries[0].removalFollowUp.verifiedAt, verification.verifiedAt);
  assert.deepEqual(verifiedFollowUp.summary.removalSummary, { pending: 1, recorded: 2, overdue: 1, awaitingVerification: 1, verified: 1 });
  const unverifiedFollowUp = await readAccessReviewFollowUp(db, reviewer, { ...latestRemovals, latestRemovalEvidence: 'AWAITING_VERIFICATION' });
  assert.deepEqual(unverifiedFollowUp.entries.map(row => row.latestDecision.reviewId), [withdrawal.id]);
  assert.deepEqual(unverifiedFollowUp.summary, verifiedFollowUp.summary);
  const verificationDeadline = { latestRemovalEvidence: 'VERIFICATION_OVERDUE', verificationDeadlineDays: '0' };
  const lateVerification = await readAccessReviewFollowUp(db, reviewer, verificationDeadline);
  assert.deepEqual(lateVerification.entries.map(row => row.latestDecision.reviewId), [withdrawal.id]);
  assert.equal(lateVerification.entries[0].removalFollowUp.verificationElapsedDays, 0);
  assert.equal(lateVerification.entries[0].removalFollowUp.verificationOverdue, true);
  assert.equal(lateVerification.summary.removalSummary.verificationOverdue, 1);
  assert.equal(lateVerification.summary.removalSummary.overdue, 0);
  const longerDeadline = await readAccessReviewFollowUp(db, reviewer, { ...verificationDeadline, verificationDeadlineDays: '1' });
  assert.deepEqual(longerDeadline.entries, []);
  assert.equal(longerDeadline.summary.removalSummary.verificationOverdue, 0);
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, verificationDeadline)).entries, []);
  const lateCompleted = await readAccessReviewFollowUp(db, reviewer,
    { latestRemovalEvidence: 'VERIFIED_LATE', verificationDeadlineDays: '0', limit: '1' });
  assert.deepEqual(lateCompleted.entries.map(row => row.latestDecision.reviewId), [verificationTarget.id]);
  assert.equal(lateCompleted.entries[0].removalFollowUp.verificationTimeliness, 'VERIFIED_LATE');
  assert.equal(lateCompleted.entries[0].removalFollowUp.verificationOverdue, false);
  assert.equal(lateCompleted.summary.removalSummary.verifiedLate, 1);
  assert.equal(lateCompleted.summary.removalSummary.verifiedOnTime, 0);
  assert.equal(lateCompleted.summary.removalSummary.verificationOverdue, 1);
  const onTimeCompleted = await readAccessReviewFollowUp(db, reviewer,
    { latestRemovalEvidence: 'VERIFIED_ON_TIME', verificationDeadlineDays: '1' });
  assert.deepEqual(onTimeCompleted.entries.map(row => row.latestDecision.reviewId), [verificationTarget.id]);
  assert.equal(onTimeCompleted.entries[0].removalFollowUp.verificationTimeliness, 'VERIFIED_ON_TIME');
  assert.equal(onTimeCompleted.summary.removalSummary.verifiedOnTime, 1);
  assert.equal(onTimeCompleted.summary.removalSummary.verifiedLate, 0);
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { latestRemovalEvidence: 'VERIFIED_LATE' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_VERIFICATION_DEADLINE' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { latestRemovalEvidence: 'VERIFICATION_OVERDUE' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_VERIFICATION_DEADLINE' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { verificationDeadlineDays: '3651' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_VERIFICATION_DEADLINE' });
  assert.doesNotMatch(JSON.stringify(allRemovalEvidence), /IAM-EXT|recordedBy|verifiedBy/);
  const firstRemovalPage = await readAccessReviewFollowUp(db, reviewer, { ...latestRemovals, limit: '1' });
  assert.ok(firstRemovalPage.nextCursor);
  const secondRemovalPage = await readAccessReviewFollowUp(db, reviewer,
    { ...latestRemovals, limit: '1', cursor: firstRemovalPage.nextCursor });
  assert.deepEqual(secondRemovalPage.summary, allRemovalEvidence.summary);
  const removalByRole = { ...latestRemovals, removalByRole: '1', limit: '1' };
  const firstRolePage = await readAccessReviewFollowUp(db, reviewer, removalByRole);
  const secondRolePage = await readAccessReviewFollowUp(db, reviewer, { ...removalByRole, cursor: firstRolePage.nextCursor });
  assert.deepEqual(firstRolePage.summary.removalByRole, secondRolePage.summary.removalByRole);
  for (const [field, total] of Object.entries(firstRolePage.summary.removalSummary)) {
    assert.equal(firstRolePage.summary.removalByRole.reduce((sum, row) => sum + row[field], 0), total);
  }
  const roleFiltered = await readAccessReviewFollowUp(db, reviewer,
    { ...removalByRole, latestRemovalEvidence: 'OVERDUE', grantRole: requester.role });
  assert.deepEqual(roleFiltered.summary.removalByRole, [{ role: requester.role, ...roleFiltered.summary.removalSummary }]);
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, removalByRole)).summary.removalByRole, []);
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { removalByRole: '0' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_ROLE_BREAKDOWN' });
  const overdueRemoval = await readAccessReviewFollowUp(db, reviewer,
    { ...latestRemovals, latestRemovalEvidence: 'OVERDUE', grantRole: requester.role });
  assert.deepEqual(overdueRemoval.entries.map(row => row.grant.personaId), [requester.id]);
  assert.deepEqual(overdueRemoval.summary.removalSummary, { pending: 1, recorded: 0, overdue: 1, awaitingVerification: 0, verified: 0 });
  const withinDeadline = await readAccessReviewFollowUp(db, reviewer,
    { ...latestRemovals, latestRemovalEvidence: 'OVERDUE', removalDeadlineDays: '3650', grantRole: requester.role });
  assert.deepEqual(withinDeadline.entries, []);
  assert.deepEqual(withinDeadline.summary.removalSummary, { pending: 1, recorded: 0, overdue: 0, awaitingVerification: 0, verified: 0 });
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, latestRemovals)).summary.removalSummary,
    { pending: 0, recorded: 0, overdue: 0, awaitingVerification: 0, verified: 0 });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { latestRemovalEvidence: 'OVERDUE' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_FILTER' });
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { removalDeadlineDays: '3651' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_DEADLINE' });

  const renewed = await create(requester, { ...input, personaId: backup.id, reference: 'REAVALIACAO-DO-ACESSO' });
  await decide(reviewer, renewed.id, 'retain');
  const afterRetain = await readAccessReviewFollowUp(db, reviewer, { ...latestRemovals, grantRole: backup.role });
  assert.deepEqual(afterRetain.entries, []);
  assert.deepEqual(afterRetain.summary.removalSummary, { pending: 0, recorded: 0, overdue: 0, awaitingVerification: 0, verified: 0 });
  const newWithdrawal = await create(requester, { ...input, personaId: backup.id, reference: 'NOVA-RETIRADA-EXTERNA' });
  await decide(reviewer, newWithdrawal.id, 'remove');
  const afterNewWithdrawal = await readAccessReviewFollowUp(db, reviewer, { ...latestRemovals, grantRole: backup.role });
  assert.equal(afterNewWithdrawal.entries[0].latestDecision.reviewId, newWithdrawal.id);
  assert.deepEqual(afterNewWithdrawal.entries[0].removalFollowUp,
    { status: 'PENDING', recordedAt: null, elapsedDays: 0, overdue: true });

  const historicReviewId = randomUUID();
  const historicRetainId = randomUUID();
  await db.query(`INSERT INTO erp_access_review
    (id, company_id, branch_id, persona_id, grant_role, approval_limit_minor, reference, reason, created_by, created_at,
      decision, decision_reason, decided_by, decided_at)
    VALUES ($1, $2, $3, $4, 'approver', 10000000, 'CORTE-RETIRADA', 'Abertura histórica', $5, '2004-01-01T00:00Z',
      'remove', 'Parecer histórico', $6, '2004-01-02T00:00Z'),
      ($7, $2, $3, $4, 'approver', 10000000, 'CORTE-RETENCAO', 'Revisão posterior', $5, '2004-01-05T00:00Z',
      'retain', 'Parecer posterior', $6, '2004-01-06T00:00Z')`,
  [historicReviewId, requester.companyId, requester.branchId, input.personaId, requester.id, reviewer.id, historicRetainId]);
  await db.query(`INSERT INTO erp_access_removal_evidence (review_id, reference, recorded_by, recorded_at)
    VALUES ($1, 'IAM-CORTE', $2, '2004-01-03T00:00Z')`, [historicReviewId, requester.id]);
  await db.query(`INSERT INTO erp_access_removal_verification (review_id, note, verified_by, verified_at)
    VALUES ($1, 'Conferência histórica', $2, '2004-01-04T00:00Z')`, [historicReviewId, backup.id]);
  const openingCut = { asOf: '2004-01-01', limit: '1', status: 'PENDING' };
  const openingRegistry = await listAccessReviews(db, reviewer, openingCut);
  assert.equal(openingRegistry.total, '1');
  assert.deepEqual(openingRegistry.reviews.map(row => [row.id, row.status, row.decision, row.decidedAt, row.decidedBy, row.decisionReason]),
    [[historicReviewId, 'PENDING', null, null, null, null]]);
  const pendingAtCut = await listAccessReviews(db, reviewer, { asOf: '2004-01-02', removalEvidence: 'PENDING', limit: 1 });
  assert.deepEqual(pendingAtCut.removalSummary, { pending: '1', recorded: '0' });
  const awaitingCut = { asOf: '2004-01-03', removalEvidence: 'AWAITING_VERIFICATION', limit: 1 };
  const awaitingRegistry = await listAccessReviews(db, reviewer, awaitingCut);
  assert.equal(awaitingRegistry.reviews[0].removalVerifiedAt, undefined);
  assert.equal(awaitingRegistry.reviews[0].removalRecordedAt.toISOString(), '2004-01-03T00:00:00.000Z');
  const dossierBeforeDecision = await exportAccessReview(db, reviewer, historicReviewId, { asOf: '2004-01-01' });
  assert.deepEqual(dossierBeforeDecision.review, openingRegistry.reviews[0]);
  assert.equal(dossierBeforeDecision.removalEvidence, undefined);
  const comparisonAt = asOf => compareAccessReview(db, reviewer, historicReviewId, { asOf, includePrevious: '1' });
  const historicalComparison = await comparisonAt('2004-01-01');
  assert.equal(historicalComparison.reviewStatus, 'PENDING');
  assert.equal(historicalComparison.asOf, '2004-01-01');
  assert.equal(historicalComparison.catalogBasis, 'CURRENT');
  assert.equal(historicalComparison.comparisonStatus, 'MATCHED');
  assert.deepEqual(historicalComparison.decisionHistory, { currentDecision: null, previousDecision: null });
  assert.equal((await comparisonAt('2004-01-02')).decisionHistory.currentDecision, 'remove');
  await assert.rejects(comparisonAt('2003-12-31'), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(compareAccessReview(db, remote, historicReviewId, { asOf: '2004-01-02' }), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  const dossierBeforeVerification = await exportAccessReview(db, reviewer, historicReviewId, { asOf: '2004-01-03' });
  assert.equal(dossierBeforeVerification.removalEvidence.reference, 'IAM-CORTE');
  assert.equal(dossierBeforeVerification.removalVerification, undefined);
  assert.equal((await exportAccessReview(db, reviewer, historicReviewId, { asOf: '2004-01-04' })).removalVerification.note, 'Conferência histórica');
  await assert.rejects(exportAccessReview(db, reviewer, historicReviewId, { asOf: '2003-12-31' }), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  await assert.rejects(exportAccessReview(db, remote, historicReviewId, { asOf: '2004-01-04' }), { code: 'ACCESS_REVIEW_NOT_FOUND' });
  const awaitingFile = await exportAccessReviewRegistry(db, reviewer, awaitingCut);
  assert.deepEqual(awaitingFile.filters, { status: null, ...awaitingCut });
  assert.doesNotMatch(JSON.stringify(awaitingFile), /IAM-CORTE|verifiedBy|decisionReason/);
  const evidenceWindow = { evidenceRecordedFrom: '2004-01-03', evidenceRecordedTo: '2004-01-03',
    decidedTo: '2004-01-02', limit: 1 };
  const byEvidence = await listAccessReviews(db, reviewer, { ...awaitingCut, ...evidenceWindow });
  assert.deepEqual(byEvidence, awaitingRegistry);
  const evidenceFile = await exportAccessReviewRegistry(db, reviewer, { ...awaitingCut, ...evidenceWindow });
  assert.deepEqual(evidenceFile.filters, { status: null, ...awaitingCut, ...evidenceWindow });
  assert.equal(evidenceFile.reviews[0].removalRecordedAt.toISOString(), '2004-01-03T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(evidenceFile), /IAM-CORTE|recordedBy|decisionReason/);
  assert.equal((await listAccessReviews(db, reviewer, { ...evidenceWindow, asOf: '2004-01-02' })).total, '0');
  assert.equal((await listAccessReviews(db, reviewer, { evidenceRecordedTo: '2004-01-02', limit: 1 })).total, '0');
  assert.equal((await listAccessReviews(db, remote, evidenceWindow)).total, '0');
  for (const invalidEvidenceWindow of [
    { evidenceRecordedFrom: '2004-01-04', evidenceRecordedTo: '2004-01-03' },
    { evidenceRecordedTo: '2004-02-30' },
  ]) {
    await assert.rejects(listAccessReviews(null, reviewer, invalidEvidenceWindow),
      { code: 'INVALID_ACCESS_REVIEW_EVIDENCE_RECORDED_WINDOW' });
  }
  assert.equal((await listAccessReviews(db, reviewer, { ...awaitingCut, asOf: '2004-01-04', removalEvidence: 'VERIFIED' })).total, '1');
  const verificationWindow = { verifiedFrom: '2004-01-04', verifiedTo: '2004-01-04', limit: 1 };
  const byVerification = await listAccessReviews(db, reviewer, verificationWindow);
  assert.equal(byVerification.total, '1');
  assert.deepEqual(byVerification.reviews.map(row => row.id), [historicReviewId]);
  assert.deepEqual(await listAccessReviews(db, reviewer, { ...verificationWindow, ...evidenceWindow }), byVerification);
  assert.equal((await listAccessReviews(db, reviewer, { ...verificationWindow, asOf: '2004-01-03' })).total, '0');
  assert.equal((await listAccessReviews(db, reviewer, { verifiedTo: '2004-01-03', limit: 1 })).total, '0');
  assert.equal((await listAccessReviews(db, remote, verificationWindow)).total, '0');
  const verificationFile = await exportAccessReviewRegistry(db, reviewer, verificationWindow);
  assert.deepEqual(verificationFile.filters, { status: null, ...verificationWindow });
  assert.deepEqual(verificationFile.reviews.map(row => row.removalVerifiedAt), [byVerification.reviews[0].removalVerifiedAt]);
  assert.doesNotMatch(JSON.stringify(verificationFile), /IAM-CORTE|Conferência histórica|verifiedBy|recordedBy/);
  await assert.rejects(listAccessReviews(null, reviewer, { verifiedFrom: '2004-01-05', verifiedTo: '2004-01-04' }),
    { code: 'INVALID_ACCESS_REVIEW_VERIFIED_WINDOW' });
  assert.equal((await listAccessReviews(db, remote, awaitingCut)).total, '0');
  await assert.rejects(listAccessReviews(db, reviewer, { ...openingCut, cursor: historicRetainId }), { code: 'INVALID_ACCESS_REVIEW_PAGE_CURSOR' });
  await assert.rejects(listAccessReviews(null, reviewer, { asOf: '2004-02-30' }), { code: 'INVALID_ACCESS_REVIEW_REGISTRY_CUTOFF' });
  const beforeDecision = await readAccessReviewFollowUp(db, reviewer, { asOf: '2004-01-01', reason: 'PENDING_REVIEW' });
  assert.equal(beforeDecision.entries[0].pendingReviewId, historicReviewId);
  assert.equal(beforeDecision.entries[0].latestDecision, null);
  const historic = asOf => readAccessReviewFollowUp(db, reviewer, { asOf, latestRemovalEvidence: 'ALL',
    grantRole: 'approver', verificationDeadlineDays: '1', removalDeadlineDays: '1' });
  const beforeEvidence = await historic('2004-01-02');
  assert.equal(beforeEvidence.entries[0].latestDecision.reviewId, historicReviewId);
  assert.equal(beforeEvidence.entries[0].pendingReviewId, null);
  assert.deepEqual(beforeEvidence.entries[0].removalFollowUp, { status: 'PENDING', recordedAt: null, elapsedDays: 1, overdue: true });
  const beforeVerification = await historic('2004-01-03');
  assert.equal(beforeVerification.entries[0].removalFollowUp.verificationStatus, 'AWAITING_VERIFICATION');
  assert.equal(beforeVerification.summary.removalSummary.verificationOverdue, 1);
  const lateEvidenceSelection = { asOf: '2004-01-03', grantRole: 'approver',
    latestRemovalEvidence: 'RECORDED_LATE', removalDeadlineDays: '1' };
  const lateEvidence = await readAccessReviewFollowUp(db, reviewer, lateEvidenceSelection);
  assert.equal(lateEvidence.entries[0].removalFollowUp.removalTimeliness, 'RECORDED_LATE');
  assert.equal(lateEvidence.summary.removalSummary.recordedLate, 1);
  assert.equal(lateEvidence.summary.removalSummary.recordedOnTime, 0);
  assert.deepEqual((await readAccessReviewFollowUp(db, reviewer, { ...lateEvidenceSelection, asOf: '2004-01-02' })).entries, []);
  const onTimeEvidence = await readAccessReviewFollowUp(db, reviewer, { ...lateEvidenceSelection,
    latestRemovalEvidence: 'RECORDED_ON_TIME', removalDeadlineDays: '2' });
  assert.equal(onTimeEvidence.entries[0].removalFollowUp.removalTimeliness, 'RECORDED_ON_TIME');
  assert.equal(onTimeEvidence.summary.removalSummary.recordedOnTime, 1);
  assert.equal(onTimeEvidence.summary.removalSummary.recordedLate, 0);
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { latestRemovalEvidence: 'RECORDED_LATE' }),
    { code: 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_TIMELINESS' });
  const afterVerification = await historic('2004-01-04');
  assert.equal(afterVerification.entries[0].removalFollowUp.verificationTimeliness, 'VERIFIED_LATE');
  assert.equal(afterVerification.summary.removalSummary.verificationOverdue, 0);
  assert.equal(afterVerification.filters.asOf, '2004-01-04');
  assert.deepEqual((await historic('2004-01-06')).entries, []);
  const selectedCuts = { from: '2004-01-01', to: '2004-01-04' };
  const transition = await compareAccessReviewCuts(db, reviewer, selectedCuts);
  assert.deepEqual(transition.filters, selectedCuts);
  assert.equal(transition.summary.changed, 1);
  assert.deepEqual(transition.summary.byStage, { decision: 1, pending: 1, evidence: 1, verification: 1 });
  assert.equal(transition.entries[0].before.pendingReviewId, historicReviewId);
  assert.deepEqual(transition.entries[0].after.latestDecision, { reviewId: historicReviewId, decision: 'remove',
    decidedAt: new Date('2004-01-02T00:00:00Z') });
  assert.equal(transition.entries[0].after.removalVerifiedAt.toISOString(), '2004-01-04T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(transition), /IAM-CORTE|Conferência histórica|recordedBy|verifiedBy/);
  assert.deepEqual((await compareAccessReviewCuts(db, remote, selectedCuts)).entries, []);
  const scopedEvidence = { from: '2004-01-02', to: '2004-01-03', personaId: input.personaId };
  const evidenceChange = await compareAccessReviewCuts(db, reviewer, { ...scopedEvidence, stage: 'evidence' });
  assert.deepEqual(evidenceChange.summary, { grants: 1, changed: 1,
    byStage: { decision: 0, pending: 0, evidence: 1, verification: 0 }, matching: 1 });
  assert.equal(evidenceChange.entries[0].grant.personaId, input.personaId);
  const noVerification = await compareAccessReviewCuts(db, reviewer, { ...scopedEvidence, stage: 'verification' });
  assert.deepEqual(noVerification.summary, { ...evidenceChange.summary, matching: 0 });
  assert.deepEqual(noVerification.entries, []);
  assert.equal((await compareAccessReviewCuts(db, remote, scopedEvidence)).summary.grants, 0);
  await assert.rejects(compareAccessReviewCuts(null, reviewer, { ...scopedEvidence, stage: ['evidence'] }),
    { code: 'INVALID_ACCESS_REVIEW_COMPARISON_FILTER' });
  await assert.rejects(compareAccessReviewCuts(null, reviewer, { ...scopedEvidence, personaId: ' ' }),
    { code: 'INVALID_ACCESS_REVIEW_COMPARISON_FILTER' });
  assert.deepEqual((await compareAccessReviewCuts(db, reviewer, { from: '2003-01-01', to: '2003-01-02' })).entries, []);
  await assert.rejects(compareAccessReviewCuts(null, reviewer, { from: selectedCuts.to, to: selectedCuts.from }),
    { code: 'INVALID_ACCESS_REVIEW_COMPARISON_DATES' });
  assert.deepEqual((await readAccessReviewFollowUp(db, remote, { asOf: '2004-01-04', reason: 'REMOVAL_RECOMMENDED' })).entries, []);
  await assert.rejects(readAccessReviewFollowUp(null, reviewer, { asOf: '2004-02-30' }), { code: 'INVALID_ACCESS_FOLLOW_UP_CUTOFF' });
});
