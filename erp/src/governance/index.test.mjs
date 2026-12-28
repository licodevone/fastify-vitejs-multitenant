import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applyRiskAction, createRisk, exportRisk, exportRisks, getRisk, listRisks } from './index.mjs';
import { createControlCheck, exportControlCheckDossier, exportControlCheckQueue, listControlCheckQueue, listControlChecks, reviewControlCheck } from './control-effectiveness.mjs';
import { createControlTestSchedule, exportControlTestScheduleDossier, exportControlTestSchedules, exportOverdueControlTestSchedules, listControlTestSchedules, listOverdueControlTestSchedules,
  reviewControlTestSchedule } from './control-test-schedules.mjs';
import { createControlTestRecurrence, exportControlTestRecurrences, generateRecurringControlTest, generateRecurringControlTestBatch, listControlTestRecurrences,
  generateBranchRecurringControlTests, previewBranchRecurringControlTests,
  previewRecurringControlTestBatch, reviewControlTestRecurrence } from './control-test-recurrences.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const owner = { id: 'owner', companyId: 'a', branchId: 'sp', role: 'risk_owner' };
const reviewer = { ...owner, id: 'reviewer', role: 'risk_reviewer' };
const outsider = { ...reviewer, id: 'other', branchId: 'mg' };
const draft = { title: 'Atraso de fornecedor', description: 'Pode afetar a janela de entrega.',
  likelihood: 4, impact: 3, reviewerId: reviewer.id };

test('valida papéis, limites, atribuição e dados de entrada antes de consultar o banco', async () => {
  await assert.rejects(createRisk(null, reviewer, draft), { code: 'RISK_ACCESS_DENIED' });
  await assert.rejects(listRisks(null, { ...owner, role: 'requester' }), { code: 'RISK_ACCESS_DENIED' });
  const noQueries = { query() { throw new Error('Consulta inesperada.'); } };
  await assert.rejects(createRisk(noQueries, owner, { ...draft, likelihood: 6 }, { people: [reviewer] }),
    { code: 'INVALID_RISK_ASSESSMENT' });
  await assert.rejects(createRisk(noQueries, owner, { ...draft, reviewerId: outsider.id }, { people: [outsider] }),
    { code: 'INVALID_RISK_REVIEWER' });
  await assert.rejects(createRisk(noQueries, owner, { ...draft, controlCompliant: true }, { people: [reviewer] }),
    { code: 'INVALID_RISK_INPUT' });
  await assert.rejects(listOverdueControlTestSchedules(noQueries, { ...owner, role: 'requester' }),
    { code: 'CONTROL_TEST_SCHEDULE_ACCESS_DENIED' });
  await assert.rejects(listOverdueControlTestSchedules(noQueries, owner, { status: 'TEST_REVIEWED' }),
    { code: 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_FILTER' });
  await assert.rejects(listOverdueControlTestSchedules(noQueries, owner, { limit: '101' }),
    { code: 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_FILTER' });
  await assert.rejects(exportOverdueControlTestSchedules(noQueries, { ...owner, role: 'requester' }),
    { code: 'CONTROL_TEST_SCHEDULE_ACCESS_DENIED' });
  await assert.rejects(exportOverdueControlTestSchedules(noQueries, owner, { period: '2020-13' }),
    { code: 'CONTROL_TEST_SCHEDULE_INVALID_PERIOD' });
  await assert.rejects(exportOverdueControlTestSchedules(noQueries, owner, { riskId: 'outro-risco' }),
    { code: 'CONTROL_TEST_SCHEDULE_INVALID_RISK' });
});

test('mitiga, revisa, encerra e reabre riscos sem perder evidências ou permitir revisão concorrente', { skip: !testUrl }, async t => {
  const schema = `erp_risk_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      './018-governance.sql', './090-control-effectiveness.sql', './116-control-test-schedules.sql', './119-control-test-recurrences.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'), ('a','mg','Minas Gerais','BR-MG'), ('b','sp','São Paulo','BR-SP')");
  });

  const risk = await transaction(db, client => createRisk(client, owner, draft, { people: [reviewer] }));
  const act = (actor, action, input) => transaction(db, client => applyRiskAction(client, actor, risk.id, action, input));
  assert.equal(risk.score, 12);
  assert.equal(risk.status, 'OPEN');
  assert.equal((await listRisks(db, { ...owner, role: 'controller' }, { status: 'OPEN' })).risks.length, 1);
  assert.equal((await listRisks(db, outsider)).risks.length, 0);
  await assert.rejects(getRisk(db, { ...reviewer, companyId: 'b' }, risk.id), { code: 'RISK_NOT_FOUND' });
  await assert.rejects(act(reviewer, 'close', { version: 1, note: 'Tentativa de encerramento' }), { code: 'RISK_INVALID_STATE' });
  await assert.rejects(act({ ...reviewer, id: 'unassigned' }, 'review', { version: 1, decision: 'approve', note: 'Tentativa' }),
    { code: 'RISK_ASSIGNMENT_REQUIRED' });
  const mitigating = await act(owner, 'mitigate', { version: 1, mitigation: 'Buscar fornecedor alternativo.' });
  assert.equal(mitigating.status, 'MITIGATING');
  const pendingSelection = { status: 'MITIGATING', minScore: '12', maxScore: '12', review: 'PENDING', riskId: risk.id };
  const pendingRisks = await listRisks(db, reviewer, pendingSelection);
  assert.deepEqual(pendingRisks, { risks: [mitigating], nextCursor: null, total: '1' });
  assert.deepEqual(await exportRisks(db, reviewer, pendingSelection), {
    schemaVersion: 1, filters: { ...pendingSelection, minScore: 12, maxScore: 12, cursor: null }, ...pendingRisks,
  });
  assert.deepEqual(await listRisks(db, reviewer, { ...pendingSelection, cursor: risk.id }), { risks: [], nextCursor: null, total: '1' });
  assert.deepEqual(await listRisks(db, outsider, pendingSelection), { risks: [], nextCursor: null, total: '0' });
  await assert.rejects(act(owner, 'review', { version: 2, decision: 'approve', note: 'Tentativa' }), { code: 'RISK_ACCESS_DENIED' });
  const requested = await act(reviewer, 'review', { version: 2, decision: 'changes_requested', note: 'Inclua o critério de monitoração.' });
  assert.equal(requested.reviewDecision, 'changes_requested');
  assert.deepEqual((await listRisks(db, reviewer, pendingSelection)).risks, []);
  assert.deepEqual((await listRisks(db, reviewer, { review: 'CHANGES_REQUESTED' })).risks, [requested]);
  await assert.rejects(act(reviewer, 'close', { version: 3, note: 'Tentativa de encerramento' }), { code: 'RISK_INVALID_STATE' });
  const adjusted = await act(owner, 'mitigate', { version: 3, mitigation: 'Confirmar semanalmente o prazo alternativo.' });
  assert.equal(adjusted.reviewDecision, null);
  const simultaneous = await Promise.allSettled([
    act(reviewer, 'review', { version: 4, decision: 'approve', note: 'Plano revisado.' }),
    act(reviewer, 'review', { version: 4, decision: 'approve', note: 'Plano revisado.' }),
  ]);
  assert.equal(simultaneous.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(simultaneous.find(result => result.status === 'rejected').reason.code, 'STALE_RISK_VERSION');
  const closed = await act(reviewer, 'close', { version: 5, note: 'Aceite interno da ação registrada.' });
  assert.equal(closed.status, 'CLOSED');
  assert.ok(closed.closedAt);
  assert.deepEqual((await listRisks(db, reviewer, { review: 'APPROVED', minScore: 13 })).risks, []);
  assert.deepEqual((await listRisks(db, reviewer, { review: 'APPROVED', maxScore: 12 })).risks, [closed]);
  await assert.rejects(listRisks(null, reviewer, { minScore: '26' }), { code: 'INVALID_RISK_SCORE_RANGE' });
  await assert.rejects(listRisks(null, reviewer, { minScore: 12, maxScore: 10 }), { code: 'INVALID_RISK_SCORE_RANGE' });
  await assert.rejects(listRisks(null, reviewer, { review: 'NONE' }), { code: 'INVALID_RISK_REVIEW_FILTER' });
  await assert.rejects(act(owner, 'mitigate', { version: 6, mitigation: 'Tentativa após encerramento.' }), { code: 'RISK_INVALID_STATE' });
  const reopened = await act(reviewer, 'reopen', { version: 6, note: 'Houve nova ocorrência.' });
  assert.equal(reopened.status, 'MITIGATING');
  assert.equal(reopened.reviewDecision, null);
  assert.equal(reopened.closedAt, null);
  assert.equal(reopened.mitigation, adjusted.mitigation);
  const audited = await getRisk(db, owner, risk.id);
  assert.equal(audited.historyTruncated, false);
  assert.deepEqual(audited.history.map(item => [item.version, item.action, item.actorId]), [
    [7, 'reopen', reviewer.id], [6, 'close', reviewer.id], [5, 'review', reviewer.id], [4, 'mitigate', owner.id],
    [3, 'review', reviewer.id], [2, 'mitigate', owner.id], [1, 'create', owner.id],
  ]);
  assert.equal(audited.history[0].before.status, 'CLOSED');
  assert.equal(audited.history[0].after.status, 'MITIGATING');
  await assert.rejects(db.query('DELETE FROM erp_risk_event'), /append-only/);

  await t.test('controles preservam resultados mensais, evidências e decisões de revisão independentes', async () => {
    const checkInput = { controlCode: 'prazo-01', period: '2026-11', sampleCount: 4, passedCount: 3,
      method: 'Conferência de quatro confirmações registradas.', evidenceReference: 'EVID-001' };
    const record = (actor, input) => transaction(db, client => createControlCheck(client, actor, risk.id, input));
    const review = (actor, id, decision) => transaction(db, client => reviewControlCheck(client, actor, risk.id, id,
      { decision, note: 'Amostra e documento revisados.' }));
    await assert.rejects(record({ ...owner, id: 'other' }, checkInput), { code: 'CONTROL_CHECK_ASSIGNMENT_REQUIRED' });
    await assert.rejects(record(owner, { ...checkInput, passedCount: 5 }), { code: 'CONTROL_CHECK_INVALID_RESULT' });
    const submission = await Promise.allSettled([record(owner, checkInput), record(owner, checkInput)]);
    assert.equal(submission.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(submission.find(result => result.status === 'rejected').reason.code, 'CONTROL_CHECK_PENDING');
    const check = submission.find(result => result.status === 'fulfilled').value;
    assert.equal(check.revision, 1);
    assert.equal(check.controlCode, 'PRAZO-01');
    assert.equal(check.outcome, 'INEFFECTIVE');
    const awaiting = await listControlCheckQueue(db, reviewer);
    assert.deepEqual(awaiting.checks.map(row => [row.id, row.reviewerId, row.status]), [[check.id, reviewer.id, 'PENDING']]);
    await assert.rejects(listControlCheckQueue(null, reviewer, { status: 'MISSING' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_STATUS' });
    await assert.rejects(listControlCheckQueue(null, { ...reviewer, role: 'warehouse' }), { code: 'CONTROL_CHECK_ACCESS_DENIED' });
    assert.deepEqual((await listControlCheckQueue(db, outsider)).checks, []);
    assert.deepEqual((await listControlCheckQueue(db, { ...reviewer, companyId: 'b' })).checks, []);
    await assert.rejects(review({ ...reviewer, id: 'other' }, check.id, 'approve'), { code: 'CONTROL_CHECK_ASSIGNMENT_REQUIRED' });
    await assert.rejects(review({ ...owner, role: 'risk_reviewer' }, check.id, 'approve'), { code: 'CONTROL_CHECK_ASSIGNMENT_REQUIRED' });
    await assert.rejects(listControlChecks(db, outsider, risk.id), { code: 'RISK_NOT_FOUND' });
    await assert.rejects(listControlChecks(db, { ...reviewer, companyId: 'b' }, risk.id), { code: 'RISK_NOT_FOUND' });
    const decisions = await Promise.allSettled([review(reviewer, check.id, 'changes_requested'), review(reviewer, check.id, 'changes_requested')]);
    assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'CONTROL_CHECK_ALREADY_REVIEWED');
    assert.deepEqual((await listControlCheckQueue(db, owner, { status: 'CHANGES_REQUESTED' })).checks.map(row => row.id), [check.id]);
    const revised = await record(owner, { ...checkInput, passedCount: 4, evidenceReference: 'EVID-002' });
    assert.equal(revised.revision, 2);
    assert.equal((await review(reviewer, revised.id, 'approve')).status, 'APPROVED');
    const dossier = await exportControlCheckDossier(db, { ...owner, role: 'controller' }, risk.id, revised.id);
    assert.deepEqual([dossier.schemaVersion, dossier.companyId, dossier.branchId], [1, owner.companyId, owner.branchId]);
    assert.deepEqual([dossier.check, dossier.previousRevision].map(row =>
      [row.id, row.passedCount, row.evidenceReference, row.createdBy, row.reviewedBy, row.status]), [
      [revised.id, 4, 'EVID-002', owner.id, reviewer.id, 'APPROVED'],
      [check.id, 3, 'EVID-001', owner.id, reviewer.id, 'CHANGES_REQUESTED'],
    ]);
    assert.equal((await exportControlCheckDossier(db, owner, risk.id, check.id)).previousRevision, null);
    await assert.rejects(exportControlCheckDossier(db, outsider, risk.id, revised.id), { code: 'RISK_NOT_FOUND' });
    await assert.rejects(exportControlCheckDossier(db, { ...reviewer, companyId: 'b' }, risk.id, revised.id), { code: 'RISK_NOT_FOUND' });
    await assert.rejects(exportControlCheckDossier(null, { ...reviewer, role: 'warehouse' }, risk.id, revised.id), { code: 'CONTROL_CHECK_ACCESS_DENIED' });
    await assert.rejects(exportControlCheckDossier(db, reviewer, risk.id, randomUUID()), { code: 'CONTROL_CHECK_NOT_FOUND' });
    const otherMonth = await record(owner, { ...checkInput, period: '2026-12' });
    assert.equal(otherMonth.revision, 1);
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { period: '2026-11' })).checks, []);
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { status: 'ALL' })).checks.map(row => [row.id, row.status]),
      [[otherMonth.id, 'PENDING'], [revised.id, 'APPROVED']]);
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { period: '2027-01', status: 'ALL' })).checks, []);
    const filters = { period: '2026-11', status: 'APPROVED' };
    const exportedQueue = await exportControlCheckQueue(db, reviewer, filters);
    assert.deepEqual(exportedQueue, { schemaVersion: 1, ...await listControlCheckQueue(db, reviewer, filters) });
    assert.deepEqual(exportedQueue.checks.map(row => [row.id, row.evidenceReference, row.reviewNote]),
      [[revised.id, 'EVID-002', 'Amostra e documento revisados.']]);
    assert.deepEqual((await exportControlCheckQueue(db, owner)).checks.map(row => row.id), [otherMonth.id]);
    assert.deepEqual((await exportControlCheckQueue(db, outsider, filters)).checks, []);
    assert.deepEqual((await exportControlCheckQueue(db, { ...reviewer, companyId: 'b' }, filters)).checks, []);
    await assert.rejects(exportControlCheckQueue(null, { ...reviewer, role: 'warehouse' }, filters), { code: 'CONTROL_CHECK_ACCESS_DENIED' });
    await assert.rejects(exportControlCheckQueue(null, reviewer, { ...filters, status: 'MISSING' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_STATUS' });
    await assert.rejects(listControlCheckQueue(null, reviewer, { outcome: 'MISSING' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_OUTCOME' });
    await assert.rejects(listControlCheckQueue(null, reviewer, { controlCode: 'PRAZO%' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_CODE' });
    await review(reviewer, otherMonth.id, 'approve');
    const followUp = { status: 'ALL', outcome: 'INEFFECTIVE', controlCode: 'prazo-01' };
    const ineffective = await listControlCheckQueue(db, reviewer, followUp);
    assert.equal(ineffective.controlCode, 'PRAZO-01');
    assert.deepEqual(ineffective.summary, { total: '1', effective: '0', ineffective: '1', approvedIneffective: '1', failedSamples: '1' });
    assert.deepEqual(ineffective.checks.map(row => row.id), [otherMonth.id]);
    assert.deepEqual(await exportControlCheckQueue(db, reviewer, followUp), { schemaVersion: 1, ...ineffective });
    const minimumFailures = { status: 'APPROVED', minFailedSamples: '1', limit: '1' };
    const minimumPage = await listControlCheckQueue(db, reviewer, minimumFailures);
    assert.equal(minimumPage.minFailedSamples, 1);
    assert.equal(minimumPage.summary.total, '1');
    assert.deepEqual(minimumPage.checks.map(row => row.id), [otherMonth.id]);
    assert.deepEqual(await exportControlCheckQueue(db, reviewer, minimumFailures), { schemaVersion: 1, ...minimumPage });
    assert.equal((await listControlCheckQueue(db, reviewer, { ...minimumFailures, minFailedSamples: '2' })).summary.total, '0');
    assert.equal((await listControlCheckQueue(db, outsider, minimumFailures)).summary.total, '0');
    for (const minFailedSamples of ['-1', '1.5', '1000001', ['0', '1']]) {
      await assert.rejects(listControlCheckQueue(null, reviewer, { minFailedSamples }),
        { code: 'CONTROL_CHECK_INVALID_QUEUE_MIN_FAILED_SAMPLES' });
    }
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { ...followUp, status: 'OPEN' })).checks, []);
    const evidenceSelection = { ...filters, evidenceReference: ' evid-002 ', limit: '1' };
    const evidencePage = await listControlCheckQueue(db, reviewer, evidenceSelection);
    assert.equal(evidencePage.evidenceReference, 'evid-002');
    assert.equal(evidencePage.limit, 1);
    assert.equal(evidencePage.nextCursor, null);
    assert.deepEqual(evidencePage.checks.map(row => row.id), [revised.id]);
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { ...evidenceSelection, status: 'ALL', evidenceReference: 'EVID-001' })).checks, []);
    assert.deepEqual((await listControlCheckQueue(db, reviewer, { ...evidenceSelection, evidenceReference: 'EVID%' })).checks, []);
    await assert.rejects(listControlCheckQueue(null, reviewer, { cursor: 'inválido' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_CURSOR' });
    await assert.rejects(listControlCheckQueue(null, reviewer, { limit: '101' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_LIMIT' });
    const rollback = new Error('Descartar amostra da fila');
    await assert.rejects(transaction(db, async client => {
      await client.query(`INSERT INTO erp_control_check (id, company_id, branch_id, risk_id, control_code, period,
        revision, sample_count, passed_count, method, evidence_reference, created_by)
        SELECT gen_random_uuid(), $1, $2, $3, 'COB-' || counter, '2027-01-01', 1, 1, 1, 'Amostra', 'EVID', $4
        FROM generate_series(1, 101) AS counter`, [owner.companyId, owner.branchId, risk.id, owner.id]);
      const all = await listControlCheckQueue(client, reviewer, { status: 'ALL' });
      assert.equal(all.truncated, true);
      assert.equal(all.summary.total, '103');
      assert.equal(all.summary.approvedIneffective, '1');
      assert.ok(!all.checks.some(row => row.id === otherMonth.id));
      const nextSelection = { status: 'ALL', cursor: all.nextCursor };
      const next = await listControlCheckQueue(client, reviewer, nextSelection);
      assert.equal(next.nextCursor, null);
      assert.equal(next.truncated, false);
      assert.deepEqual(next.summary, all.summary);
      assert.deepEqual(next.checks.slice(1).map(row => row.id), [otherMonth.id, revised.id]);
      assert.equal(new Set([...all.checks, ...next.checks].map(row => row.id)).size, 103);
      assert.deepEqual(await exportControlCheckQueue(client, reviewer, nextSelection), { schemaVersion: 1, ...next });
      assert.equal((await listControlCheckQueue(client, outsider, nextSelection)).summary.total, '0');
      const scopedFollowUp = await listControlCheckQueue(client, reviewer, { status: 'ALL', outcome: 'INEFFECTIVE' });
      assert.deepEqual(scopedFollowUp.checks.map(row => row.id), [otherMonth.id]);
      throw rollback;
    }), error => error === rollback);
    const { checks, truncated } = await listControlChecks(db, { ...owner, role: 'controller' }, risk.id, { period: '2026-11' });
    assert.equal(truncated, false);
    assert.deepEqual(checks.map(row => [row.revision, row.outcome, row.status, row.evidenceReference]), [
      [2, 'EFFECTIVE', 'APPROVED', 'EVID-002'], [1, 'INEFFECTIVE', 'CHANGES_REQUESTED', 'EVID-001'],
    ]);
    assert.deepEqual((await listControlChecks(db, reviewer, risk.id, filters)).checks.map(row => row.id), [revised.id]);
    assert.deepEqual((await listControlChecks(db, reviewer, risk.id, { ...filters, status: 'CHANGES_REQUESTED' })).checks.map(row => row.id), [check.id]);
    assert.deepEqual(await listControlChecks(db, reviewer, risk.id, { ...filters, status: 'PENDING' }), { checks: [], truncated: false });
    await assert.rejects(listControlChecks(db, reviewer, risk.id, { ...filters, status: 'ALL' }), { code: 'CONTROL_CHECK_INVALID_STATUS' });
    await assert.rejects(listControlChecks(db, outsider, risk.id, filters), { code: 'RISK_NOT_FOUND' });
    await assert.rejects(db.query('DELETE FROM erp_control_check_review'), /append-only/);
    await assert.rejects(db.query("UPDATE erp_control_check SET method = 'Substituição'"), /append-only/);
    assert.equal((await getRisk(db, owner, risk.id)).version, audited.version);
  });

  await t.test('gera uma única programação por competência com recorrência aprovada e histórico de origem', async () => {
    function schedule(period) {
      return transaction(db, client => createControlTestSchedule(client, owner, risk.id, { period, controlCode: 'REC-TEST',
        evidenceReference: 'PLANO-REC-01', reason: 'Programação-base da recorrência' }));
    }
    const base = await schedule('2026-10');
    const input = { scheduleId: base.id, intervalMonths: 3, endsIn: '2027-10', reason: 'Teste trimestral' };
    const propose = (actor = owner, overrides = {}) => transaction(db, client => createControlTestRecurrence(client, actor, risk.id, { ...input, ...overrides }));
    await assert.rejects(propose(), { code: 'CONTROL_TEST_RECURRENCE_ANCHOR_NOT_APPROVED' });
    await transaction(db, client => reviewControlTestSchedule(client, reviewer, risk.id, base.id, { decision: 'approve', note: 'Programação conferida' }));
    const recurrence = await propose();
    assert.equal(recurrence.status, 'PENDING');
    assert.ok((await listControlTestRecurrences(db, reviewer, { status: 'PENDING' })).recurrences.some(row => row.id === recurrence.id));
    assert.deepEqual((await listControlTestRecurrences(db, outsider)).recurrences, []);
    await assert.rejects(propose(), { code: 'CONTROL_TEST_RECURRENCE_CONFLICT' });
    const generate = (period, actor = owner) => transaction(db, client => generateRecurringControlTest(client, actor, risk.id, recurrence.id, { period }));
    await assert.rejects(generate('2027-01'), { code: 'CONTROL_TEST_RECURRENCE_NOT_APPROVED' });
    const review = actor => transaction(db, client => reviewControlTestRecurrence(client, actor, risk.id, recurrence.id, {
      decision: 'approve', note: 'Cadência e janela conferidas',
    }));
    await assert.rejects(review({ ...reviewer, id: owner.id }), { code: 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED' });
    assert.equal((await review(reviewer)).status, 'APPROVED');
    const registry = await listControlTestRecurrences(db, reviewer);
    const exported = await exportControlTestRecurrences(db, reviewer);
    assert.deepEqual(exported, { schemaVersion: 1, ...registry });
    const approved = await listControlTestRecurrences(db, reviewer, { status: 'APPROVED' });
    assert.deepEqual(await exportControlTestRecurrences(db, reviewer, { status: 'APPROVED' }),
      { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approved });
    assert.ok(approved.recurrences.some(row => row.id === recurrence.id));
    assert.ok(approved.recurrences.every(row => row.status === 'APPROVED'));
    const pageFilters = { status: 'APPROVED', riskId: risk.id, controlCode: ' rec-test ', limit: '1' };
    const recurrencePage = await listControlTestRecurrences(db, reviewer, pageFilters);
    assert.deepEqual(recurrencePage, { recurrences: [recurrencePage.recurrences[0]], total: '1', truncated: false, nextCursor: null });
    assert.equal(recurrencePage.recurrences[0].id, recurrence.id);
    const afterRule = { ...pageFilters, cursor: recurrence.id };
    assert.deepEqual(await exportControlTestRecurrences(db, reviewer, afterRule), {
      schemaVersion: 1, filters: { ...afterRule, controlCode: 'REC-TEST', limit: 1 }, recurrences: [], total: '1', truncated: false, nextCursor: null,
    });
    const aligned = { ...pageFilters, occurrencePeriod: '2027-10', intervalMonths: '3' };
    assert.deepEqual(await listControlTestRecurrences(db, reviewer, aligned), recurrencePage);
    assert.deepEqual(await exportControlTestRecurrences(db, reviewer, { ...aligned, cursor: recurrence.id }), {
      schemaVersion: 1, filters: { ...aligned, controlCode: 'REC-TEST', intervalMonths: 3, limit: 1, cursor: recurrence.id },
      recurrences: [], total: '1', truncated: false, nextCursor: null,
    });
    for (const occurrencePeriod of ['2026-10', '2027-02', '2028-01']) {
      assert.equal((await listControlTestRecurrences(db, reviewer, { ...aligned, occurrencePeriod })).total, '0');
    }
    assert.equal((await listControlTestRecurrences(db, reviewer, { ...aligned, intervalMonths: '1' })).total, '0');
    assert.equal((await listControlTestRecurrences(db, outsider, aligned)).total, '0');
    await assert.rejects(listControlTestRecurrences(db, reviewer, { intervalMonths: '03' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_INTERVAL' });
    await assert.rejects(listControlTestRecurrences(db, reviewer, { occurrencePeriod: '2027-13' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_PERIOD' });
    await assert.rejects(listControlTestRecurrences(db, outsider, afterRule), { code: 'CONTROL_TEST_RECURRENCE_INVALID_CURSOR' });
    assert.ok(!(await listControlTestRecurrences(db, reviewer, { status: 'PENDING' })).recurrences.some(row => row.id === recurrence.id));
    assert.deepEqual(await listControlTestRecurrences(db, outsider, { status: 'APPROVED' }), { recurrences: [], truncated: false });
    await assert.rejects(listControlTestRecurrences(db, reviewer, { status: 'UNKNOWN' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_STATUS' });
    const exportedRule = exported.recurrences.find(row => row.id === recurrence.id);
    assert.equal(exportedRule.status, 'APPROVED');
    assert.equal(exportedRule.reviewedBy, reviewer.id);
    assert.equal(exportedRule.evidenceReference, 'PLANO-REC-01');
    assert.deepEqual(await exportControlTestRecurrences(db, outsider), { schemaVersion: 1, recurrences: [], truncated: false });
    assert.deepEqual(await exportControlTestRecurrences(db, { ...reviewer, companyId: 'b' }),
      { schemaVersion: 1, recurrences: [], truncated: false });
    await assert.rejects(exportControlTestRecurrences(db, { ...reviewer, role: 'warehouse' }),
      { code: 'CONTROL_TEST_RECURRENCE_ACCESS_DENIED' });
    await assert.rejects(review(reviewer), { code: 'CONTROL_TEST_RECURRENCE_ALREADY_REVIEWED' });
    await assert.rejects(generate('2027-01', { ...owner, branchId: 'mg' }), { code: 'CONTROL_TEST_RECURRENCE_NOT_FOUND' });
    for (const period of ['2026-10', '2027-02', '2028-01']) {
      await assert.rejects(generate(period), { code: 'CONTROL_TEST_RECURRENCE_INVALID_OCCURRENCE' });
    }
    const pair = await Promise.all([generate('2027-01'), generate('2027-01')]);
    assert.equal(pair[0].scheduleId, pair[1].scheduleId);
    assert.deepEqual(pair.map(result => result.created).sort(), [false, true]);
    const { rows: [generated] } = await db.query('SELECT recurrence_id, status FROM erp_control_test_schedule WHERE id = $1', [pair[0].scheduleId]);
    assert.deepEqual(generated, { recurrence_id: recurrence.id, status: 'PENDING' });
    const generatedDossier = await exportControlTestScheduleDossier(db, reviewer, risk.id, pair[0].scheduleId);
    assert.equal(generatedDossier.schedule.status, 'PENDING');
    assert.equal(generatedDossier.recurrence.id, recurrence.id);
    assert.equal(generatedDossier.recurrence.anchorScheduleId, base.id);
    assert.equal(generatedDossier.recurrence.intervalMonths, 3);
    assert.equal(generatedDossier.recurrence.reviewedBy, reviewer.id);
    assert.equal(generatedDossier.verification, null);
    await assert.rejects(exportControlTestScheduleDossier(db, outsider, risk.id, pair[0].scheduleId),
      { code: 'CONTROL_TEST_SCHEDULE_NOT_FOUND' });
    await assert.rejects(exportControlTestScheduleDossier(db, { ...reviewer, role: 'warehouse' }, risk.id, pair[0].scheduleId),
      { code: 'CONTROL_TEST_SCHEDULE_ACCESS_DENIED' });
    await assert.rejects(exportControlTestScheduleDossier(db, reviewer, randomUUID(), pair[0].scheduleId),
      { code: 'CONTROL_TEST_SCHEDULE_NOT_FOUND' });
    await schedule('2027-04');
    await assert.rejects(generate('2027-04'), { code: 'CONTROL_TEST_SCHEDULE_CONFLICT' });
    await assert.rejects(db.query('DELETE FROM erp_control_test_recurrence WHERE id = $1', [recurrence.id]), { code: '55000' });

    const bounds = { from: '2027-01', to: '2027-10' };
    const preview = (actor = owner, range = bounds) => previewRecurringControlTestBatch(db, actor, risk.id, recurrence.id, range);
    const generateBatch = () => transaction(db, client => generateRecurringControlTestBatch(client, owner, risk.id, recurrence.id, bounds));
    const statuses = result => result.occurrences.map(row => [row.period, row.status]);
    await assert.rejects(preview({ ...owner, id: 'other-owner' }), { code: 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED' });
    await assert.rejects(preview(owner, { from: '2026-10', to: '2027-10' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_BATCH' });
    await assert.rejects(preview(owner, { from: '2026-10', to: '2027-01' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_BATCH' });
    assert.deepEqual(await preview(owner, { from: '2027-02', to: '2027-03' }), { from: '2027-02', to: '2027-03', occurrences: [] });
    const expected = [['2027-01', 'EXISTING'], ['2027-04', 'CONFLICT'], ['2027-07', 'READY'], ['2027-10', 'READY']];
    assert.deepEqual(statuses(await preview()), expected);
    assert.deepEqual(statuses(await preview()), expected);
    const batches = await Promise.all([generateBatch(), generateBatch()]);
    assert.deepEqual(batches.map(batch => batch.occurrences.filter(row => row.status === 'CREATED').length).sort(), [0, 2]);
    assert.deepEqual(batches[0].occurrences.map(row => row.scheduleId), batches[1].occurrences.map(row => row.scheduleId));
    assert.deepEqual(statuses(await preview()), expected.map(([period, status]) => [period, status === 'READY' ? 'EXISTING' : status]));
    const conflict = (await preview()).occurrences.find(row => row.status === 'CONFLICT');
    const { rows: [manual] } = await db.query('SELECT recurrence_id FROM erp_control_test_schedule WHERE id = $1', [conflict.scheduleId]);
    assert.equal(manual.recurrence_id, null);

    const secondBase = await transaction(db, client => createControlTestSchedule(client, owner, risk.id, { period: '2026-10', controlCode: 'REC-SECOND',
      evidenceReference: 'PLANO-REC-02', reason: 'Segunda programação da filial' }));
    await transaction(db, client => reviewControlTestSchedule(client, reviewer, risk.id, secondBase.id, { decision: 'approve', note: 'Programação conferida' }));
    const secondRule = await propose(owner, { scheduleId: secondBase.id });
    await transaction(db, client => reviewControlTestRecurrence(client, reviewer, risk.id, secondRule.id,
      { decision: 'approve', note: 'Segunda recorrência conferida' }));
    const filter = { period: '2027-04' };
    const branchPreview = (actor = owner, query = filter) => previewBranchRecurringControlTests(db, actor, query);
    const branchGenerate = () => transaction(db, client => generateBranchRecurringControlTests(client, owner, filter));
    await assert.rejects(branchPreview(reviewer), { code: 'CONTROL_TEST_RECURRENCE_ACCESS_DENIED' });
    await assert.rejects(branchPreview(owner, { ...filter, cursor: 'invalid' }), { code: 'CONTROL_TEST_RECURRENCE_INVALID_BRANCH_BATCH' });
    const emptyBranch = await branchPreview({ ...owner, id: 'another-owner' });
    assert.deepEqual(emptyBranch.occurrences, []);
    assert.deepEqual(emptyBranch.summary, { total: '0', ready: '0', existing: '0', conflict: '0' });
    assert.deepEqual((await branchPreview({ ...owner, branchId: 'mg' })).occurrences, []);
    assert.deepEqual((await branchPreview(owner, { period: '2027-02' })).occurrences, []);
    const firstPage = await branchPreview(owner, { ...filter, limit: '1' });
    const lastPage = await branchPreview(owner, { ...filter, limit: 1, cursor: firstPage.nextCursor });
    assert.equal(firstPage.truncated, true);
    assert.equal(lastPage.nextCursor, null);
    assert.deepEqual(firstPage.summary, { total: '2', ready: '1', existing: '0', conflict: '1' });
    assert.deepEqual(lastPage.summary, firstPage.summary);
    assert.deepEqual(lastPage.filters, { limit: 1, cursor: firstPage.nextCursor });
    assert.deepEqual([...firstPage.occurrences, ...lastPage.occurrences].map(row => row.status).sort(), ['CONFLICT', 'READY']);
    const branchBatches = await Promise.all([branchGenerate(), branchGenerate()]);
    assert.deepEqual(branchBatches.map(result => result.occurrences.find(row => row.recurrenceId === secondRule.id).status).sort(), ['CREATED', 'EXISTING']);
    assert.ok(branchBatches.every(result => result.occurrences.find(row => row.recurrenceId === recurrence.id).scheduleId === conflict.scheduleId));
    assert.deepEqual((await branchPreview()).summary, { total: '2', ready: '0', existing: '1', conflict: '1' });
  });

  await t.test('programa competências explícitas e acompanha somente a revisão vigente do teste correspondente', async () => {
    const input = { controlCode: 'prazo-01', period: '2027-01', reason: 'Repetir a amostra no início da operação', evidenceReference: 'PLANO-27' };
    const propose = (actor, data = input) => transaction(db, client => createControlTestSchedule(client, actor, risk.id, data));
    const decide = (actor, id, decision) => transaction(db, client => reviewControlTestSchedule(client, actor, risk.id, id, { decision, note: 'Planejamento conferido.' }));
    const list = async (actor = reviewer, period = input.period) => (await listControlTestSchedules(db, actor, { period })).schedules;

    assert.ok(!(await listControlTestSchedules(db, reviewer)).schedules.some(item => item.controlCode === 'PRAZO-01'));
    await assert.rejects(propose({ ...owner, id: 'wrong-owner' }), { code: 'CONTROL_TEST_SCHEDULE_ASSIGNMENT_REQUIRED' });
    await assert.rejects(propose(owner, { ...input, period: '2027-00' }), { code: 'CONTROL_TEST_SCHEDULE_INVALID_PERIOD' });
    const proposals = await Promise.allSettled([propose(owner), propose(owner)]);
    const first = proposals.find(result => result.status === 'fulfilled').value;
    assert.equal(proposals.find(result => result.status === 'rejected').reason.code, 'CONTROL_TEST_SCHEDULE_CONFLICT');
    assert.equal(first.fulfillment, 'NOT_ACTIVE');
    await assert.rejects(decide({ ...reviewer, id: 'wrong-reviewer' }, first.id, 'approve'), { code: 'CONTROL_TEST_SCHEDULE_ASSIGNMENT_REQUIRED' });
    assert.equal((await decide(reviewer, first.id, 'reject')).status, 'REJECTED');

    const requested = await propose(owner);
    const approvals = await Promise.allSettled([decide(reviewer, requested.id, 'approve'), decide(reviewer, requested.id, 'approve')]);
    assert.equal(approvals.find(result => result.status === 'rejected').reason.code, 'CONTROL_TEST_SCHEDULE_ALREADY_REVIEWED');
    assert.equal(approvals.find(result => result.status === 'fulfilled').value.fulfillment, 'AWAITING_TEST');
    const current = async () => (await list()).find(row => row.id === requested.id);
    assert.deepEqual(await list(reviewer, '2026-12'), []);
    assert.deepEqual(await list(outsider), []);
    assert.deepEqual(await list({ ...reviewer, companyId: 'b' }), []);

    const scheduleFilter = { period: input.period };
    const exported = await exportControlTestSchedules(db, reviewer, scheduleFilter);
    assert.deepEqual(exported, { schemaVersion: 1, filters: scheduleFilter,
      ...await listControlTestSchedules(db, reviewer, scheduleFilter) });
    assert.deepEqual(exported.schedules.filter(row => row.controlCode === 'PRAZO-01').map(row => row.status).sort(), ['APPROVED', 'REJECTED']);
    assert.equal(exported.schedules.find(row => row.id === requested.id).reviewNote, 'Planejamento conferido.');
    const schedulePageFilters = { ...scheduleFilter, controlCode: ' prazo-01 ', limit: '1' };
    const schedulePage = await listControlTestSchedules(db, reviewer, schedulePageFilters);
    assert.equal(schedulePage.total, '2');
    assert.equal(schedulePage.truncated, true);
    assert.deepEqual(schedulePage.schedules.map(row => row.id), [requested.id]);
    const schedulePageCursor = schedulePage.nextCursor.toUpperCase();
    const scheduleTail = await exportControlTestSchedules(db, reviewer, { ...schedulePageFilters, cursor: schedulePageCursor });
    assert.equal(scheduleTail.total, '2');
    assert.equal(scheduleTail.nextCursor, null);
    assert.deepEqual(scheduleTail.schedules.map(row => row.id), [first.id]);
    assert.deepEqual(scheduleTail.filters, { ...scheduleFilter, controlCode: 'PRAZO-01', limit: 1, cursor: requested.id });
    await assert.rejects(listControlTestSchedules(db, outsider, { ...schedulePageFilters, cursor: schedulePageCursor }),
      { code: 'CONTROL_TEST_SCHEDULE_INVALID_CURSOR' });
    const reviewedFilter = { period: input.period, status: 'APPROVED' };
    const reviewed = await listControlTestSchedules(db, reviewer, reviewedFilter);
    assert.deepEqual(reviewed.schedules.filter(row => row.controlCode === 'PRAZO-01').map(row => row.id), [requested.id]);
    assert.deepEqual(await exportControlTestSchedules(db, reviewer, reviewedFilter),
      { schemaVersion: 1, filters: reviewedFilter, ...reviewed });
    const pendingTestSelection = { ...reviewedFilter, riskId: risk.id.toUpperCase(), controlCode: ' prazo-01 ', fulfillment: 'AWAITING_TEST' };
    const pendingTestSchedules = await listControlTestSchedules(db, reviewer, pendingTestSelection);
    assert.deepEqual(pendingTestSchedules.schedules.map(row => row.id), [requested.id]);
    assert.deepEqual(await exportControlTestSchedules(db, reviewer, pendingTestSelection), {
      schemaVersion: 1, filters: { ...pendingTestSelection, riskId: risk.id, controlCode: 'PRAZO-01' }, ...pendingTestSchedules,
    });
    assert.deepEqual(await listControlTestSchedules(db, outsider, pendingTestSelection), { schedules: [], truncated: false });
    await assert.rejects(listControlTestSchedules(db, reviewer, { fulfillment: 'INVALID' }), { code: 'CONTROL_TEST_SCHEDULE_INVALID_FULFILLMENT' });
    assert.ok((await listControlTestSchedules(db, reviewer, { ...reviewedFilter, status: 'REJECTED' }))
      .schedules.some(row => row.id === first.id));
    assert.deepEqual((await listControlTestSchedules(db, reviewer, { ...reviewedFilter, period: '2026-12' })).schedules, []);
    assert.deepEqual((await exportControlTestSchedules(db, outsider, reviewedFilter)).schedules, []);
    await assert.rejects(exportControlTestSchedules(db, reviewer, { ...reviewedFilter, status: 'INVALID' }),
      { code: 'CONTROL_TEST_SCHEDULE_INVALID_STATUS' });
    assert.deepEqual((await exportControlTestSchedules(db, outsider, scheduleFilter)).schedules, []);
    assert.deepEqual((await exportControlTestSchedules(db, { ...reviewer, companyId: 'b' }, scheduleFilter)).schedules, []);
    await assert.rejects(exportControlTestSchedules(db, { ...reviewer, role: 'requester' }, scheduleFilter), { code: 'CONTROL_TEST_SCHEDULE_ACCESS_DENIED' });
    await assert.rejects(exportControlTestSchedules(db, reviewer, { period: '2027-13' }), { code: 'CONTROL_TEST_SCHEDULE_INVALID_PERIOD' });

    const record = () => transaction(db, client => createControlCheck(client, owner, risk.id, { controlCode: input.controlCode,
      period: input.period, sampleCount: 1, passedCount: 1, method: 'Amostra da competência', evidenceReference: 'TESTE-27' }));
    const review = (id, decision) => transaction(db, client => reviewControlCheck(client, reviewer, risk.id, id, { decision, note: 'Amostra conferida.' }));
    const test = await record();
    assert.equal((await current()).fulfillment, 'IN_REVIEW');
    await review(test.id, 'changes_requested');
    assert.equal((await current()).fulfillment, 'REWORK');
    const revised = await record();
    await review(revised.id, 'approve');
    const fulfilled = await current();
    assert.equal(fulfilled.checkId, revised.id);
    assert.equal(fulfilled.fulfillment, 'TEST_REVIEWED');
    const scheduleDossier = await exportControlTestScheduleDossier(db, reviewer, risk.id, fulfilled.id);
    const testDossier = await exportControlCheckDossier(db, reviewer, risk.id, revised.id);
    assert.deepEqual(scheduleDossier, {
      schemaVersion: 1, companyId: owner.companyId, branchId: owner.branchId, schedule: fulfilled, recurrence: null,
      verification: { check: testDossier.check, previousRevision: testDossier.previousRevision },
    });
    assert.equal(scheduleDossier.verification.previousRevision.id, test.id);
    assert.deepEqual((await listControlTestSchedules(db, reviewer, pendingTestSelection)).schedules, []);
    assert.deepEqual((await listControlTestSchedules(db, reviewer, { ...pendingTestSelection, fulfillment: 'TEST_REVIEWED' })).schedules
      .map(row => row.checkId), [revised.id]);
    await assert.rejects(db.query('UPDATE erp_control_test_schedule SET reason = $1 WHERE id = $2', ['Mudança', first.id]), { code: '55000' });
  });

  await t.test('classifica o atraso pelo último dia local da competência e pela revisão vigente', async () => {
    const period = '2020-02';
    const query = { period };
    const overdue = (options = query, actor = reviewer) => listOverdueControlTestSchedules(db, actor, options);
    const propose = (controlCode, scheduledPeriod = period) => transaction(db, client => createControlTestSchedule(client, owner, risk.id, {
      controlCode, period: scheduledPeriod, reason: 'Programação proposta', evidenceReference: 'TESTE-ATRASO',
    }));
    const approve = schedule => transaction(db, client => reviewControlTestSchedule(client, reviewer, risk.id, schedule.id,
      { decision: 'approve', note: 'Programação aprovada.' }));
    const pending = await propose('ATRASO-PENDENTE');
    const absent = await approve(await propose('ATRASO-SEM-TESTE'));
    const stillOpen = await approve(await propose('ATRASO-FUTURO', '2099-01'));
    assert.ok(!(await overdue()).schedules.some(row => row.id === pending.id));
    assert.ok(!(await overdue({ period: stillOpen.period })).schedules.some(row => row.id === stillOpen.id));
    const { schedules: [row], asOf, timeZone } = await overdue();
    assert.deepEqual([row.id, row.fulfillment, row.dueOn, timeZone], [absent.id, 'AWAITING_TEST', '2020-02-29', 'America/Sao_Paulo']);
    assert.equal(row.daysOverdue, (Date.parse(asOf) - Date.parse(row.dueOn)) / 86_400_000);

    await approve(await propose('ATRASO-COM-TESTE'));
    const record = () => transaction(db, client => createControlCheck(client, owner, risk.id, { controlCode: 'ATRASO-COM-TESTE',
      period, sampleCount: 1, passedCount: 1, method: 'Inspeção manual', evidenceReference: 'AMOSTRA-ATRASO' }));
    const decide = (checkId, decision) => transaction(db, client => reviewControlCheck(client, reviewer, risk.id, checkId,
      { decision, note: 'Evidência analisada.' }));
    const first = await record();
    assert.deepEqual((await overdue({ ...query, status: 'IN_REVIEW' })).schedules.map(item => item.checkId), [first.id]);
    const limitedOptions = { ...query, limit: '1' };
    const limited = await overdue(limitedOptions);
    assert.equal(limited.truncated, true);
    assert.equal(limited.nextCursor, `${period}/${limited.schedules[0].id}`);
    const nextOptions = { ...limitedOptions, cursor: limited.nextCursor };
    const nextPage = await overdue(nextOptions);
    assert.deepEqual([...limited.schedules, ...nextPage.schedules], (await overdue()).schedules);
    assert.equal(nextPage.truncated, false);
    assert.equal(nextPage.nextCursor, undefined);
    assert.deepEqual((await overdue(nextOptions, outsider)).schedules, []);
    assert.deepEqual(await exportOverdueControlTestSchedules(db, reviewer, nextOptions), {
      schemaVersion: 1, ...nextPage, filters: { period, status: null, limit: 1, cursor: limited.nextCursor },
    });
    await assert.rejects(overdue({ ...query, cursor: '0000-02/not-a-schedule' }), { code: 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_CURSOR' });
    assert.deepEqual(JSON.parse(JSON.stringify(await exportOverdueControlTestSchedules(db, reviewer, limitedOptions))), {
      schemaVersion: 1, ...limited, filters: { period, status: null, limit: 1 },
    });
    const measuredOptions = { ...limitedOptions, summary: '1', minOverdueDays: String(row.daysOverdue) };
    const measured = await overdue(measuredOptions);
    assert.deepEqual(measured.summary, { total: '2', byFulfillment: [
      { fulfillment: 'AWAITING_TEST', count: '1', maximumDaysOverdue: row.daysOverdue },
      { fulfillment: 'IN_REVIEW', count: '1', maximumDaysOverdue: row.daysOverdue },
    ] });
    const measuredNext = await exportOverdueControlTestSchedules(db, reviewer, { ...measuredOptions, cursor: measured.nextCursor });
    assert.deepEqual(measuredNext.summary, measured.summary);
    assert.equal(measuredNext.filters.minOverdueDays, row.daysOverdue);
    const excluded = await overdue({ ...measuredOptions, minOverdueDays: row.daysOverdue + 1 });
    assert.deepEqual(excluded.schedules, []);
    assert.deepEqual(excluded.summary, { total: '0', byFulfillment: [] });
    assert.deepEqual((await overdue(measuredOptions, outsider)).summary, excluded.summary);
    await assert.rejects(overdue({ ...query, minOverdueDays: '0' }), { code: 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_DAYS' });
    await decide(first.id, 'changes_requested');
    assert.deepEqual((await overdue({ ...query, status: 'REWORK' })).schedules.map(item => item.checkId), [first.id]);
    const reworkFilters = { ...query, status: 'REWORK' };
    assert.deepEqual(await exportOverdueControlTestSchedules(db, reviewer, reworkFilters), {
      schemaVersion: 1, ...await overdue(reworkFilters), filters: { ...reworkFilters, limit: 100 },
    });
    assert.deepEqual((await exportOverdueControlTestSchedules(db, outsider, reworkFilters)).schedules, []);
    assert.deepEqual((await exportOverdueControlTestSchedules(db, { ...reviewer, companyId: 'b' }, reworkFilters)).schedules, []);
    const current = await record();
    assert.deepEqual((await overdue({ ...query, status: 'IN_REVIEW' })).schedules.map(item => item.checkId), [current.id]);
    await decide(current.id, 'approve');
    assert.deepEqual((await overdue()).schedules.map(item => item.id), [absent.id]);
    assert.deepEqual((await overdue(query, outsider)).schedules, []);
    assert.deepEqual((await overdue(query, { ...reviewer, companyId: 'b' })).schedules, []);

  });

  const originalOpenIds = (await listRisks(db, reviewer, { status: 'OPEN' })).risks.map(row => row.id);
  const syntheticIds = Array.from({ length: 101 }, (_, index) => `abcdef12-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
  const expectedOpenIds = [...originalOpenIds, ...syntheticIds].sort();
  await db.query(`INSERT INTO erp_risk_register (id, company_id, branch_id, title, description, likelihood, impact, owner_id, reviewer_id)
    SELECT id, 'a', 'sp', 'Risco de teste', 'Conferência de paginação', 4, 3, 'owner', 'reviewer' FROM unnest($1::uuid[]) AS ids(id)`,
  [syntheticIds]);
  const first = await listRisks(db, reviewer, { status: 'OPEN' });
  assert.equal(first.risks.length, 100);
  assert.deepEqual(first.risks.map(row => row.id), expectedOpenIds.slice(0, 100));
  assert.equal(first.nextCursor, expectedOpenIds[99]);
  assert.deepEqual(await exportRisks(db, reviewer, { status: 'OPEN' }), {
    schemaVersion: 1, filters: { status: 'OPEN', cursor: null }, ...first,
  });
  const nextFilters = { status: 'OPEN', cursor: first.nextCursor.toUpperCase() };
  const last = await exportRisks(db, reviewer, nextFilters);
  assert.deepEqual(last.filters, { status: 'OPEN', cursor: first.nextCursor });
  assert.deepEqual(last.risks.map(row => row.id), expectedOpenIds.slice(100));
  assert.equal(last.nextCursor, null);
  const riskSelection = { status: 'OPEN', title: ' RISCO DE TESTE ', riskId: syntheticIds.at(-1).toUpperCase() };
  const byTitle = await listRisks(db, reviewer, { title: ' RISCO DE TESTE ' });
  assert.deepEqual(byTitle.risks.map(row => row.id), syntheticIds.slice(0, 100));
  assert.equal(byTitle.nextCursor, syntheticIds[99]);
  const matchingRisk = await listRisks(db, reviewer, riskSelection);
  assert.deepEqual(matchingRisk.risks.map(row => row.id), [syntheticIds.at(-1)]);
  assert.ok(!first.risks.some(row => row.id === syntheticIds.at(-1)));
  assert.deepEqual(await exportRisks(db, reviewer, riskSelection), {
    schemaVersion: 1, filters: { status: 'OPEN', cursor: null, riskId: syntheticIds.at(-1), title: 'RISCO DE TESTE' }, ...matchingRisk,
  });
  assert.deepEqual((await listRisks(db, reviewer, { title: '%' })).risks, []);
  assert.deepEqual((await listRisks(db, outsider, riskSelection)).risks, []);
  const dossier = await exportRisk(db, reviewer, risk.id);
  assert.deepEqual(dossier, { schemaVersion: 1, risk: await getRisk(db, reviewer, risk.id) });
  assert.ok(dossier.risk.history.length > 1);
  await assert.rejects(exportRisk(db, outsider, risk.id), { code: 'RISK_NOT_FOUND' });
  assert.deepEqual((await exportRisks(db, outsider)).risks, []);
  assert.deepEqual((await exportRisks(db, { ...reviewer, companyId: 'b' })).risks, []);
  await assert.rejects(exportRisks(db, { ...reviewer, role: 'requester' }), { code: 'RISK_ACCESS_DENIED' });
  const initial = { ...risk, title: 'Risco de corte', createdAt: '2001-01-01T23:59:59.999Z', updatedAt: '2001-01-01T23:59:59.999Z' };
  await db.query(`INSERT INTO erp_risk_event (company_id, branch_id, risk_id, version, action, actor_id, after_snapshot, occurred_at)
    SELECT 'a', 'sp', id, 1, 'create', 'owner', $2::jsonb || jsonb_build_object('id', id), '2001-01-01T23:59:59.999999Z'
    FROM unnest($1::uuid[]) AS ids(id)`, [syntheticIds, initial]);
  const lastHistoricalId = syntheticIds.at(-1);
  await db.query(`INSERT INTO erp_risk_event (company_id, branch_id, risk_id, version, action, actor_id, after_snapshot, occurred_at)
    VALUES ('a', 'sp', $1, 2, 'mitigate', 'owner', $2, '2001-01-02T00:00:00Z')`, [lastHistoricalId,
    { ...initial, id: lastHistoricalId, version: 2, status: 'MITIGATING', mitigation: 'Mitigação após o corte', updatedAt: '2001-01-02T00:00:00Z' }]);
  const historicalSelection = { asOf: '2001-01-01', status: 'OPEN', minScore: 12 };
  const historicalFirst = await listRisks(db, reviewer, historicalSelection);
  assert.deepEqual(historicalFirst.risks.map(row => row.id), syntheticIds.slice(0, 100));
  assert.equal(historicalFirst.total, '101');
  const historicalLast = await exportRisks(db, reviewer, { ...historicalSelection, cursor: historicalFirst.nextCursor });
  assert.equal(historicalLast.filters.asOf, '2001-01-01');
  assert.equal(historicalLast.total, '101');
  assert.deepEqual(historicalLast.risks.map(row => [row.id, row.version, row.mitigation]), [[lastHistoricalId, 1, null]]);
  const matrixSelection = { ...historicalSelection, ownerId: ` ${initial.ownerId} `, reviewerId: initial.reviewerId, matrix: '1' };
  const matrixFirst = await listRisks(db, reviewer, matrixSelection);
  assert.deepEqual(matrixFirst, { ...historicalFirst, matrix: [{ likelihood: initial.likelihood, impact: initial.impact, count: '101' }] });
  const matrixLast = await exportRisks(db, reviewer, { ...matrixSelection, cursor: matrixFirst.nextCursor });
  assert.equal(matrixLast.filters.ownerId, initial.ownerId);
  assert.equal(matrixLast.filters.matrix, '1');
  assert.deepEqual(matrixLast.matrix, matrixFirst.matrix);
  assert.deepEqual(matrixLast.risks, historicalLast.risks);
  const nonMatchingReviewer = await listRisks(db, reviewer, { ...matrixSelection, reviewerId: 'outro-revisor' });
  assert.deepEqual(nonMatchingReviewer.matrix, []);
  assert.equal(nonMatchingReviewer.total, '0');
  assert.deepEqual((await listRisks(db, outsider, matrixSelection)).matrix, []);
  await assert.rejects(listRisks(null, reviewer, { matrix: '0' }), { code: 'INVALID_RISK_MATRIX' });
  const afterCutoff = await listRisks(db, reviewer, { asOf: '2001-01-02', review: 'PENDING' });
  assert.deepEqual(afterCutoff.risks.map(row => [row.id, row.version, row.status]), [[lastHistoricalId, 2, 'MITIGATING']]);
  assert.equal((await listRisks(db, outsider, historicalSelection)).total, '0');
  await assert.rejects(listRisks(null, reviewer, { asOf: '2001-02-29' }), { code: 'INVALID_RISK_REGISTRY_CUTOFF' });

  await t.test('recompõe revisões, pareceres e riscos até o corte inclusivo em UTC', async () => {
    const previous = randomUUID();
    await transaction(db, async client => {
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      await client.query(`INSERT INTO erp_control_check (id, company_id, branch_id, risk_id, control_code, period,
        revision, sample_count, passed_count, method, evidence_reference, created_by, created_at)
        VALUES ($1, 'a', 'sp', $2, 'CORTE', '2001-01-01', 1, 2, 1, 'Amostra', 'EVID-ANTERIOR', 'owner', '2001-01-01T23:59:59.999999Z'),
        (gen_random_uuid(), 'a', 'sp', $2, 'CORTE', '2001-01-01', 2, 2, 2, 'Amostra', 'EVID-NOVA', 'owner', '2001-01-03T00:00:00Z'),
        (gen_random_uuid(), 'a', 'sp', $2, 'CORTE-EXTRA', '2001-01-01', 1, 1, 1, 'Amostra', 'EVID-EXTRA', 'owner', '2001-01-01T23:59:59Z')`,
      [previous, lastHistoricalId]);
      await client.query(`INSERT INTO erp_control_check_review (check_id, created_by, decision, note, reviewed_by, reviewed_at)
        VALUES ($1, 'owner', 'changes_requested', 'Parecer posterior ao corte', 'reviewer', '2001-01-02T00:00:00Z')`, [previous]);
      const selection = { asOf: '2001-01-01', period: '2001-01', limit: '1' };
      const page = await listControlCheckQueue(client, reviewer, selection);
      assert.equal(page.summary.total, '2');
      assert.equal(page.summary.failedSamples, '1');
      assert.equal(page.checks[0].controlCode, 'CORTE-EXTRA');
      const next = { ...selection, cursor: page.nextCursor };
      const exported = await exportControlCheckQueue(client, reviewer, next);
      assert.equal(exported.asOf, selection.asOf);
      assert.deepEqual(exported.summary, page.summary);
      assert.deepEqual(exported.checks.map(row => [row.id, row.revision, row.status, row.reviewNote, row.riskTitle, row.riskStatus]),
        [[previous, 1, 'PENDING', null, 'Risco de corte', 'OPEN']]);
      const firstDossier = await exportControlCheckDossier(client, reviewer, lastHistoricalId, previous, { asOf: selection.asOf });
      assert.equal(firstDossier.asOf, selection.asOf);
      assert.equal(firstDossier.check.id, previous);
      assert.equal(firstDossier.check.status, 'PENDING');
      assert.deepEqual([firstDossier.check.reviewedAt, firstDossier.check.reviewedBy, firstDossier.check.reviewNote], [null, null, null]);
      assert.equal(firstDossier.previousRevision, null);
      const afterReview = await exportControlCheckDossier(client, reviewer, lastHistoricalId, previous, { asOf: '2001-01-02' });
      assert.equal(afterReview.check.status, 'CHANGES_REQUESTED');
      assert.equal(afterReview.check.reviewNote, 'Parecer posterior ao corte');
      await assert.rejects(exportControlCheckDossier(client, outsider, lastHistoricalId, previous, { asOf: selection.asOf }),
        { code: 'RISK_NOT_FOUND' });
      await assert.rejects(exportControlCheckDossier(client, reviewer, lastHistoricalId, previous, { asOf: '2001-02-29' }),
        { code: 'CONTROL_CHECK_INVALID_DOSSIER_CUTOFF' });
      const reviewed = await listControlCheckQueue(client, reviewer, { ...selection, asOf: '2001-01-02', status: 'CHANGES_REQUESTED' });
      assert.deepEqual(reviewed.checks.map(row => [row.id, row.reviewNote, row.riskStatus]),
        [[previous, 'Parecer posterior ao corte', 'MITIGATING']]);
      const revised = await listControlCheckQueue(client, reviewer, { ...selection, asOf: '2001-01-03', controlCode: 'CORTE' });
      assert.deepEqual(revised.checks.map(row => [row.revision, row.status, row.outcome]), [[2, 'PENDING', 'EFFECTIVE']]);
      const nextRevision = revised.checks[0].id;
      const revisedDossier = await exportControlCheckDossier(client, reviewer, lastHistoricalId, nextRevision, { asOf: revised.asOf });
      assert.equal(revisedDossier.check.revision, 2);
      assert.deepEqual(revisedDossier.previousRevision, afterReview.check);
      await assert.rejects(exportControlCheckDossier(client, reviewer, lastHistoricalId, nextRevision, { asOf: '2001-01-02' }),
        { code: 'CONTROL_CHECK_NOT_FOUND' });
      assert.equal((await listControlCheckQueue(client, outsider, selection)).summary.total, '0');
      assert.equal((await listControlCheckQueue(client, reviewer, { ...selection, asOf: '2000-12-31' })).summary.total, '0');

      const [approvedId, laterApprovalId, futureScheduleId] = Array.from({ length: 3 }, () => randomUUID());
      await client.query(`INSERT INTO erp_control_test_schedule (id, company_id, branch_id, risk_id, control_code, period,
        evidence_reference, reason, created_by, created_at)
        VALUES ($1, 'a', 'sp', $4, 'CORTE', '2001-01-01', 'PLANO-CORTE', 'Planejamento', 'owner', '2001-01-01T20:00:00Z'),
        ($2, 'a', 'sp', $4, 'CORTE-EXTRA', '2001-01-01', 'PLANO-EXTRA', 'Planejamento', 'owner', '2001-01-01T21:00:00Z'),
        ($3, 'a', 'sp', $4, 'CORTE-FUTURO', '2001-01-01', 'PLANO-FUTURO', 'Planejamento', 'owner', '2001-01-02T00:00:00Z')`,
      [approvedId, laterApprovalId, futureScheduleId, lastHistoricalId]);
      await client.query(`UPDATE erp_control_test_schedule SET status = 'APPROVED', reviewed_by = 'reviewer',
        review_note = 'Programação conferida', reviewed_at = CASE WHEN id = $1 THEN '2001-01-01T22:00:00Z'::timestamptz
          ELSE '2001-01-02T00:00:00Z'::timestamptz END WHERE id IN ($1, $2)`, [approvedId, laterApprovalId]);
      const schedulePage = await listControlTestSchedules(client, reviewer, selection);
      assert.equal(schedulePage.total, '2');
      assert.equal(schedulePage.nextCursor, laterApprovalId);
      assert.deepEqual(schedulePage.schedules.map(row => [row.id, row.status, row.reviewNote, row.checkId, row.fulfillment]),
        [[laterApprovalId, 'PENDING', null, null, 'NOT_ACTIVE']]);
      const tailSelection = { ...selection, cursor: schedulePage.nextCursor };
      const scheduleTail = await exportControlTestSchedules(client, reviewer, tailSelection);
      assert.deepEqual(scheduleTail.filters, { ...tailSelection, limit: 1 });
      assert.deepEqual(scheduleTail.schedules.map(row => [row.id, row.riskTitle, row.status, row.checkId, row.fulfillment]),
        [[approvedId, 'Risco de corte', 'APPROVED', previous, 'IN_REVIEW']]);
      const rework = await listControlTestSchedules(client, reviewer, { ...selection, asOf: '2001-01-02', fulfillment: 'REWORK' });
      assert.deepEqual(rework.schedules.map(row => [row.id, row.checkId]), [[approvedId, previous]]);
      await assert.rejects(listControlTestSchedules(client, reviewer, { ...selection, cursor: futureScheduleId }),
        { code: 'CONTROL_TEST_SCHEDULE_INVALID_CURSOR' });
      assert.equal((await listControlTestSchedules(client, outsider, selection)).total, '0');
    });
    await assert.rejects(listControlCheckQueue(null, reviewer, { asOf: '2001-02-29' }), { code: 'CONTROL_CHECK_INVALID_QUEUE_CUTOFF' });
    await assert.rejects(listControlTestSchedules(null, reviewer, { asOf: '2001-02-29' }), { code: 'CONTROL_TEST_SCHEDULE_INVALID_CUTOFF' });
  });

  await t.test('filtra programações vencidas pelo risco no escopo antes do limite', async () => {
    const otherRisk = await transaction(db, client => createRisk(client, owner, { ...draft, title: 'Outro risco em atraso' }, { people: [reviewer] }));
    const olderSchedule = await transaction(db, client => createControlTestSchedule(client, owner, otherRisk.id, {
      controlCode: 'ATRASO-OUTRO', period: '2019-12', reason: 'Teste de outro risco', evidenceReference: 'TESTE-OUTRO',
    }));
    await transaction(db, client => reviewControlTestSchedule(client, reviewer, otherRisk.id, olderSchedule.id,
      { decision: 'approve', note: 'Programação conferida.' }));
    const overdue = (options, actor = reviewer) => listOverdueControlTestSchedules(db, actor, options);
    const riskFilters = { riskId: risk.id.toUpperCase(), status: 'AWAITING_TEST', limit: 1 };
    assert.deepEqual((await overdue({ status: riskFilters.status, limit: 1 })).schedules.map(item => item.id), [olderSchedule.id]);
    const riskReport = await overdue(riskFilters);
    assert.deepEqual(riskReport.schedules.map(item => item.riskId), [risk.id]);
    assert.deepEqual(await exportOverdueControlTestSchedules(db, reviewer, riskFilters),
      { schemaVersion: 1, ...riskReport, filters: { ...riskFilters, riskId: risk.id, period: null } });
    assert.deepEqual((await overdue(riskFilters, outsider)).schedules, []);
  });
});
