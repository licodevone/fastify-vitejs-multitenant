import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { idempotentMutation, transaction } from '../platform/store.mjs';
import { actOnRolloutWave, createRolloutWave, exportRolloutWaveRegistry, getRolloutWave, getWaveClosureReadiness, listRolloutWaves, ROLLOUT_CRITERIA } from './index.mjs';
import { auditParallelCutover, authorizeParallelCutover, compareParallelObservation, createParallelObservation, exportParallelRun, getParallelRun, reviewParallelObservation } from './parallel-run.mjs';
import { compareCutoverRehearsal, createCutoverRehearsal, exportCutoverRehearsals, listCutoverRehearsals, reviewCutoverRehearsal } from './rehearsals.mjs';
import { createCutoverWindow, exportCutoverWindows, listCutoverWindows, reviewCutoverWindow } from './cutover-windows.mjs';
import { actOnRolloutSupportIssue, createRolloutSupportIssue, exportRolloutSupport, listRolloutSupport, readBranchRolloutSupport,
  readRolloutSupportTrend } from './support.mjs';
import { createRolloutException, exportRolloutExceptionDossier, exportRolloutExceptions, listRolloutExceptions, reviewRolloutException } from './exceptions.mjs';
import { getCutoverEvidenceBundle } from './evidence-bundle.mjs';
import { compareEvidenceAttestation, createEvidenceAttestation, exportEvidenceAttestationWorklist, exportEvidenceAttestations, getEvidenceAttestation,
  listBranchPilotAcceptances, listEvidenceAttestations, listEvidenceAttestationWorklist, listPilotAcceptances, readPilotAcceptanceReadiness,
  recordPilotAcceptance, reviewEvidenceAttestation } from './evidence-attestations.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('onda exige evidências, mantém escopo e separa decisões do planejamento', { skip: !url }, async t => {
  const schema = `erp_rollout_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './029-rollout-waves.sql', './063-rollout-parallel-run.sql', './067-rollout-rehearsals.sql', './069-rollout-cutover-windows.sql',
    './072-rollout-support.sql', './092-rollout-exceptions.sql', './128-rollout-evidence-attestations.sql', './217-rollout-pilot-acceptances.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const planner = { id: 'planner', role: 'rollout_planner', companyId: 'co', branchId: 'main' };
  const assistant = { ...planner, id: 'planning-assistant' };
  const approver = { ...planner, id: 'approver', role: 'rollout_approver' };
  const other = { ...planner, branchId: 'other' };
  const external = { ...planner, companyId: 'external' };
  const input = { name: 'Primeira onda', plannedStartDate: '2027-02-05' };
  const create = (actor, payload = input) => transaction(db, client => createRolloutWave(client, actor, payload));
  await assert.rejects(create(approver), { code: 'ROLLOUT_ACCESS_DENIED' });
  await assert.rejects(create(planner, { ...input, plannedStartDate: '2027-02-30' }), { code: 'INVALID_ROLLOUT_DATE' });
  const draft = await create(planner);
  const bundleFor = (waveId, actor = planner) => transaction(db, client =>
    getCutoverEvidenceBundle(client, actor, waveId), { consistentSnapshot: true });
  const closureFor = (waveId, actor = planner, selection) => transaction(db, client =>
    getWaveClosureReadiness(client, actor, waveId, selection), { consistentSnapshot: true });
  const compare = (waveId, attestationId, actor = planner) => transaction(db, client =>
    compareEvidenceAttestation(client, actor, waveId, attestationId), { consistentSnapshot: true });
  const worklist = (params, actor = planner) => transaction(db, client =>
    listEvidenceAttestationWorklist(client, actor, params), { consistentSnapshot: true });
  const draftBundle = await bundleFor(draft.id);
  assert.deepEqual(draftBundle.missingCriteria, ROLLOUT_CRITERIA);
  assert.deepEqual(draftBundle.gaps, ['CHECKLIST_INCOMPLETE', 'CUTOVER_AUTHORIZATION_MISSING', 'CONFIRMED_REHEARSAL_MISSING', 'CONFIRMED_WINDOW_MISSING']);
  assert.equal(draftBundle.parallelRun.cutover, null);
  await assert.rejects(bundleFor(draft.id, other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
  await assert.rejects(bundleFor(draft.id, { ...planner, role: 'requester' }), { code: 'ROLLOUT_ACCESS_DENIED' });
  assert.deepEqual(draft.checklist.map(({ criterion }) => criterion), ROLLOUT_CRITERIA);
  assert.ok(draft.checklist.every(item => item.evidenceReference === null));
  assert.equal(draft.plannedStartDate, '2027-02-05');
  assert.deepEqual(await listRolloutWaves(db, other), []);
  assert.deepEqual(await listRolloutWaves(db, external), []);
  await assert.rejects(getRolloutWave(db, other, draft.id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });

  await t.test('consolida pendências pós-corte das ondas da filial antes da paginação', async () => {
    await transaction(db, async client => {
      await client.query('SAVEPOINT branch_support_fixture');
      const addWave = async (actor, name) => {
        const wave = await createRolloutWave(client, actor, { name });
        const cutoverId = randomUUID();
        await client.query(`INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by)
          VALUES ($1, $2, $3, 'Autorização de teste', 'approver')`, [cutoverId, wave.id, [randomUUID(), randomUUID()]]);
        return { wave, cutoverId };
      };
      const addIssue = async (cutoverId, reference, severity, date) => {
        const id = randomUUID();
        await client.query(`INSERT INTO erp_rollout_support_issue
          (id, cutover_id, category, severity, reference, summary, created_by, created_at)
          VALUES ($1, $2, 'OPERATIONAL', $3, $4, 'Ocorrência de teste', 'planner', $5)`, [id, cutoverId, severity, reference, date]);
        return id;
      };
      const first = await addWave(planner, 'Onda mais antiga');
      const second = await addWave(planner, 'Onda posterior');
      const remoteBranch = await addWave(other, 'Outra filial');
      const remoteCompany = await addWave(external, 'Outra empresa');
      await addIssue(remoteBranch.cutoverId, 'OUTRA-FILIAL', 'HIGH', '2026-12-01T00:00:00Z');
      await addIssue(remoteCompany.cutoverId, 'OUTRA-EMPRESA', 'HIGH', '2026-12-01T00:00:00Z');
      const { rows: [clock] } = await client.query('SELECT statement_timestamp() AS now');
      const daysAgo = days => new Date(clock.now.getTime() - days * 86400000);
      const oldest = await addIssue(first.cutoverId, 'PENDENTE-ANTIGA', 'HIGH', daysAgo(3));
      const resolved = await addIssue(first.cutoverId, 'VALIDAR', 'LOW', daysAgo(2));
      const closed = await addIssue(first.cutoverId, 'ENCERRADA', 'CRITICAL', daysAgo(4));
      await addIssue(second.cutoverId, 'PENDENTE-POSTERIOR', 'CRITICAL', daysAgo(1));
      await client.query(`INSERT INTO erp_rollout_support_issue_event
        (issue_id, sequence, action, status, reason, evidence_reference, actor_id) VALUES
        ($1, 1, 'start', 'IN_PROGRESS', 'Validar', NULL, 'planner'),
        ($1, 2, 'resolve', 'RESOLVED', 'Validar', 'TESTE', 'planner'),
        ($2, 1, 'start', 'IN_PROGRESS', 'Encerrar', NULL, 'planner'),
        ($2, 2, 'resolve', 'RESOLVED', 'Encerrar', 'TESTE', 'planner'),
        ($2, 3, 'close', 'CLOSED', 'Encerrar', NULL, 'approver')`, [resolved, closed]);

      const report = await readBranchRolloutSupport(client, approver, { limit: '1' });
      assert.deepEqual(report.summary, { waves: '2', pending: '3', open: '2', inProgress: '0', resolved: '1', high: '1', critical: '1' });
      assert.deepEqual(report.waves.map(row => [row.waveId, row.pending, row.oldestIssueId]), [[first.wave.id, '2', oldest]]);
      assert.equal(report.nextCursor, first.wave.id);
      const next = await readBranchRolloutSupport(client, planner, { limit: '1', cursor: report.nextCursor });
      assert.deepEqual(next.summary, report.summary);
      assert.deepEqual(next.waves.map(row => row.waveId), [second.wave.id]);
      assert.equal(next.nextCursor, null);
      const critical = await readBranchRolloutSupport(client, planner, { severity: 'CRITICAL', status: 'OPEN', category: 'OPERATIONAL' });
      assert.deepEqual(critical.waves.map(row => row.waveId), [second.wave.id]);
      const fresh = await addIssue(second.cutoverId, 'DENTRO-DA-META', 'HIGH', clock.now);
      const withTarget = await readBranchRolloutSupport(client, planner, { targetHours: '1', limit: '1' });
      assert.deepEqual(withTarget.targetSummary, { overdue: '3', withinTarget: '1' });
      assert.deepEqual(withTarget.waves[0].targetSummary, { overdue: '2', withinTarget: '0' });
      const targetNext = await readBranchRolloutSupport(client, planner, { targetHours: '1', limit: '1', cursor: withTarget.nextCursor });
      assert.deepEqual(targetNext.targetSummary, withTarget.targetSummary);
      assert.deepEqual(targetNext.waves[0].targetSummary, { overdue: '1', withinTarget: '1' });
      const within = await readBranchRolloutSupport(client, planner, { targetHours: '1', targetStatus: 'WITHIN_TARGET' });
      assert.equal(within.summary.pending, '1');
      assert.deepEqual(within.targetSummary, withTarget.targetSummary);
      assert.deepEqual(within.waves.map(row => [row.waveId, row.oldestIssueId]), [[second.wave.id, fresh]]);
      await assert.rejects(readBranchRolloutSupport(null, planner, { targetStatus: 'OVERDUE' }), { code: 'INVALID_BRANCH_ROLLOUT_SUPPORT_TARGET' });
      assert.deepEqual((await readBranchRolloutSupport(client, other)).waves.map(row => row.waveId), [remoteBranch.wave.id]);
      await assert.rejects(readBranchRolloutSupport(client, planner, { cursor: remoteCompany.wave.id }), { code: 'INVALID_BRANCH_ROLLOUT_SUPPORT_CURSOR' });
      await assert.rejects(readBranchRolloutSupport(null, { ...planner, role: 'requester' }), { code: 'ROLLOUT_SUPPORT_ACCESS_DENIED' });
      const historicalWave = randomUUID();
      const historicalCutover = randomUUID();
      await client.query(`INSERT INTO erp_rollout_wave (id, company_id, branch_id, name, status, created_by, created_at)
        VALUES ($1, $2, $3, 'Onda histórica', 'CONCLUDED', 'planner', '2001-01-01T00:00Z')`,
      [historicalWave, planner.companyId, planner.branchId]);
      await client.query(`INSERT INTO erp_rollout_event (wave_id, action, actor_id, next_status, reason, occurred_at) VALUES
        ($1, 'start', 'planner', 'IN_PROGRESS', 'Início de teste', '2001-01-01T00:00Z'),
        ($1, 'conclude', 'planner', 'CONCLUDED', 'Conclusão de teste', '2001-01-02T00:00Z')`, [historicalWave]);
      await client.query(`INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by, authorized_at)
        VALUES ($1, $2, $3, 'Corte de teste', 'approver', '2001-01-01T00:00Z')`,
      [historicalCutover, historicalWave, [randomUUID(), randomUUID()]]);
      const historicalIssue = await addIssue(historicalCutover, 'HISTORICA', 'HIGH', '2001-01-01T00:00:00Z');
      await client.query(`INSERT INTO erp_rollout_support_issue_event
        (issue_id, sequence, action, status, reason, evidence_reference, actor_id, occurred_at) VALUES
        ($1, 1, 'resolve', 'RESOLVED', 'Validar', 'TESTE', 'planner', '2001-01-01T23:59:59.999999Z'),
        ($1, 2, 'close', 'CLOSED', 'Encerrar', NULL, 'approver', '2001-01-02T00:00:00Z')`, [historicalIssue]);
      const historical = await readBranchRolloutSupport(client, planner, { asOf: '2001-01-01', targetHours: '24' });
      assert.deepEqual(historical.waves.map(row => [row.waveId, row.waveStatus, row.oldestStatus]),
        [[historicalWave, 'IN_PROGRESS', 'RESOLVED']]);
      assert.deepEqual(historical.targetSummary, { overdue: '0', withinTarget: '1' });
      assert.equal((await readBranchRolloutSupport(client, planner, { asOf: '2001-01-02' })).summary.pending, '0');
      await assert.rejects(readBranchRolloutSupport(null, planner, { asOf: '2001-02-30' }),
        { code: 'INVALID_BRANCH_ROLLOUT_SUPPORT_CUTOFF' });
      await client.query('ROLLBACK TO SAVEPOINT branch_support_fixture');
    });
  });

  const act = (actor, action, fields = {}) => transaction(db, client =>
    actOnRolloutWave(client, actor, draft.id, action, { reason: 'Evidência da onda piloto', ...fields }));
  await t.test('conferências preservam o retrato, a segregação e uma única decisão sob concorrência', async () => {
    const evidenceWave = await create(planner, { name: 'Onda para conferência do retrato' });
    const id = evidenceWave.id;
    const initial = await bundleFor(id);
    const attest = (key = randomUUID()) => idempotentMutation(db, planner, key, { waveId: id, action: 'request-evidence-attestation' },
      client => createEvidenceAttestation(client, planner, id, { reason: 'Conferir evidências do piloto' }), { consistentSnapshot: true });
    const attempts = await Promise.allSettled([attest(), attest()]);
    const [frozen] = attempts.filter(result => result.status === 'fulfilled').map(result => result.value);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'EVIDENCE_ATTESTATION_PENDING');
    await assert.rejects(getEvidenceAttestation(db, other, id, frozen.id), { code: 'EVIDENCE_ATTESTATION_NOT_FOUND' });
    await assert.rejects(listEvidenceAttestations(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(compare(id, frozen.id, other), { code: 'EVIDENCE_ATTESTATION_NOT_FOUND' });
    const { provenance: { comparisonStartedAt, ...pendingProvenance }, ...pendingComparison } = await transaction(db, async client => {
      const { rows: [{ startedAt }] } = await client.query('SELECT transaction_timestamp() AS "startedAt"');
      const result = await compareEvidenceAttestation(client, planner, id, frozen.id);
      assert.equal(result.provenance.comparisonStartedAt, startedAt.toISOString());
      return result;
    }, { consistentSnapshot: true });
    assert.ok(Date.parse(comparisonStartedAt) >= frozen.createdAt.getTime());
    assert.deepEqual(pendingProvenance, { capturedBy: planner.id, capturedAt: frozen.createdAt.toISOString(),
      reviewedBy: null, reviewedAt: null });
    assert.deepEqual(pendingComparison, { attestationId: frozen.id, waveId: id, attestationStatus: 'PENDING',
      status: 'CURRENT', changedSections: [], partialSections: [], addedGaps: [], resolvedGaps: [], sectionChanges: [], summaryChanges: [],
      milestoneChanges: [] });
    for (const criterion of ROLLOUT_CRITERIA) {
      await transaction(db, client => actOnRolloutWave(client, planner, id, 'record_evidence', {
        criterion, evidenceReference: `EVID-${criterion}`, reason: 'Evidência incluída após o envio',
      }));
    }
    assert.equal((await bundleFor(id)).missingCriteria.length, 0);
    assert.deepEqual((await getEvidenceAttestation(db, planner, id, frozen.id)).bundle, JSON.parse(JSON.stringify(initial)));
    const review = (actor, decision) => transaction(db, client => reviewEvidenceAttestation(client, actor, id, frozen.id,
      { decision, reason: 'Conferir a cópia apresentada pela equipe' }));
    await assert.rejects(review({ ...approver, id: planner.id }, 'confirm'), { code: 'EVIDENCE_ATTESTATION_SEGREGATION' });
    const decisions = await Promise.allSettled([review(approver, 'confirm'), review(approver, 'confirm')]);
    assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'EVIDENCE_ATTESTATION_ALREADY_REVIEWED');
    assert.equal((await listEvidenceAttestations(db, approver, id)).attestations[0].status, 'CONFIRMED');
    const { provenance, sectionChanges, summaryChanges, milestoneChanges, ...comparison } = await compare(id, frozen.id, approver);
    const reviewRecord = decisions.find(result => result.status === 'fulfilled').value;
    assert.equal(provenance.capturedBy, planner.id);
    assert.equal(provenance.capturedAt, frozen.createdAt.toISOString());
    assert.equal(provenance.reviewedBy, approver.id);
    assert.equal(provenance.reviewedAt, reviewRecord.reviewedAt.toISOString());
    assert.ok(Date.parse(provenance.comparisonStartedAt) >= Date.parse(provenance.reviewedAt));
    assert.deepEqual(comparison, { attestationId: frozen.id, waveId: id, attestationStatus: 'CONFIRMED',
      status: 'OUTDATED', changedSections: ['WAVE', 'CHECKLIST', 'PARALLEL_RUN'], partialSections: [], addedGaps: [], resolvedGaps: ['CHECKLIST_INCOMPLETE'] });
    assert.equal(sectionChanges.length, 1);
    assert.equal(sectionChanges[0].section, 'CHECKLIST');
    assert.equal(sectionChanges[0].changeCount, 4);
    assert.equal(sectionChanges[0].truncated, false);
    assert.deepEqual(summaryChanges, []);
    assert.deepEqual(milestoneChanges, []);
    for (const item of sectionChanges[0].changes) {
      assert.equal(item.kind, 'CHANGED');
      assert.deepEqual(item.before, { reference: null, status: null });
      assert.deepEqual(item.after, { reference: `EVID-${item.id}`, status: null });
    }
    assert.equal((await getRolloutWave(db, planner, id)).status, 'DRAFT');
    await assert.rejects(db.query('UPDATE erp_rollout_evidence_attestation SET bundle = $2 WHERE id = $1', [frozen.id, {}]), { code: '55000' });
    const pending = await attest();
    assert.equal(pending.status, 'PENDING');
    const history = await listEvidenceAttestations(db, approver, id, { limit: 1 });
    assert.equal(history.hasPending, true);
    assert.equal(history.latestConfirmedId, frozen.id);
    assert.equal(history.nextCursor, pending.id);
    assert.deepEqual(history.attestations.map(row => row.id), [pending.id]);
    const remainder = await listEvidenceAttestations(db, approver, id, { limit: 1, cursor: history.nextCursor });
    assert.deepEqual(remainder.attestations.map(row => row.id), [frozen.id]);
    assert.equal(remainder.nextCursor, null);
    const selected = { status: 'CONFIRMED', cursor: pending.id.toUpperCase(), limit: '1' };
    assert.deepEqual(await exportEvidenceAttestations(db, approver, id, selected), {
      schemaVersion: 1, waveId: id, filters: { status: 'CONFIRMED', cursor: pending.id, limit: 1 }, ...remainder,
    });
    await assert.rejects(listEvidenceAttestations(db, approver, draft.id, { cursor: pending.id }),
      { code: 'INVALID_EVIDENCE_ATTESTATION_CURSOR' });
    await assert.rejects(listEvidenceAttestations(null, approver, id, { status: 'OPEN' }),
      { code: 'INVALID_EVIDENCE_ATTESTATION_STATUS' });
    const entries = (await worklist()).entries;
    assert.deepEqual(entries.find(row => row.waveId === id), {
      waveId: id, waveName: evidenceWave.name, waveStatus: 'DRAFT', status: 'OUTDATED', attestationId: frozen.id,
      pendingAttestationId: pending.id, pendingCreatedBy: planner.id,
      changedSections: ['WAVE', 'CHECKLIST', 'PARALLEL_RUN'], partialSections: [],
    });
    assert.equal(entries.find(row => row.waveId === draft.id).status, 'NO_CONFIRMED_ATTESTATION');
  });
  await t.test('fila percorre ondas por cursor mesmo quando omite dossiês atuais e respeita a filial', async () => {
    const current = await create(planner, { name: 'Onda atual' });
    const attestation = await transaction(db, client => createEvidenceAttestation(client, planner, current.id, { reason: 'Retrato atual' }),
      { consistentSnapshot: true });
    await transaction(db, client => reviewEvidenceAttestation(client, approver, current.id, attestation.id,
      { decision: 'confirm', reason: 'Conferência da onda atual' }));
    const pending = await transaction(db, client => createEvidenceAttestation(client, planner, current.id, { reason: 'Nova revisão de conferência' }),
      { consistentSnapshot: true });
    const remote = await create(other, { name: 'Onda de outra filial' });
    const newer = [];
    for (let index = 0; index < 9; index++) newer.push(await create(planner, { name: `Onda para fila ${index + 1}` }));
    const page = await worklist();
    assert.equal(page.scannedCount, 10);
    assert.deepEqual(page.summary, {
      byStatus: { CURRENT: 1, OUTDATED: 0, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 9 }, pendingReview: 1,
    });
    assert.equal(page.nextCursor, current.id);
    assert.deepEqual(page.entries.map(row => row.waveId), [...newer.toReversed().map(wave => wave.id), current.id]);
    assert.deepEqual(page.entries.at(-1), {
      waveId: current.id, waveName: current.name, waveStatus: 'DRAFT', status: 'CURRENT', attestationId: attestation.id,
      pendingAttestationId: pending.id, pendingCreatedBy: planner.id, changedSections: [], partialSections: [],
    });
    const tail = await worklist({ cursor: page.nextCursor }, approver);
    assert.equal(tail.scannedCount, 2);
    assert.deepEqual(tail.summary, {
      byStatus: { CURRENT: 0, OUTDATED: 1, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 1 }, pendingReview: 1,
    });
    assert.equal(tail.nextCursor, null);
    assert.deepEqual(tail.entries.map(row => row.status), ['OUTDATED', 'NO_CONFIRMED_ATTESTATION']);
    const exportPage = (params, actor = planner) => transaction(db, client =>
      exportEvidenceAttestationWorklist(client, actor, params), { consistentSnapshot: true });
    assert.deepEqual(await exportPage(), { schemaVersion: 1, ...page });
    assert.deepEqual(await exportPage({ cursor: page.nextCursor }, approver), { schemaVersion: 1, ...tail });
    const pendingFilter = { waveStatus: 'DRAFT', reviewStatus: 'PENDING' };
    const pendingPage = await worklist(pendingFilter);
    assert.deepEqual(pendingPage.entries, [page.entries.at(-1), tail.entries[0]]);
    assert.equal(pendingPage.scannedCount, 2);
    assert.equal(pendingPage.summary.pendingReview, 2);
    assert.equal(pendingPage.nextCursor, null);
    assert.deepEqual(await exportPage(pendingFilter), { schemaVersion: 1, ...pendingPage });
    const ageFilter = { ...pendingFilter, minimumPendingDays: '0' };
    const agePage = await worklist(ageFilter);
    assert.equal(agePage.filters.minimumPendingDays, 0);
    assert.deepEqual(agePage.entries.map(row => [row.pendingAttestationId, row.pendingDays]),
      pendingPage.entries.map(row => [row.pendingAttestationId, 0]));
    assert.equal(agePage.entries[0].pendingCreatedAt.toISOString(), pending.createdAt.toISOString());
    assert.deepEqual(await exportPage(ageFilter), { schemaVersion: 1, ...agePage });
    assert.equal((await worklist({ minimumPendingDays: '1' })).scannedCount, 0);
    await assert.rejects(worklist({ minimumPendingDays: 3651 }), { code: 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_AGE' });
    await assert.rejects(worklist({ reviewStatus: 'NONE', minimumPendingDays: 0 }),
      { code: 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_AGE' });
    const pendingDay = pending.createdAt.toISOString().slice(0, 10);
    const previousDay = new Date(Date.parse(pendingDay) - 86400000).toISOString().slice(0, 10);
    const dateFilter = { ...pendingFilter, waveId: current.id, pendingFrom: pendingDay, pendingTo: pendingDay, minimumPendingDays: '0' };
    const datePage = await worklist(dateFilter);
    assert.equal(datePage.scannedCount, 1);
    assert.equal(datePage.summary.pendingReview, 1);
    assert.equal(datePage.entries[0].pendingAttestationId, pending.id);
    assert.equal(datePage.entries[0].pendingCreatedAt.toISOString(), pending.createdAt.toISOString());
    assert.equal(datePage.nextCursor, null);
    assert.deepEqual(datePage.filters, { ...dateFilter, minimumPendingDays: 0 });
    assert.deepEqual(await exportPage(dateFilter, approver), { schemaVersion: 1, ...datePage });
    assert.equal((await worklist({ waveId: current.id, pendingTo: previousDay })).scannedCount, 0);
    const fromPage = await worklist({ pendingFrom: '2000-01-01' });
    assert.equal(fromPage.scannedCount, pendingPage.scannedCount);
    assert.deepEqual(fromPage.entries.map(row => row.pendingAttestationId), pendingPage.entries.map(row => row.pendingAttestationId));
    for (const invalidDateFilter of [{ pendingTo: '2024-02-30' }, { pendingFrom: '2024-02-01', pendingTo: '2024-01-01' },
      { reviewStatus: 'NONE', pendingFrom: '2024-01-01' }]) {
      await assert.rejects(worklist(invalidDateFilter), { code: 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_PENDING_RANGE' });
    }
    const target = await worklist({ ...pendingFilter, waveId: current.id.toUpperCase() });
    assert.deepEqual(target.filters, { ...pendingFilter, waveId: current.id });
    assert.deepEqual(target.entries, [page.entries.at(-1)]);
    assert.equal((await worklist({ reviewStatus: 'NONE', waveId: current.id })).scannedCount, 0);
    assert.equal((await worklist({ waveId: remote.id })).scannedCount, 0);
    await assert.rejects(worklist({ reviewStatus: 'CLOSED' }), { code: 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_REVIEW_STATUS' });
    assert.deepEqual(await exportPage({ cursor: remote.id }, other), {
      schemaVersion: 1, entries: [], scannedCount: 0, nextCursor: null,
      summary: { byStatus: { CURRENT: 0, OUTDATED: 0, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 0 }, pendingReview: 0 },
    });
    await assert.rejects(exportPage({ cursor: remote.id }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(exportPage({}, { ...planner, role: 'requester' }), { code: 'EVIDENCE_ATTESTATION_ACCESS_DENIED' });
    assert.deepEqual((await worklist({}, other)).entries.map(row => row.waveId), [remote.id]);
    await assert.rejects(worklist({ cursor: remote.id }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(worklist({ cursor: 'inválido' }), { code: 'INVALID_EVIDENCE_ATTESTATION_CURSOR' });
    await assert.rejects(worklist({}, { ...planner, role: 'requester' }), { code: 'EVIDENCE_ATTESTATION_ACCESS_DENIED' });
    const returned = await transaction(db, client => reviewEvidenceAttestation(client, approver, current.id, pending.id,
      { decision: 'return', reason: 'Preservar a conferência já vigente' }));
    assert.equal(returned.status, 'RETURNED');
    const refreshed = await worklist();
    assert.deepEqual(refreshed.entries.map(row => row.waveId), newer.toReversed().map(wave => wave.id));
    assert.deepEqual(refreshed.summary, { byStatus: page.summary.byStatus, pendingReview: 0 });
  });
  await assert.rejects(act(approver, 'start'), { code: 'ROLLOUT_STATE_CONFLICT' });
  await assert.rejects(act(approver, 'approve'), { code: 'ROLLOUT_CHECKLIST_INCOMPLETE' });
  await assert.rejects(act({ ...approver, id: planner.id }, 'approve'), { code: 'ROLLOUT_SEGREGATION_REQUIRED' });
  await assert.rejects(act(planner, 'record_evidence', { criterion: 'UNSUPPORTED', evidenceReference: 'R-1' }),
    { code: 'INVALID_ROLLOUT_CRITERION' });
  for (const criterion of ROLLOUT_CRITERIA) {
    await act(assistant, 'record_evidence', { criterion, evidenceReference: `REF-${criterion}` });
  }
  await assert.rejects(act({ ...approver, id: assistant.id }, 'approve'), { code: 'ROLLOUT_SEGREGATION_REQUIRED' });
  const race = await Promise.allSettled([1, 2].map(() => act(approver, 'approve')));
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_STATE_CONFLICT');
  assert.equal((await act(approver, 'start')).status, 'IN_PROGRESS');
  await assert.rejects(act(planner, 'clear_evidence', { criterion: 'ROLLBACK' }), { code: 'ROLLOUT_STATE_CONFLICT' });
  assert.equal((await act(approver, 'pause')).status, 'PAUSED');
  await assert.rejects(act(approver, 'conclude'), { code: 'ROLLOUT_STATE_CONFLICT' });
  await act(planner, 'clear_evidence', { criterion: 'ROLLBACK' });
  await assert.rejects(act(approver, 'resume'), { code: 'ROLLOUT_CHECKLIST_INCOMPLETE' });
  await act(planner, 'record_evidence', { criterion: 'ROLLBACK', evidenceReference: 'REF-ROLLBACK-2' });
  assert.equal((await act(approver, 'resume')).status, 'IN_PROGRESS');
  const concluded = await act(approver, 'conclude');
  assert.equal(concluded.status, 'CONCLUDED');
  const concludedFilters = { waveStatus: 'CONCLUDED' };
  const concludedWorklist = await worklist(concludedFilters, approver);
  assert.deepEqual(concludedWorklist.entries.map(({ waveId, waveStatus }) => [waveId, waveStatus]), [[concluded.id, 'CONCLUDED']]);
  assert.equal(concludedWorklist.scannedCount, 1);
  assert.equal(concludedWorklist.nextCursor, null);
  assert.deepEqual(concludedWorklist.filters, concludedFilters);
  assert.deepEqual(await transaction(db, client => exportEvidenceAttestationWorklist(client, approver, concludedFilters),
    { consistentSnapshot: true }), { schemaVersion: 1, ...concludedWorklist });
  assert.deepEqual(concludedWorklist.summary, {
    byStatus: { CURRENT: 0, OUTDATED: 0, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 1 }, pendingReview: 0,
  });
  assert.deepEqual(await worklist(concludedFilters, other), { entries: [], scannedCount: 0, nextCursor: null, filters: concludedFilters,
    summary: { byStatus: { CURRENT: 0, OUTDATED: 0, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 0 }, pendingReview: 0 } });
  const draftWorklist = await worklist({ waveStatus: 'DRAFT' });
  assert.ok(draftWorklist.nextCursor);
  const draftTail = await worklist({ waveStatus: 'DRAFT', cursor: draftWorklist.nextCursor });
  assert.equal(draftTail.scannedCount, 1);
  assert.deepEqual(draftTail.entries.map(row => row.waveStatus), ['DRAFT']);
  await assert.rejects(worklist({ waveStatus: 'UNKNOWN' }), { code: 'INVALID_ROLLOUT_WAVE_STATUS' });
  await t.test('filtra a situação antes do limite e preserva a filial', async () => {
    await db.query(`INSERT INTO erp_rollout_wave (id, company_id, branch_id, name, status, created_by, updated_at)
      SELECT gen_random_uuid(), $1, $2, 'Onda de teste ' || ordinal, 'DRAFT', $3,
        $4::timestamptz + make_interval(secs => ordinal)
      FROM generate_series(1, 101) ordinal`, [planner.companyId, planner.branchId, planner.id, concluded.updatedAt]);
    const recent = await listRolloutWaves(db, planner);
    assert.equal(recent.length, 100);
    assert.ok(recent.every(wave => wave.status === 'DRAFT'));
    assert.deepEqual(await exportRolloutWaveRegistry(db, planner), {
      schemaVersion: 1, filters: { status: null }, waves: recent, truncated: true,
    });
    const matches = await listRolloutWaves(db, approver, { status: 'CONCLUDED' });
    assert.deepEqual(matches.map(wave => wave.id), [concluded.id]);
    assert.deepEqual(await exportRolloutWaveRegistry(db, approver, { status: 'CONCLUDED' }), {
      schemaVersion: 1, filters: { status: 'CONCLUDED' }, waves: matches, truncated: false,
    });
    assert.deepEqual(await listRolloutWaves(db, other, { status: 'CONCLUDED' }), []);
    assert.deepEqual(await listRolloutWaves(db, external, { status: 'CONCLUDED' }), []);
    for (const actor of [other, external]) {
      assert.deepEqual(await exportRolloutWaveRegistry(db, actor, { status: 'CONCLUDED' }), {
        schemaVersion: 1, filters: { status: 'CONCLUDED' }, waves: [], truncated: false,
      });
    }
    await assert.rejects(listRolloutWaves(db, planner, { status: '' }), { code: 'INVALID_ROLLOUT_WAVE_STATUS' });
    await assert.rejects(listRolloutWaves(db, { ...planner, role: 'requester' }, { status: 'CONCLUDED' }), { code: 'ROLLOUT_ACCESS_DENIED' });
    await assert.rejects(exportRolloutWaveRegistry(db, planner, { status: '' }), { code: 'INVALID_ROLLOUT_WAVE_STATUS' });
    await assert.rejects(exportRolloutWaveRegistry(db, { ...planner, role: 'requester' }), { code: 'ROLLOUT_ACCESS_DENIED' });
  });
  const removed = concluded.history.find(item => item.action === 'clear_evidence');
  assert.equal(removed.criterion, 'ROLLBACK');
  assert.equal(removed.previousEvidenceReference, 'REF-ROLLBACK');
  assert.equal(removed.evidenceReference, null);
  assert.equal(concluded.checklist.at(-1).evidenceReference, 'REF-ROLLBACK-2');
  await assert.rejects(act(approver, 'resume'), { code: 'ROLLOUT_STATE_CONFLICT' });

  await t.test('recorta registros por dias inclusivos em UTC e preserva o estado da onda', async () => {
    const { id } = await create(planner, { ...input, name: 'Registro das observações' });
    const [earlier, midnight, late, following] = Array.from({ length: 4 }, () => randomUUID());
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      await client.query(`INSERT INTO erp_rollout_parallel_observation
        (id, wave_id, business_date, revision, legacy_reference, erp_reference, checks, has_difference, reason, created_by, created_at)
        SELECT entry.id, $1, entry.business_date, entry.revision, 'LEG', 'ERP',
          '[{"metric":"Pedidos","legacyCount":"1","erpCount":"1","difference":"0"}]', false, 'Verificação', 'planner', entry.created_at
        FROM (VALUES
          ($2::uuid, '2025-11-14'::date, 1, '2025-12-01T23:59:59.999Z'::timestamptz),
          ($3::uuid, '2025-11-14'::date, 2, '2025-12-02T00:00:00Z'::timestamptz),
          ($4::uuid, '2025-11-15'::date, 1, '2025-12-02T23:59:59.999Z'::timestamptz),
          ($5::uuid, '2025-11-14'::date, 3, '2025-12-03T00:00:00Z'::timestamptz)
        ) entry(id, business_date, revision, created_at)`, [id, earlier, midnight, late, following]);

      const unfiltered = await getParallelRun(client, approver, id);
      const range = { registeredFrom: '2025-12-02', registeredTo: '2025-12-02' };
      const firstPage = await getParallelRun(client, approver, id, { ...range, limit: 1 });
      assert.deepEqual(firstPage.observations.map(row => row.id), [late]);
      assert.equal(firstPage.summary.total, '2');
      assert.equal(firstPage.nextCursor, late);
      assert.deepEqual(firstPage.readiness, unfiltered.readiness);
      const nextPage = await getParallelRun(client, approver, id, { ...range, limit: 1, cursor: late });
      assert.deepEqual(nextPage.observations.map(row => row.id), [midnight]);
      assert.equal(nextPage.nextCursor, null);
      assert.equal(nextPage.summary.total, '2');
      const filters = { ...range, from: '2025-11-14', to: '2025-11-14', revision: 'SUPERSEDED' };
      const report = await exportParallelRun(client, approver, id, filters);
      assert.deepEqual(report.observations.map(row => row.id), [midnight]);
      assert.equal(report.summary.total, '1');
      assert.deepEqual(report.readiness, unfiltered.readiness);
      assert.deepEqual(report.filters, { status: null, ...filters });
      await assert.rejects(getParallelRun(client, other, id, range), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await assert.rejects(getParallelRun(null, approver, id, { registeredFrom: '2025-02-29' }),
      { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(getParallelRun(null, approver, id, { registeredFrom: '2025-12-03', registeredTo: '2025-12-02' }),
      { code: 'INVALID_PARALLEL_RUN_FILTERS' });
  });

  await t.test('autorização preserva revisões e exige duas datas reconciliadas antes da virada', async parallelTest => {
    const { id } = await create(planner);
    const waveAction = (actor, action, fields = {}) => transaction(db, client =>
      actOnRolloutWave(client, actor, id, action, { reason: 'Registros do ensaio', ...fields }));
    for (const criterion of ROLLOUT_CRITERIA) await waveAction(planner, 'record_evidence', { criterion, evidenceReference: `PAR-${criterion}` });
    await waveAction(approver, 'approve');
    await waveAction(approver, 'start');
    const observe = (businessDate, erpCount, actor = planner, extraCheck, erpReference = 'ERP-001') => transaction(db, client => createParallelObservation(client, actor, id, {
      businessDate, legacyReference: 'LEG-001', erpReference, reason: 'Comparação de controles',
      checks: [{ metric: 'Compras em centavos BRL', legacyCount: '9007199254740993', erpCount }, ...(extraCheck ? [extraCheck] : [])],
    }));
    const review = (observationId, actor = approver) => transaction(db, client =>
      reviewParallelObservation(client, actor, id, observationId, { decision: 'approve', reason: 'Conferência independente' }));
    const authorizeCutover = (actor = approver) => transaction(db, client =>
      authorizeParallelCutover(client, actor, id, { reason: 'Aceite da janela de virada' }));
    const rehearsalPayload = {
      reference: 'ENSAIO-1', backupReference: 'BACKUP-1', restorationReference: 'RELATORIO-1',
      baselineCount: '9007199254740993', restoredCount: '9007199254740993', targetMinutes: 30, elapsedMinutes: 30,
      reason: 'Comparação do total de documentos restaurados',
    };
    const recordRehearsal = (fields = {}, actor = planner) => transaction(db, client =>
      createCutoverRehearsal(client, actor, id, { ...rehearsalPayload, ...fields }));
    const reviewRehearsal = (rehearsalId, decision = 'confirm', actor = approver) => transaction(db, client =>
      reviewCutoverRehearsal(client, actor, id, rehearsalId, { decision, reason: 'Conferência independente do relatório' }));
    const windowPayload = { startsAt: '2025-11-20T22:00-03:00', endsAt: '2025-11-21T02:00-03:00',
      communicatedAt: '2025-11-19T10:00-03:00', audience: 'Operação e suporte', communicationReference: 'AVISO-1',
      reason: 'Janela informada aos responsáveis pela operação' };
    const recordWindow = (fields = {}, actor = planner) => transaction(db, client =>
      createCutoverWindow(client, actor, id, { ...windowPayload, ...fields }));
    const reviewWindow = (windowId, decision = 'confirm', actor = approver) => transaction(db, client =>
      reviewCutoverWindow(client, actor, id, windowId, { decision, reason: 'Confirmação independente da comunicação' }));
    const recordIssue = (fields = {}, actor = planner) => transaction(db, client => createRolloutSupportIssue(client, actor, id, {
      category: 'DOCUMENT_REJECTION', severity: 'HIGH', reference: 'SUP-1', summary: 'Documento rejeitado na conferência pós-corte', ...fields,
    }));
    const issueAction = (issueId, action, fields = {}, actor = planner) => transaction(db, client =>
      actOnRolloutSupportIssue(client, actor, id, issueId, { action, reason: 'Registro da tratativa', ...fields }));

    assert.deepEqual(await listCutoverRehearsals(db, planner, id), { rehearsals: [], truncated: false });
    assert.deepEqual(await exportCutoverRehearsals(db, planner, id), {
      schemaVersion: 1, waveId: id, rehearsals: [], truncated: false,
    });
    await assert.rejects(recordRehearsal(), { code: 'ROLLOUT_REHEARSAL_CUTOVER_REQUIRED' });
    assert.deepEqual(await listCutoverWindows(db, planner, id), { windows: [], effectiveWindowId: null, truncated: false });
    await assert.rejects(recordWindow(), { code: 'CUTOVER_WINDOW_AUTHORIZATION_REQUIRED' });
    assert.deepEqual(await listRolloutSupport(db, approver, id), {
      issues: [], truncated: false, counts: { total: '0', open: '0', inProgress: '0', resolved: '0', closed: '0' },
    });
    await assert.rejects(recordIssue(), { code: 'ROLLOUT_SUPPORT_CUTOVER_REQUIRED' });
    await assert.rejects(getParallelRun(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(observe('9999-12-31', 1), { code: 'INVALID_PARALLEL_RUN_DATE' });
    const mismatch = await observe('2025-11-14', '9007199254740994', planner, { metric: 'Notas', legacyCount: 5, erpCount: 5 });
    assert.equal(mismatch.checks[0].difference, '1');
    const parallelSnapshot = await transaction(db, client => createEvidenceAttestation(client, planner, id,
      { reason: 'Preservar diferença da operação paralela' }), { consistentSnapshot: true });
    await transaction(db, client => reviewEvidenceAttestation(client, approver, id, parallelSnapshot.id,
      { decision: 'return', reason: 'Aguardar correção da diferença da operação paralela' }));
    await assert.rejects(observe('2025-11-14', '9007199254740993'), { code: 'PARALLEL_RUN_REVIEW_PENDING' });
    await assert.rejects(review(mismatch.id, { ...approver, id: planner.id }), { code: 'PARALLEL_RUN_SEGREGATION_REQUIRED' });
    await review(mismatch.id);
    const second = await observe('2025-11-15', '9007199254740993');
    await review(second.id);
    const blocked = await getParallelRun(db, approver, id);
    assert.ok(blocked.readiness.blockingCodes.includes('UNRESOLVED_DIFFERENCES'));
    assert.deepEqual(blocked.readiness.dayCounts, { total: '2', pending: '0', rejected: '0', divergent: '1', blocked: '1' });
    assert.deepEqual(blocked.readiness.blockingDays, [{
      observationId: mismatch.id, businessDate: '2025-11-14', revision: 1, status: 'APPROVED', hasDifference: true,
    }]);
    assert.equal(blocked.readiness.blockingDaysTruncated, false);
    const parallelFilters = { from: '2025-11-15', to: '2025-11-15', status: 'APPROVED', reconciliation: 'MATCHED' };
    const filtered = await getParallelRun(db, approver, id, parallelFilters);
    assert.deepEqual(filtered.observations.map(row => row.id), [second.id]);
    assert.deepEqual(filtered.readiness, blocked.readiness);
    assert.deepEqual(await exportParallelRun(db, approver, id, parallelFilters),
      { schemaVersion: 1, waveId: id, filters: parallelFilters, ...filtered });
    await assert.rejects(getParallelRun(null, approver, id, { from: '2025-11-16', to: '2025-11-15' }),
      { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(getParallelRun(null, approver, id, { reconciliation: 'PENDING' }), { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(exportParallelRun(db, other, id, parallelFilters), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(authorizeCutover(), { code: 'PARALLEL_RUN_CUTOVER_NOT_READY' });
    const corrected = await observe('2025-11-14', '9007199254740993', planner, { metric: 'Pedidos', legacyCount: 3, erpCount: 3 }, 'ERP-002');
    assert.equal(corrected.revision, 2);
    const correction = await compareParallelObservation(db, approver, id, corrected.id);
    assert.equal(correction.current.id, corrected.id);
    assert.equal(correction.previous.id, mismatch.id);
    assert.deepEqual(correction.metrics, [
      { metric: corrected.checks[0].metric, status: 'CHANGED',
        before: mismatch.checks[0], after: corrected.checks[0], variation: { legacyCount: '0', erpCount: '-1', difference: '-1' } },
      { metric: 'Pedidos', status: 'ADDED', before: null, after: corrected.checks[1], variation: null },
      { metric: 'Notas', status: 'REMOVED', before: mismatch.checks[1], after: null, variation: null },
    ]);
    assert.deepEqual(correction.references, [{ field: 'erpReference', before: 'ERP-001', after: 'ERP-002' }]);
    const firstRevision = await compareParallelObservation(db, planner, id, second.id);
    assert.equal(firstRevision.previous, null);
    assert.deepEqual(firstRevision.metrics, []);
    await assert.rejects(compareParallelObservation(db, other, id, corrected.id), { code: 'PARALLEL_RUN_OBSERVATION_NOT_FOUND' });
    await assert.rejects(compareParallelObservation(db, approver, id, id), { code: 'PARALLEL_RUN_OBSERVATION_NOT_FOUND' });
    const pendingCorrection = await getParallelRun(db, approver, id);
    assert.deepEqual(pendingCorrection.readiness.dayCounts, { total: '2', pending: '1', rejected: '0', divergent: '0', blocked: '1' });
    assert.deepEqual(pendingCorrection.readiness.blockingDays, [{
      observationId: corrected.id, businessDate: '2025-11-14', revision: 2, status: 'PENDING', hasDifference: false,
    }]);
    const reviewDates = pendingCorrection.observations.filter(row => row.reviewedAt)
      .map(row => new Date(row.reviewedAt).toISOString().slice(0, 10)).sort();
    const reviewFilters = { reviewedFrom: reviewDates[0], reviewedTo: reviewDates.at(-1), limit: 1 };
    const firstReview = await getParallelRun(db, approver, id, reviewFilters);
    assert.deepEqual(firstReview.observations.map(row => row.id), [second.id]);
    assert.equal(firstReview.summary.total, '2');
    assert.equal(firstReview.summary.pending, '0');
    const reviewPage = { ...reviewFilters, cursor: firstReview.nextCursor };
    const secondReview = await getParallelRun(db, approver, id, reviewPage);
    assert.deepEqual(secondReview.observations.map(row => row.id), [mismatch.id]);
    assert.equal(secondReview.nextCursor, null);
    assert.deepEqual(secondReview.summary, firstReview.summary);
    assert.deepEqual(secondReview.readiness, pendingCorrection.readiness);
    assert.deepEqual(await exportParallelRun(db, approver, id, reviewPage), {
      schemaVersion: 1, waveId: id, filters: { from: null, to: null, status: null, ...reviewPage }, ...secondReview,
    });
    const afterLastReview = new Date(Date.parse(reviewDates.at(-1)) + 86_400_000).toISOString().slice(0, 10);
    const noReviews = await getParallelRun(db, approver, id, { reviewedFrom: afterLastReview });
    assert.deepEqual(noReviews.observations, []);
    assert.deepEqual(noReviews.readiness, pendingCorrection.readiness);
    await assert.rejects(getParallelRun(null, approver, id, { reviewedFrom: afterLastReview, reviewedTo: reviewDates.at(-1) }),
      { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(exportParallelRun(db, other, id, reviewFilters), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    const firstPage = await getParallelRun(db, approver, id, { limit: '1' });
    assert.deepEqual(firstPage.observations.map(row => row.id), [second.id]);
    assert.equal(firstPage.nextCursor, second.id);
    assert.deepEqual(firstPage.summary, { total: '3', pending: '1', approved: '2', rejected: '0', matched: '2', divergent: '1' });
    const secondPage = await getParallelRun(db, approver, id, { limit: '1', cursor: firstPage.nextCursor });
    assert.deepEqual(secondPage.observations.map(row => row.id), [corrected.id]);
    assert.equal(secondPage.nextCursor, corrected.id);
    assert.equal(secondPage.truncated, true);
    const finalFilters = { limit: '1', cursor: secondPage.nextCursor.toUpperCase(), status: 'APPROVED' };
    const finalPage = await getParallelRun(db, approver, id, finalFilters);
    assert.deepEqual(finalPage.observations.map(row => row.id), [mismatch.id]);
    assert.equal(finalPage.nextCursor, null);
    assert.equal(finalPage.truncated, false);
    assert.deepEqual(finalPage.summary, { total: '2', pending: '0', approved: '2', rejected: '0', matched: '1', divergent: '1' });
    assert.deepEqual(finalPage.readiness, pendingCorrection.readiness);
    assert.deepEqual(await exportParallelRun(db, approver, id, finalFilters), {
      schemaVersion: 1, waveId: id, filters: { from: null, to: null, status: 'APPROVED', cursor: corrected.id, limit: 1 }, ...finalPage,
    });
    const matchingMetric = { metric: ' COMPRAS ', metricResult: 'MATCHED', limit: 1 };
    const metricPage = await getParallelRun(db, approver, id, matchingMetric);
    assert.deepEqual(metricPage.observations.map(row => row.id), [second.id]);
    assert.equal(metricPage.summary.total, '2');
    assert.equal(metricPage.summary.divergent, '0');
    const metricCursor = { ...matchingMetric, cursor: metricPage.nextCursor };
    const nextMetricPage = await getParallelRun(db, approver, id, metricCursor);
    assert.deepEqual(nextMetricPage.observations.map(row => row.checks), [corrected.checks]);
    assert.equal(nextMetricPage.summary.total, '2');
    assert.deepEqual(nextMetricPage.readiness, pendingCorrection.readiness);
    assert.deepEqual(await exportParallelRun(db, approver, id, metricCursor), {
      schemaVersion: 1, waveId: id,
      filters: { from: null, to: null, status: null, ...metricCursor, metric: 'COMPRAS' }, ...nextMetricPage,
    });
    const divergentMetric = await getParallelRun(db, approver, id, { metric: 'compras', metricResult: 'DIVERGENT' });
    assert.deepEqual(divergentMetric.observations.map(row => row.id), [mismatch.id]);
    const matchedNote = await getParallelRun(db, approver, id, { metric: 'notas', metricResult: 'MATCHED' });
    assert.deepEqual(matchedNote.observations.map(row => row.id), [mismatch.id]);
    assert.equal(matchedNote.summary.divergent, '1');
    for (const metric of ['notas', '%']) {
      const empty = await getParallelRun(db, approver, id, { metric, metricResult: 'DIVERGENT' });
      assert.deepEqual(empty.observations, []);
      assert.deepEqual(empty.readiness, pendingCorrection.readiness);
    }
    await assert.rejects(getParallelRun(null, approver, id, { metric: '   ' }), { code: 'INVALID_PARALLEL_RUN_INPUT' });
    await assert.rejects(getParallelRun(null, approver, id, { metricResult: 'APPROVED' }), { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(getParallelRun(db, approver, id, { cursor: id }), { code: 'INVALID_PARALLEL_RUN_CURSOR' });
    await assert.rejects(getParallelRun(null, approver, id, { limit: '101' }), { code: 'INVALID_PARALLEL_RUN_LIMIT' });
    const latestRevisions = await getParallelRun(db, approver, id, { revision: 'LATEST' });
    assert.deepEqual(latestRevisions.observations.map(row => row.id), [second.id, corrected.id]);
    assert.deepEqual(latestRevisions.readiness, pendingCorrection.readiness);
    assert.ok(latestRevisions.readiness.blockingCodes.includes('LATEST_REVISIONS_NOT_APPROVED'));
    const approvedFirstDay = { from: '2025-11-14', to: '2025-11-14', status: 'APPROVED' };
    const latestApproved = await getParallelRun(db, approver, id, { ...approvedFirstDay, revision: 'LATEST' });
    assert.deepEqual(latestApproved.observations, []);
    const latestDivergent = await getParallelRun(db, approver, id, { revision: 'LATEST', reconciliation: 'DIVERGENT' });
    assert.deepEqual(latestDivergent.observations, []);
    assert.deepEqual(latestDivergent.readiness, pendingCorrection.readiness);
    const supersededFilters = { ...approvedFirstDay, revision: 'SUPERSEDED', reconciliation: 'DIVERGENT' };
    const superseded = await exportParallelRun(db, planner, id, supersededFilters);
    assert.deepEqual(superseded.filters, supersededFilters);
    assert.deepEqual(superseded.observations.map(row => row.id), [mismatch.id]);
    assert.deepEqual(superseded.readiness, pendingCorrection.readiness);
    await assert.rejects(getParallelRun(null, approver, id, { revision: 'FIRST' }), { code: 'INVALID_PARALLEL_RUN_FILTERS' });
    await assert.rejects(exportParallelRun(db, other, id, supersededFilters), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    const parallelComparison = (await compare(id, parallelSnapshot.id)).sectionChanges.find(section => section.section === 'PARALLEL_RUN');
    const mismatchedObservation = parallelComparison.changes.find(change => change.id === mismatch.id);
    assert.deepEqual(mismatchedObservation.before, {
      reference: '2025-11-14', status: 'PENDING', details: { revision: 1, legacyReference: 'LEG-001', erpReference: 'ERP-001' },
      checks: [{ metric: 'Compras em centavos BRL', legacyCount: '9007199254740993', erpCount: '9007199254740994', difference: '1' },
        { metric: 'Notas', legacyCount: '5', erpCount: '5', difference: '0' }],
      checksTruncated: false,
    });
    assert.equal(mismatchedObservation.after.status, 'APPROVED');
    const correctedObservation = parallelComparison.changes.find(change => change.id === corrected.id);
    assert.equal(correctedObservation.kind, 'ADDED');
    assert.equal(correctedObservation.after.details.revision, 2);
    assert.deepEqual(correctedObservation.after.checks, [
      { metric: 'Compras em centavos BRL', legacyCount: '9007199254740993', erpCount: '9007199254740993', difference: '0' },
      { metric: 'Pedidos', legacyCount: '3', erpCount: '3', difference: '0' },
    ]);
    const reviews = await Promise.allSettled([review(corrected.id), review(corrected.id)]);
    assert.equal(reviews.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'PARALLEL_RUN_ALREADY_REVIEWED');
    const ready = (await getParallelRun(db, approver, id)).readiness;
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.blockingDays, []);
    assert.equal((await auditParallelCutover(db, planner, id)).status, 'NOT_AUTHORIZED');
    const authorizations = await Promise.allSettled([authorizeCutover(), authorizeCutover()]);
    const cutover = authorizations.find(result => result.status === 'fulfilled').value;
    assert.deepEqual(cutover.observationIds, [corrected.id, second.id]);
    const authorization = await auditParallelCutover(db, planner, id);
    assert.deepEqual(authorization, { schemaVersion: 1, waveId: id, cutoverId: cutover.id, authorizedAt: cutover.authorizedAt,
      recordedCount: '2', eligibleDays: '2', blockedDays: '0', issueCount: '0', issues: [],
      status: 'CONSISTENT', requiredDays: 2, truncated: false });
    await assert.rejects(auditParallelCutover(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    assert.equal(authorizations.find(result => result.status === 'rejected').reason.code, 'PARALLEL_RUN_CUTOVER_NOT_READY');
    assert.equal((await getRolloutWave(db, planner, id)).status, 'IN_PROGRESS');
    assert.equal((await getParallelRun(db, planner, id)).observations.length, 3);
    await assert.rejects(waveAction(approver, 'conclude'), { code: 'ROLLOUT_CUTOVER_CLOSE_BLOCKED' });
    assert.deepEqual((await bundleFor(id)).gaps, ['CONFIRMED_REHEARSAL_MISSING', 'CONFIRMED_WINDOW_MISSING']);
    const closure = await closureFor(id);
    assert.equal(closure.status, 'BLOCKED');
    assert.equal(closure.mode, 'AUTHORIZED_CUTOVER');
    assert.deepEqual(closure.blockers, ['CONFIRMED_REHEARSAL_MISSING', 'CONFIRMED_WINDOW_MISSING']);
    assert.equal(closure.evidence.cutoverId, cutover.id);
    const actionQuery = { closureAction: '1' };
    assert.equal(closure.closureAction, undefined);
    assert.deepEqual((await closureFor(id, approver, actionQuery)).closureAction,
      { allowed: false, blocker: 'ROLLOUT_CUTOVER_CLOSE_BLOCKED' });
    assert.deepEqual((await closureFor(id, planner, actionQuery)).closureAction,
      { allowed: false, blocker: 'ROLLOUT_ACCESS_DENIED' });
    assert.deepEqual((await closureFor(id, { ...approver, id: planner.id }, actionQuery)).closureAction,
      { allowed: false, blocker: 'ROLLOUT_SEGREGATION_REQUIRED' });
    await assert.rejects(closureFor(id, approver, { closureAction: '0' }), { code: 'INVALID_ROLLOUT_CLOSURE_ACTION' });
    await assert.rejects(closureFor(id, other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(observe('2025-11-16', '9007199254740993'), { code: 'PARALLEL_RUN_AUTHORIZED' });
    await assert.rejects(db.query('UPDATE erp_rollout_parallel_observation SET reason = $2 WHERE id = $1',
      [mismatch.id, 'alteração direta']), { code: 'P0001' });

    await assert.rejects(listCutoverRehearsals(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(listCutoverRehearsals(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(recordRehearsal({}, approver), { code: 'ROLLOUT_REHEARSAL_ACCESS_DENIED' });
    await assert.rejects(recordRehearsal({ baselineCount: 9007199254740992 }), { code: 'INVALID_ROLLOUT_REHEARSAL_COUNT' });
    await assert.rejects(recordRehearsal({ targetMinutes: 0 }), { code: 'INVALID_ROLLOUT_REHEARSAL_MINUTES' });
    const failed = await recordRehearsal({ restoredCount: '9007199254740992' });
    assert.equal(failed.cutoverId, cutover.id);
    assert.equal(failed.restoredWithinTarget, false);
    assert.equal(failed.status, 'PENDING');
    const pendingRehearsals = await listCutoverRehearsals(db, planner, id, { status: 'PENDING', outcome: 'OUTSIDE_TARGET' });
    assert.deepEqual(pendingRehearsals.rehearsals.map(item => item.id), [failed.id]);
    const reviewOptions = { reference: failed.reference, reviewActions: '1' };
    const possibleReviews = await listCutoverRehearsals(db, approver, id, reviewOptions);
    const action = blocker => ({ allowed: blocker === null, blocker });
    assert.deepEqual(possibleReviews.rehearsals[0].reviewActions, {
      confirm: action('ROLLOUT_REHEARSAL_TARGET_NOT_MET'), return: action(null),
    });
    const exportReviewOptions = await exportCutoverRehearsals(db, approver, id, reviewOptions);
    assert.deepEqual(exportReviewOptions, { schemaVersion: 1, waveId: id, ...possibleReviews });
    const blockedReviews = async (actor, blocker, filters = reviewOptions) => {
      const report = await listCutoverRehearsals(db, actor, id, filters);
      assert.deepEqual(report.rehearsals[0].reviewActions, { confirm: action(blocker), return: action(blocker) });
    };
    await blockedReviews(planner, 'ROLLOUT_REHEARSAL_ACCESS_DENIED');
    await blockedReviews({ ...approver, id: planner.id }, 'ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED');
    await blockedReviews(approver, 'ROLLOUT_REHEARSAL_HISTORICAL_READ_ONLY',
      { ...reviewOptions, asOf: new Date(failed.createdAt).toISOString().slice(0, 10) });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { reviewActions: '0' }),
      { code: 'INVALID_ROLLOUT_REHEARSAL_REVIEW_ACTIONS' });
    const rehearsalSnapshot = await transaction(db, client => createEvidenceAttestation(client, planner, id,
      { reason: 'Guardar os resultados do ensaio antes da revisão' }), { consistentSnapshot: true });
    await transaction(db, client => reviewEvidenceAttestation(client, approver, id, rehearsalSnapshot.id,
      { decision: 'return', reason: 'Aguardar a revisão dos resultados do ensaio' }));
    await assert.rejects(recordRehearsal({ reference: 'ENSAIO-2' }), { code: 'ROLLOUT_REHEARSAL_REVIEW_PENDING' });
    await assert.rejects(reviewRehearsal(failed.id, 'return', { ...approver, id: planner.id }),
      { code: 'ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED' });
    await assert.rejects(reviewRehearsal(failed.id, 'return', { ...approver, branchId: 'other' }),
      { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(reviewRehearsal(failed.id), { code: 'ROLLOUT_REHEARSAL_TARGET_NOT_MET' });
    assert.equal((await reviewRehearsal(failed.id, 'return')).status, 'RETURNED');
    await blockedReviews(approver, 'ROLLOUT_REHEARSAL_ALREADY_REVIEWED');
    const rehearsalDiff = (await compare(id, rehearsalSnapshot.id)).sectionChanges.find(section => section.section === 'REHEARSALS');
    assert.deepEqual(rehearsalDiff.changes[0].before.details, {
      baselineCount: failed.baselineCount, restoredCount: '9007199254740992', targetMinutes: failed.targetMinutes,
      elapsedMinutes: failed.elapsedMinutes, restoredWithinTarget: false,
    });
    assert.equal(rehearsalDiff.changes[0].after.status, 'RETURNED');
    assert.deepEqual(rehearsalDiff.changes[0].after.details, rehearsalDiff.changes[0].before.details);
    await assert.rejects(recordRehearsal({ reference: 'ensaio-1' }), { code: 'ROLLOUT_REHEARSAL_DUPLICATE_REFERENCE' });

    await waveAction(approver, 'pause');
    const overdue = await recordRehearsal({ reference: 'ENSAIO-2', elapsedMinutes: 31, backupReference: 'BACKUP-2' });
    await assert.rejects(reviewRehearsal(overdue.id), { code: 'ROLLOUT_REHEARSAL_TARGET_NOT_MET' });
    await reviewRehearsal(overdue.id, 'return');
    const creationRace = await Promise.allSettled(['ENSAIO-3', 'ENSAIO-4'].map(reference => recordRehearsal({ reference })));
    const passed = creationRace.find(result => result.status === 'fulfilled').value;
    assert.equal(creationRace.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_REHEARSAL_REVIEW_PENDING');
    assert.equal(passed.baselineCount, '9007199254740993');
    assert.equal(passed.restoredWithinTarget, true);
    const decisionRace = await Promise.allSettled([reviewRehearsal(passed.id), reviewRehearsal(passed.id)]);
    assert.equal(decisionRace.find(result => result.status === 'fulfilled').value.status, 'CONFIRMED');
    assert.equal(decisionRace.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_REHEARSAL_ALREADY_REVIEWED');
    const { rehearsals } = await listCutoverRehearsals(db, approver, id);
    assert.deepEqual(rehearsals.map(item => item.status), ['CONFIRMED', 'RETURNED', 'RETURNED']);
    assert.equal(rehearsals[0].reviewedBy, approver.id);
    const comparison = await compareCutoverRehearsal(db, approver, id, overdue.id);
    assert.equal(comparison.waveId, id);
    assert.equal(comparison.current.id, overdue.id);
    assert.equal(comparison.previous.id, failed.id);
    assert.deepEqual(comparison.variation, { baselineCount: '0', restoredCount: '1', targetMinutes: '0', elapsedMinutes: '1' });
    assert.deepEqual(comparison.references, [{ field: 'backupReference', before: failed.backupReference, after: 'BACKUP-2' }]);
    assert.deepEqual(await compareCutoverRehearsal(db, planner, id, failed.id),
      { schemaVersion: 1, waveId: id, current: rehearsals[2], previous: null, variation: null, references: [] });
    await assert.rejects(compareCutoverRehearsal(db, other, id, passed.id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(compareCutoverRehearsal(db, planner, id, randomUUID()), { code: 'ROLLOUT_REHEARSAL_NOT_FOUND' });
    const exportedRehearsals = await exportCutoverRehearsals(db, planner, id.toUpperCase());
    assert.deepEqual(exportedRehearsals, { schemaVersion: 1, waveId: id, rehearsals, truncated: false });
    assert.equal(exportedRehearsals.rehearsals[0].baselineCount, '9007199254740993');
    const rehearsalFilters = { status: 'RETURNED', outcome: 'OUTSIDE_TARGET', reference: 'ensaio-1' };
    const filteredRehearsals = await listCutoverRehearsals(db, approver, id, rehearsalFilters);
    assert.deepEqual(filteredRehearsals.rehearsals.map(item => item.id), [failed.id]);
    assert.deepEqual(await exportCutoverRehearsals(db, planner, id, rehearsalFilters), {
      schemaVersion: 1, waveId: id, ...filteredRehearsals,
    });
    assert.deepEqual((await listCutoverRehearsals(db, planner, id, { ...rehearsalFilters, outcome: 'WITHIN_TARGET' })).rehearsals, []);
    const countFailure = { failureCause: 'COUNT_MISMATCH', limit: 1 };
    const countPage = await listCutoverRehearsals(db, approver, id, countFailure);
    assert.equal(countPage.filteredCount, 1);
    assert.deepEqual(countPage.rehearsals.map(row => [row.id, row.diagnosis]), [
      [failed.id, { failureCause: 'COUNT_MISMATCH', countDelta: '-1', minutesDelta: failed.elapsedMinutes - failed.targetMinutes }],
    ]);
    assert.deepEqual(await exportCutoverRehearsals(db, planner, id, countFailure), {
      schemaVersion: 1, waveId: id, ...countPage,
    });
    const timePage = await listCutoverRehearsals(db, planner, id, { failureCause: 'TIME_EXCEEDED' });
    assert.deepEqual(timePage.rehearsals.map(row => [row.id, row.diagnosis]), [
      [overdue.id, { failureCause: 'TIME_EXCEEDED', countDelta: '0', minutesDelta: 1 }],
    ]);
    assert.deepEqual((await listCutoverRehearsals(db, approver, id, { failureCause: 'BOTH' })).rehearsals, []);
    const successPage = await listCutoverRehearsals(db, approver, id, { outcome: 'WITHIN_TARGET', diagnosis: '1' });
    assert.deepEqual(successPage.rehearsals.map(row => [row.id, row.diagnosis]), [
      [passed.id, { failureCause: null, countDelta: '0', minutesDelta: passed.elapsedMinutes - passed.targetMinutes }],
    ]);
    await assert.rejects(listCutoverRehearsals(null, planner, id, { failureCause: 'OTHER' }), { code: 'INVALID_ROLLOUT_REHEARSAL_FILTERS' });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { diagnosis: '0' }), { code: 'INVALID_ROLLOUT_REHEARSAL_FILTERS' });
    const returnedPage = await listCutoverRehearsals(db, planner, id, { status: 'RETURNED', limit: '1' });
    assert.deepEqual(returnedPage.rehearsals.map(item => item.id), [overdue.id]);
    assert.equal(returnedPage.filteredCount, 2);
    assert.equal(returnedPage.nextCursor, overdue.id);
    assert.equal(returnedPage.truncated, true);
    const returnedNextFilters = { status: 'RETURNED', limit: 1, cursor: returnedPage.nextCursor.toUpperCase() };
    const returnedNext = await listCutoverRehearsals(db, approver, id, returnedNextFilters);
    assert.deepEqual(returnedNext.rehearsals.map(item => item.id), [failed.id]);
    assert.deepEqual(returnedNext.filters, { ...returnedNextFilters, cursor: overdue.id });
    assert.equal(returnedNext.filteredCount, 2);
    assert.equal(returnedNext.nextCursor, null);
    assert.equal(returnedNext.truncated, false);
    assert.deepEqual(await exportCutoverRehearsals(db, planner, id, returnedNextFilters), {
      schemaVersion: 1, waveId: id, ...returnedNext,
    });
    const exhaustedPage = await listCutoverRehearsals(db, planner, id, { status: 'RETURNED', cursor: failed.id });
    assert.deepEqual(exhaustedPage.rehearsals, []);
    assert.equal(exhaustedPage.filteredCount, 2);
    const historicalSelection = { asOf: '2099-04-30', status: 'PENDING', limit: 1 };
    const historicalId = randomUUID();
    const nextDayId = randomUUID();
    const historyClient = await db.connect();
    try {
      await historyClient.query('BEGIN');
      await historyClient.query(`INSERT INTO erp_rollout_cutover_rehearsal
        (id, cutover_id, reference, backup_reference, restoration_reference, baseline_count, restored_count,
          target_minutes, elapsed_minutes, reason, created_by, created_at)
        VALUES ($1, $3, 'ENS-HISTÓRICO', 'BACKUP', 'RESTAURO', 1, 1, 10, 9, 'Ensaio do recorte', $4, '2099-04-30T23:59:59.999999Z'),
          ($2, $3, 'ENS-POSTERIOR', 'BACKUP', 'RESTAURO', 1, 1, 10, 9, 'Ensaio posterior', $4, '2099-05-01T00:00:00Z')`,
      [historicalId, nextDayId, cutover.id, planner.id]);
      await historyClient.query(`INSERT INTO erp_rollout_cutover_rehearsal_review
        (rehearsal_id, status, reason, reviewed_by, reviewed_at)
        VALUES ($1, 'CONFIRMED', 'Parecer posterior', $2, '2099-05-01T00:00:00Z')`, [historicalId, approver.id]);
      const historical = await listCutoverRehearsals(historyClient, planner, id, historicalSelection);
      assert.deepEqual(historical.filters, historicalSelection);
      assert.equal(historical.filteredCount, 1);
      assert.deepEqual(historical.rehearsals.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
        [[historicalId, 'PENDING', null, null, null]]);
      assert.deepEqual(await exportCutoverRehearsals(historyClient, planner, id, historicalSelection),
        { schemaVersion: 1, waveId: id, ...historical });
      await assert.rejects(listCutoverRehearsals(historyClient, planner, id, { ...historicalSelection, cursor: nextDayId }),
        { code: 'INVALID_ROLLOUT_REHEARSAL_PAGE' });
      const nextDay = await listCutoverRehearsals(historyClient, planner, id, { asOf: '2099-05-01', limit: 2 });
      assert.deepEqual(nextDay.rehearsals.map(row => [row.id, row.status]), [[nextDayId, 'PENDING'], [historicalId, 'CONFIRMED']]);
      const registeredWindow = { createdFrom: '2099-04-30', createdTo: '2099-05-01', limit: 1 };
      const firstRegistered = await listCutoverRehearsals(historyClient, approver, id, registeredWindow);
      assert.equal(firstRegistered.filteredCount, 2);
      assert.deepEqual(firstRegistered.rehearsals.map(row => row.id), [nextDayId]);
      const nextRegistered = await listCutoverRehearsals(historyClient, approver, id, { ...registeredWindow, cursor: firstRegistered.nextCursor });
      assert.equal(nextRegistered.filteredCount, 2);
      assert.deepEqual(nextRegistered.rehearsals.map(row => row.id), [historicalId]);
      const createdOnCut = { ...historicalSelection, createdFrom: '2099-04-30', createdTo: '2099-04-30' };
      assert.deepEqual(await exportCutoverRehearsals(historyClient, approver, id, createdOnCut),
        { schemaVersion: 1, waveId: id, ...historical, filters: createdOnCut });
      assert.deepEqual((await listCutoverRehearsals(historyClient, planner, id, { asOf: '2099-04-30', createdFrom: '2099-05-01' })).rehearsals, []);
      const historicComparison = await compareCutoverRehearsal(historyClient, planner, id, historicalId, historicalSelection);
      assert.equal(historicComparison.asOf, historicalSelection.asOf);
      assert.deepEqual(historicComparison.current, historical.rehearsals[0]);
      assert.equal(historicComparison.previous.id, passed.id);
      assert.equal(historicComparison.previous.status, 'CONFIRMED');
      assert.equal(historicComparison.variation.baselineCount, String(1n - BigInt(passed.baselineCount)));
      const nextComparison = await compareCutoverRehearsal(historyClient, planner, id, nextDayId, { asOf: '2099-05-01' });
      assert.deepEqual(nextComparison.current, nextDay.rehearsals[0]);
      assert.deepEqual(nextComparison.previous, nextDay.rehearsals[1]);
      await assert.rejects(compareCutoverRehearsal(historyClient, planner, id, nextDayId, historicalSelection),
        { code: 'ROLLOUT_REHEARSAL_NOT_FOUND' });
      await assert.rejects(compareCutoverRehearsal(historyClient, other, id, historicalId, historicalSelection),
        { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    } finally {
      await historyClient.query('ROLLBACK');
      historyClient.release();
    }
    await assert.rejects(listCutoverRehearsals(null, planner, id, { asOf: '2099-04-31' }),
      { code: 'INVALID_ROLLOUT_REHEARSAL_CUTOFF' });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { createdFrom: '2099-05-01', createdTo: '2099-04-30' }),
      { code: 'INVALID_ROLLOUT_REHEARSAL_CREATED_RANGE' });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { createdTo: '2099-04-31' }),
      { code: 'INVALID_ROLLOUT_REHEARSAL_CREATED_RANGE' });
    await assert.rejects(compareCutoverRehearsal(null, planner, id, historicalId, { asOf: '2099-04-31' }),
      { code: 'INVALID_ROLLOUT_REHEARSAL_CUTOFF' });
    await assert.rejects(listCutoverRehearsals(db, planner, id, { cursor: randomUUID() }), { code: 'INVALID_ROLLOUT_REHEARSAL_PAGE' });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { limit: 101 }), { code: 'INVALID_ROLLOUT_REHEARSAL_PAGE' });
    await assert.rejects(listCutoverRehearsals(null, planner, id, { status: 'APPROVED' }), { code: 'INVALID_ROLLOUT_REHEARSAL_FILTERS' });
    await assert.rejects(listCutoverRehearsals(db, other, id, rehearsalFilters), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(exportCutoverRehearsals(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(exportCutoverRehearsals(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
    await assert.rejects(exportCutoverRehearsals(db, { ...planner, role: 'controller' }, id),
      { code: 'ROLLOUT_REHEARSAL_ACCESS_DENIED' });
    assert.equal((await getRolloutWave(db, planner, id)).status, 'PAUSED');
    assert.equal((await getParallelRun(db, planner, id)).cutover.id, cutover.id);
    await assert.rejects(db.query('UPDATE erp_rollout_cutover_rehearsal SET reason = $2 WHERE id = $1',
      [passed.id, 'alteração direta']), { code: 'P0001' });
    await assert.rejects(db.query('DELETE FROM erp_rollout_cutover_rehearsal_review WHERE rehearsal_id = $1',
      [passed.id]), { code: 'P0001' });
    await parallelTest.test('janela de corte versiona a comunicação e conserva a versão confirmada', async () => {
      await assert.rejects(listCutoverWindows(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(recordWindow({}, other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(recordWindow({}, approver), { code: 'CUTOVER_WINDOW_ACCESS_DENIED' });
      await assert.rejects(recordWindow({ communicatedAt: '2025-02-30T10:00-03:00' }), { code: 'INVALID_CUTOVER_WINDOW_TIME' });
      await assert.rejects(recordWindow({ startsAt: '2025-11-20T22:00' }), { code: 'INVALID_CUTOVER_WINDOW_TIME' });
      await assert.rejects(recordWindow({ endsAt: '2025-11-21T00:00Z' }), { code: 'INVALID_CUTOVER_WINDOW_CHRONOLOGY' });
      await assert.rejects(recordWindow({ startsAt: '2099-08-02T00:00Z', endsAt: '2099-08-02T01:00Z',
        communicatedAt: '2099-08-01T22:00Z' }), { code: 'CUTOVER_WINDOW_COMMUNICATION_IN_FUTURE' });
      const registrations = await Promise.allSettled([recordWindow(), recordWindow()]);
      const first = registrations.find(result => result.status === 'fulfilled').value;
      assert.equal(registrations.find(result => result.status === 'rejected').reason.code, 'CUTOVER_WINDOW_REVIEW_PENDING');
      assert.equal(first.cutoverId, cutover.id);
      assert.equal(first.startsAt.toISOString(), '2025-11-21T01:00:00.000Z');
      assert.equal(first.status, 'PENDING');
      const actionQuery = { status: 'PENDING', reviewAction: '1', limit: 1 };
      const eligible = await listCutoverWindows(db, approver, id, actionQuery);
      assert.deepEqual(eligible.windows[0].reviewAction, { allowed: true, blocker: null });
      assert.deepEqual(await exportCutoverWindows(db, approver, id, actionQuery),
        { schemaVersion: 1, waveId: id, filters: actionQuery, ...eligible });
      const plannerView = await listCutoverWindows(db, planner, id, actionQuery);
      assert.deepEqual(plannerView.windows[0].reviewAction, { allowed: false, blocker: 'CUTOVER_WINDOW_ACCESS_DENIED' });
      const authorView = await listCutoverWindows(db, { ...approver, id: planner.id }, id, actionQuery);
      assert.deepEqual(authorView.windows[0].reviewAction, { allowed: false, blocker: 'CUTOVER_WINDOW_SEGREGATION_REQUIRED' });
      await transaction(db, async client => {
        await client.query('SAVEPOINT inactive_window');
        await client.query("UPDATE erp_rollout_wave SET status = 'CONCLUDED' WHERE id = $1", [id]);
        const inactive = await listCutoverWindows(client, approver, id, actionQuery);
        assert.deepEqual(inactive.windows[0].reviewAction, { allowed: false, blocker: 'CUTOVER_WINDOW_WAVE_STATE' });
        await client.query('ROLLBACK TO SAVEPOINT inactive_window');
      });
      await assert.rejects(listCutoverWindows(db, approver, id, { reviewAction: '0' }),
        { code: 'INVALID_CUTOVER_WINDOW_REVIEW_ACTION' });
      await assert.rejects(listCutoverWindows(db, external, id, actionQuery), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(reviewWindow(first.id, 'confirm', { ...approver, id: planner.id }), { code: 'CUTOVER_WINDOW_SEGREGATION_REQUIRED' });
      await assert.rejects(reviewWindow(first.id, 'confirm', { ...approver, branchId: 'other' }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      const windowReviews = await Promise.allSettled([reviewWindow(first.id), reviewWindow(first.id)]);
      assert.equal(windowReviews.find(result => result.status === 'fulfilled').value.status, 'CONFIRMED');
      assert.equal(windowReviews.find(result => result.status === 'rejected').reason.code, 'CUTOVER_WINDOW_ALREADY_REVIEWED');
      const reviewedView = await listCutoverWindows(db, approver, id, { reviewAction: '1' });
      assert.deepEqual(reviewedView.windows[0].reviewAction, { allowed: false, blocker: 'CUTOVER_WINDOW_ALREADY_REVIEWED' });
      const second = await recordWindow({ communicationReference: 'AVISO-2' });
      assert.equal((await listCutoverWindows(db, planner, id)).effectiveWindowId, first.id);
      const reviewSelection = { evidenceReview: '1', severeLimit: '1' };
      const awaitingReview = await getWaveClosureReadiness(db, planner, id, reviewSelection);
      assert.equal(awaitingReview.evidence.window.id, first.id);
      assert.deepEqual(awaitingReview.evidence.evidenceReview.map(({ type, latest, pending, confirmed, returned }) =>
        [type, latest?.id ?? null, latest?.status ?? null, pending, confirmed, returned]), [
        ['REHEARSAL', passed.id, 'CONFIRMED', '0', '1', '2'],
        ['WINDOW', second.id, 'PENDING', '1', '1', '0'],
        ['EXCEPTION', null, null, '0', '0', '0'],
      ]);
      assert.equal(awaitingReview.evidence.evidenceReview[1].latest.reviewedAt, null);
      assert.equal((await getWaveClosureReadiness(db, planner, id)).evidence.evidenceReview, undefined);
      await assert.rejects(getWaveClosureReadiness(db, other, id, reviewSelection), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(getWaveClosureReadiness(db, planner, id, { evidenceReview: '0' }),
        { code: 'INVALID_ROLLOUT_CLOSURE_EVIDENCE_REVIEW' });
      const windowDiff = (await compare(id, rehearsalSnapshot.id)).sectionChanges.find(section => section.section === 'CUTOVER_WINDOWS');
      assert.deepEqual(windowDiff.changes[0].after.details, {
        startsAt: first.startsAt.toISOString(), endsAt: first.endsAt.toISOString(), communicatedAt: first.communicatedAt.toISOString(),
      });
      assert.equal((await reviewWindow(second.id, 'return')).status, 'RETURNED');
      assert.equal((await listCutoverWindows(db, planner, id)).effectiveWindowId, first.id);
      const returnedWindow = (await getWaveClosureReadiness(db, approver, id, reviewSelection)).evidence.evidenceReview[1];
      assert.equal(returnedWindow.latest.status, 'RETURNED');
      assert.equal(returnedWindow.returned, '1');
      const third = await recordWindow({ communicationReference: 'AVISO-3' });
      await reviewWindow(third.id);
      const result = await listCutoverWindows(db, planner, id);
      assert.equal(result.effectiveWindowId, third.id);
      assert.deepEqual(result.windows.map(row => [row.revision, row.status]), [[3, 'CONFIRMED'], [2, 'RETURNED'], [1, 'CONFIRMED']]);
      const exported = await exportCutoverWindows(db, approver, id.toUpperCase());
      assert.deepEqual(exported, { schemaVersion: 1, waveId: id, ...result });
      assert.equal(exported.windows[0].communicationReference, 'AVISO-3');
      const windowSelection = { status: 'RETURNED', reference: ' aviso-2 ', from: '2025-11-21', to: '2025-11-21' };
      const selectedWindows = await listCutoverWindows(db, planner, id, windowSelection);
      assert.deepEqual(selectedWindows, { windows: [result.windows[1]], effectiveWindowId: third.id, truncated: false });
      assert.deepEqual(await exportCutoverWindows(db, approver, id, windowSelection), {
        schemaVersion: 1, waveId: id, filters: { ...windowSelection, reference: 'aviso-2' }, ...selectedWindows,
      });
      assert.deepEqual(await listCutoverWindows(db, planner, id, { to: '2025-11-20' }), {
        windows: [], effectiveWindowId: third.id, truncated: false,
      });
      const pageSelection = { status: 'CONFIRMED', from: '2025-11-21', to: '2025-11-21', limit: '1' };
      const firstPage = await listCutoverWindows(db, planner, id, pageSelection);
      assert.deepEqual(firstPage, { windows: [result.windows[0]], effectiveWindowId: third.id, truncated: true,
        filteredCount: 2, nextBeforeRevision: third.revision });
      const secondSelection = { ...pageSelection, beforeRevision: String(firstPage.nextBeforeRevision) };
      const secondPage = await listCutoverWindows(db, planner, id, secondSelection);
      assert.deepEqual(secondPage, { windows: [result.windows[2]], effectiveWindowId: third.id, truncated: false,
        filteredCount: 2, nextBeforeRevision: null });
      assert.deepEqual(await exportCutoverWindows(db, approver, id, secondSelection), {
        schemaVersion: 1, waveId: id, filters: { ...pageSelection, limit: 1, beforeRevision: 3 }, ...secondPage,
      });
      assert.deepEqual(await listCutoverWindows(db, planner, id, { ...pageSelection, beforeRevision: '1' }), {
        windows: [], effectiveWindowId: third.id, truncated: false, filteredCount: 2, nextBeforeRevision: null,
      });
      await assert.rejects(listCutoverWindows(db, external, id, secondSelection), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(listCutoverWindows(null, planner, id, { limit: '101' }), { code: 'INVALID_CUTOVER_WINDOW_PAGE' });
      await assert.rejects(listCutoverWindows(null, planner, id, { beforeRevision: '2147483648' }),
        { code: 'INVALID_CUTOVER_WINDOW_PAGE' });
      await assert.rejects(listCutoverWindows(db, planner, id, { from: '2025-11-22', to: '2025-11-21' }),
        { code: 'INVALID_CUTOVER_WINDOW_FILTER_DATES' });
      await assert.rejects(listCutoverWindows(db, external, id, windowSelection), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportCutoverWindows(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportCutoverWindows(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportCutoverWindows(db, { ...planner, role: 'controller' }, id),
        { code: 'CUTOVER_WINDOW_ACCESS_DENIED' });
      await assert.rejects(db.query('DELETE FROM erp_rollout_cutover_window WHERE id = $1', [third.id]), { code: 'P0001' });
      await assert.rejects(db.query('DELETE FROM erp_rollout_cutover_window_review WHERE window_id = $1', [third.id]), { code: 'P0001' });
    });
    await waveAction(approver, 'resume');
    const discardReadinessPage = new Error('Descartar ocorrências usadas na paginação');
    await assert.rejects(transaction(db, async client => {
      await client.query(`INSERT INTO erp_rollout_support_issue (id, cutover_id, category, severity, reference, summary, created_by, created_at)
        SELECT id, $1, 'OPERATIONAL', CASE WHEN n <= 13 THEN 'CRITICAL' ELSE 'HIGH' END,
          'PAGINA-' || n, 'Ocorrência do ensaio de paginação', $3, '2026-12-20T00:00:00Z'::timestamptz
        FROM unnest($2::uuid[]) WITH ORDINALITY AS seeded(id, n)`, [cutover.id, Array.from({ length: 26 }, () => randomUUID()), planner.id]);
      const low = await createRolloutSupportIssue(client, planner, id, {
        category: 'OPERATIONAL', severity: 'LOW', reference: 'PAGINA-BAIXA', summary: 'Tratativa não grave',
      });
      await actOnRolloutSupportIssue(client, planner, id, low.id, { action: 'start', reason: 'Triagem iniciada' });
      const legacy = await getWaveClosureReadiness(client, planner, id);
      const first = await getWaveClosureReadiness(client, planner, id, { severeLimit: '25' });
      const withSummary = await getWaveClosureReadiness(client, planner, id, { severeLimit: '1', supportSummary: '1' });
      assert.equal(withSummary.evidence.severeIssues.length, 1);
      assert.equal(legacy.evidence.supportSummary, undefined);
      assert.deepEqual(withSummary.evidence.supportSummary.map(({ severity, status, count }) => [severity, status, count]),
        [['CRITICAL', 'OPEN', '13'], ['HIGH', 'OPEN', '13'], ['LOW', 'IN_PROGRESS', '1']]);
      assert.equal(new Date(withSummary.evidence.supportSummary[0].oldestOpenedAt).toISOString(), '2026-12-20T00:00:00.000Z');
      assert.equal(withSummary.summary.openIssues, '27');
      assert.equal(first.summary.openSevereIssues, '26');
      assert.deepEqual(first.blockers, ['SEVERE_ISSUES_OPEN']);
      assert.deepEqual(first.evidence.severeIssues, legacy.evidence.severeIssues);
      assert.equal(first.evidence.severeIssuesTruncated, true);
      assert.ok(first.evidence.severeIssues.slice(0, 13).every(issue => issue.severity === 'CRITICAL'));
      const selection = { severeSeverity: 'HIGH', severeLimit: 12, supportSummary: '1' };
      const high = await getWaveClosureReadiness(client, planner, id, selection);
      assert.equal(high.evidence.severeSeverity, 'HIGH');
      assert.equal(high.evidence.severeFilteredCount, '13');
      assert.equal(high.evidence.severeIssues.length, 12);
      assert.ok(high.evidence.severeIssues.every(issue => issue.severity === 'HIGH'));
      assert.deepEqual(high.summary, first.summary);
      assert.deepEqual(high.blockers, first.blockers);
      assert.deepEqual(high.evidence.supportSummary, withSummary.evidence.supportSummary);
      const highNext = await getWaveClosureReadiness(client, approver, id, { ...selection, severeCursor: high.evidence.nextSevereCursor });
      assert.equal(highNext.evidence.severeIssues.length, 1);
      assert.equal(highNext.evidence.severeIssues[0].severity, 'HIGH');
      assert.equal(highNext.evidence.severeFilteredCount, '13');
      assert.equal(highNext.evidence.nextSevereCursor, null);
      const stagedHigh = await getWaveClosureReadiness(client, approver, id, { ...selection, severeStatus: 'OPEN', severeLimit: 1 });
      assert.equal(stagedHigh.evidence.severeStatus, 'OPEN');
      assert.equal(stagedHigh.evidence.severeFilteredCount, '13');
      assert.equal(stagedHigh.evidence.severeIssues[0].status, 'OPEN');
      assert.ok(stagedHigh.evidence.severeIssues[0].openedAt);
      const stagedNext = await getWaveClosureReadiness(client, approver, id,
        { ...selection, severeStatus: 'OPEN', severeLimit: 1, severeCursor: stagedHigh.evidence.nextSevereCursor });
      assert.equal(stagedNext.evidence.severeFilteredCount, '13');
      assert.notEqual(stagedNext.evidence.severeIssues[0].id, stagedHigh.evidence.severeIssues[0].id);
      const emptyStage = await getWaveClosureReadiness(client, approver, id, { ...selection, severeStatus: 'RESOLVED' });
      assert.deepEqual(emptyStage.evidence.severeIssues, []);
      assert.equal(emptyStage.evidence.severeFilteredCount, '0');
      assert.deepEqual(emptyStage.summary, first.summary);
      assert.deepEqual(emptyStage.blockers, first.blockers);
      const openedSelection = { ...selection, severeStatus: 'OPEN', severeOpenedFrom: '2026-12-20', severeOpenedTo: '2026-12-20' };
      const opened = await getWaveClosureReadiness(client, approver, id, openedSelection);
      assert.equal(opened.evidence.severeOpenedFrom, '2026-12-20');
      assert.equal(opened.evidence.severeOpenedTo, '2026-12-20');
      assert.equal(opened.evidence.severeFilteredCount, '13');
      assert.deepEqual(opened.evidence.severeIssues.map(issue => new Date(issue.openedAt).toISOString()),
        Array.from({ length: 12 }, () => '2026-12-20T00:00:00.000Z'));
      const nextOpened = await getWaveClosureReadiness(client, approver, id,
        { ...openedSelection, severeCursor: opened.evidence.nextSevereCursor });
      assert.equal(nextOpened.evidence.severeFilteredCount, '13');
      assert.equal(nextOpened.evidence.severeIssues.length, 1);
      assert.ok(!opened.evidence.severeIssues.some(issue => issue.id === nextOpened.evidence.severeIssues[0].id));
      const beforeOpened = await getWaveClosureReadiness(client, approver, id, { severeOpenedTo: '2026-12-19' });
      assert.equal(beforeOpened.evidence.severeFilteredCount, '0');
      assert.deepEqual(beforeOpened.evidence.severeIssues, []);
      assert.deepEqual(beforeOpened.summary, first.summary);
      assert.deepEqual(beforeOpened.blockers, first.blockers);
      for (const invalidDates of [{ severeOpenedTo: '2026-02-29' }, { ...openedSelection, severeOpenedFrom: '2026-12-21' }]) {
        await assert.rejects(getWaveClosureReadiness(client, approver, id, invalidDates),
          { code: 'INVALID_ROLLOUT_CLOSURE_ISSUE_DATES' });
      }
      await assert.rejects(getWaveClosureReadiness(client, approver, id, { severeStatus: 'CLOSED' }),
        { code: 'INVALID_ROLLOUT_CLOSURE_ISSUE_STATUS' });
      await assert.rejects(getWaveClosureReadiness(client, planner, id, { severeSeverity: 'CRITICAL',
        severeCursor: high.evidence.nextSevereCursor }), { code: 'INVALID_ROLLOUT_CLOSURE_CURSOR' });
      await assert.rejects(getWaveClosureReadiness(client, planner, id, { severeSeverity: 'LOW' }),
        { code: 'INVALID_ROLLOUT_CLOSURE_SEVERITY' });
      const cursor = first.evidence.nextSevereCursor;
      for (const action of ['start', 'resolve', 'close']) {
        await actOnRolloutSupportIssue(client, action === 'close' ? approver : planner, id, cursor, {
          action, reason: 'Tratativa no ensaio de paginação', ...(action === 'resolve' ? { evidenceReference: 'PAGINA-CORRECAO' } : {}),
        });
      }
      const last = await getWaveClosureReadiness(client, approver, id, { severeLimit: 25, severeCursor: cursor, supportSummary: '1' });
      assert.equal(last.summary.openSevereIssues, '25');
      assert.deepEqual(last.blockers, first.blockers);
      assert.equal(last.evidence.severeIssues.length, 1);
      assert.ok(!first.evidence.severeIssues.some(item => item.id === last.evidence.severeIssues[0].id));
      assert.equal(last.evidence.severeIssuesTruncated, false);
      assert.equal(last.evidence.nextSevereCursor, null);
      assert.deepEqual(last.evidence.supportSummary.map(row => row.count), ['13', '12', '1']);
      await assert.rejects(getWaveClosureReadiness(client, planner, id, { supportSummary: '0' }), { code: 'INVALID_ROLLOUT_CLOSURE_SUPPORT_SUMMARY' });
      await assert.rejects(getWaveClosureReadiness(client, planner, id, { severeLimit: '26' }), { code: 'INVALID_ROLLOUT_CLOSURE_LIMIT' });
      await assert.rejects(getWaveClosureReadiness(client, planner, id, { severeCursor: randomUUID() }), { code: 'INVALID_ROLLOUT_CLOSURE_CURSOR' });
      await assert.rejects(getWaveClosureReadiness(client, other, id, { severeCursor: cursor }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      throw discardReadinessPage;
    }), { message: discardReadinessPage.message });
    const revertClosureTest = new Error('Descartar ocorrências do ensaio de conclusão');
    await assert.rejects(transaction(db, async client => {
      const issue = await createRolloutSupportIssue(client, planner, id, {
        category: 'DOCUMENT_REJECTION', severity: 'HIGH', reference: 'ENCERRAMENTO-01', summary: 'Falha grave na conclusão',
      });
      const conclude = () => actOnRolloutWave(client, approver, id, 'conclude', { reason: 'Controle verificado' });
      const untouched = await getRolloutWave(client, planner, id);
      const open = await getWaveClosureReadiness(client, planner, id);
      assert.deepEqual(open.blockers, ['SEVERE_ISSUES_OPEN']);
      assert.equal(open.evidence.rehearsal.reviewedBy, approver.id);
      assert.equal(open.evidence.window.reviewedBy, approver.id);
      assert.ok(open.evidence.severeIssues.some(item => item.id === issue.id));
      await assert.rejects(conclude(), { code: 'ROLLOUT_CUTOVER_CLOSE_BLOCKED' });
      assert.deepEqual(await getRolloutWave(client, planner, id), untouched);
      const propose = decision => createRolloutException(client, planner, id, {
        decision, issueId: issue.id, evidenceReference: 'EVIDENCIA-01', reason: 'Acompanhamento da ocorrência grave',
      });
      const confirm = proposal => reviewRolloutException(client, approver, id, proposal.id, {
        decision: 'confirm', reason: 'Revisão independente',
      });
      const interruption = await propose('INTERRUPT');
      await confirm(interruption);
      for (const action of ['start', 'resolve', 'close']) {
        await actOnRolloutSupportIssue(client, action === 'close' ? approver : planner, id, issue.id, {
          action, reason: 'Tratativa da ocorrência grave', ...(action === 'resolve' ? { evidenceReference: 'CORRECAO-01' } : {}),
        });
      }
      await assert.rejects(conclude(), { code: 'ROLLOUT_CUTOVER_CLOSE_BLOCKED' });
      const blocked = await getWaveClosureReadiness(client, planner, id);
      assert.deepEqual(blocked.blockers, ['INTERRUPTION_IN_EFFECT']);
      assert.equal(blocked.evidence.effectiveDecision.id, interruption.id);
      assert.deepEqual(blocked.evidence.severeIssues, []);
      const continuation = await propose('CONTINUE');
      const pendingContinuation = await getWaveClosureReadiness(client, planner, id, { evidenceReview: '1' });
      assert.deepEqual(pendingContinuation.blockers, ['INTERRUPTION_IN_EFFECT']);
      assert.equal(pendingContinuation.evidence.effectiveDecision.id, interruption.id);
      assert.equal(pendingContinuation.evidence.evidenceReview[2].latest.id, continuation.id);
      assert.equal(pendingContinuation.evidence.evidenceReview[2].pending, '1');
      await confirm(continuation);
      const readyToConclude = await getWaveClosureReadiness(client, approver, id, { closureAction: '1' });
      assert.equal(readyToConclude.status, 'READY');
      assert.deepEqual(readyToConclude.closureAction, { allowed: true, blocker: null });
      assert.equal((await conclude()).status, 'CONCLUDED');
      const concluded = await getWaveClosureReadiness(client, approver, id, { closureAction: '1' });
      assert.equal(concluded.status, 'CONCLUDED');
      assert.deepEqual(concluded.blockers, []);
      assert.deepEqual(concluded.closureAction, { allowed: false, blocker: 'ROLLOUT_STATE_CONFLICT' });
      const acceptance = (actor = planner) => readPilotAcceptanceReadiness(client, actor, id);
      const attest = () => createEvidenceAttestation(client, planner, id, { reason: 'Evidências do piloto reunidas' });
      const review = (attestation, decision) => reviewEvidenceAttestation(client, approver, id, attestation.id,
        { decision, reason: 'Parecer independente do dossiê' });
      assert.deepEqual((await acceptance()).blockers, ['CONFIRMED_ATTESTATION_MISSING', 'LATEST_ATTESTATION_RETURNED']);
      await assert.rejects(acceptance(other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      const candidate = await attest();
      assert.deepEqual((await acceptance()).blockers, ['CONFIRMED_ATTESTATION_MISSING', 'ATTESTATION_REVIEW_PENDING']);
      const accept = (actor, attestationId = candidate.id) => recordPilotAcceptance(client, actor, id,
        { attestationId, reason: 'Validação das evidências de implantação' });
      const diagnoseAcceptance = async (actor = planner) => (await readPilotAcceptanceReadiness(client, actor, id,
        { detail: '1', acceptanceDiagnosis: '1' })).acceptanceDiagnosis;
      assert.deepEqual((await diagnoseAcceptance(approver)).registration, { allowed: false, blocker: 'PILOT_ACCEPTANCE_NOT_READY' });
      await assert.rejects(accept(approver), { code: 'PILOT_ACCEPTANCE_NOT_READY' });
      const confirmedCandidate = await review(candidate, 'confirm');
      const ready = await acceptance();
      assert.equal(ready.status, 'READY');
      assert.equal(ready.comparison.status, 'CURRENT');
      assert.equal(ready.latestConfirmedId, candidate.id);
      assert.deepEqual(ready.blockers, []);
      const detailedAcceptance = () => readPilotAcceptanceReadiness(client, planner, id, { detail: '1' });
      assert.deepEqual(await detailedAcceptance(), { ...ready, comparison: {
        ...ready.comparison, sectionChanges: [], summaryChanges: [], milestoneChanges: [],
      } });
      assert.deepEqual(await diagnoseAcceptance(), { status: 'READY_FOR_ACCEPTANCE', latestAcceptance: null,
        latestConfirmedAt: confirmedCandidate.reviewedAt, eligibleForAcceptance: true,
        registration: { allowed: false, blocker: 'EVIDENCE_ATTESTATION_ACCESS_DENIED' }, evidenceComparison: null });
      assert.deepEqual((await diagnoseAcceptance(approver)).registration, { allowed: true, blocker: null });
      await assert.rejects(diagnoseAcceptance(other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(readPilotAcceptanceReadiness(client, planner, id, { acceptanceDiagnosis: '0' }),
        { code: 'INVALID_PILOT_ACCEPTANCE_DIAGNOSIS' });
      const branchOverview = () => listBranchPilotAcceptances(client, planner, { waveId: id, waveStatus: 'CONCLUDED' });
      assert.equal((await branchOverview()).entries[0].status, 'READY_FOR_ACCEPTANCE');
      const pendingBranch = (minimumPendingDays, actor = planner) =>
        listBranchPilotAcceptances(client, actor, { waveId: id, minimumPendingDays });
      const waitingForAcceptance = await pendingBranch('0');
      assert.equal(waitingForAcceptance.filteredCount, '1');
      assert.equal(waitingForAcceptance.entries[0].pendingDays, 0);
      assert.equal(waitingForAcceptance.entries[0].concludedAt instanceof Date, true);
      const conclusionDay = waitingForAcceptance.entries[0].concludedAt.toISOString().slice(0, 10);
      const conclusionWindow = { waveId: id, concludedFrom: conclusionDay, concludedTo: conclusionDay };
      const concludedOnDay = await listBranchPilotAcceptances(client, planner, conclusionWindow);
      assert.deepEqual(concludedOnDay.filters, conclusionWindow);
      assert.equal(concludedOnDay.filteredCount, '1');
      assert.equal(concludedOnDay.entries[0].status, 'READY_FOR_ACCEPTANCE');
      assert.equal(concludedOnDay.entries[0].concludedAt.toISOString().slice(0, 10), conclusionDay);
      assert.equal(concludedOnDay.entries[0].pendingDays, undefined);
      assert.deepEqual(await listBranchPilotAcceptances(client, planner, { ...conclusionWindow, minimumPendingDays: '0' }),
        { ...waitingForAcceptance, filters: { ...conclusionWindow, minimumPendingDays: 0 } });
      assert.equal((await listBranchPilotAcceptances(client, other, conclusionWindow)).filteredCount, '0');
      await assert.rejects(listBranchPilotAcceptances(client, planner, { concludedFrom: conclusionDay, concludedTo: '2000-01-01' }),
        { code: 'INVALID_PILOT_ACCEPTANCE_CONCLUSION_WINDOW' });
      assert.deepEqual((await pendingBranch('1')).entries, []);
      assert.deepEqual((await pendingBranch('0', other)).entries, []);
      await assert.rejects(pendingBranch('3651'), { code: 'INVALID_PILOT_ACCEPTANCE_PENDING_AGE' });
      assert.deepEqual((await listBranchPilotAcceptances(client, other, { waveId: id })).entries, []);
      await assert.rejects(listBranchPilotAcceptances(client, other, { cursor: id }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(accept(planner), { code: 'EVIDENCE_ATTESTATION_ACCESS_DENIED' });
      await assert.rejects(accept(approver, randomUUID()), { code: 'PILOT_ACCEPTANCE_NOT_READY' });
      const accepted = await accept(approver);
      assert.equal((await pendingBranch('0')).filteredCount, '0');
      assert.equal(accepted.attestationId, candidate.id);
      assert.equal(accepted.acceptedBy, approver.id);
      assert.deepEqual(accepted.readiness, JSON.parse(JSON.stringify(ready)));
      assert.deepEqual(await diagnoseAcceptance(), { status: 'CURRENT', latestAcceptance: {
        id: accepted.id, attestationId: candidate.id, acceptedAt: accepted.acceptedAt,
      }, latestConfirmedAt: confirmedCandidate.reviewedAt, eligibleForAcceptance: false,
      registration: { allowed: false, blocker: 'EVIDENCE_ATTESTATION_ACCESS_DENIED' }, evidenceComparison: null });
      assert.deepEqual((await diagnoseAcceptance(approver)).registration,
        { allowed: false, blocker: 'PILOT_ACCEPTANCE_ALREADY_RECORDED' });
      await assert.rejects(accept(approver), { code: 'PILOT_ACCEPTANCE_ALREADY_RECORDED' });
      await assert.rejects(listPilotAcceptances(client, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      const historyWithValidity = () => listPilotAcceptances(client, planner, id, { validity: '1' });
      assert.deepEqual((await historyWithValidity()).acceptances[0].validity, {
        status: 'CURRENT', latestConfirmedId: candidate.id, blockers: [],
      });
      const consolidated = await branchOverview();
      assert.equal((await listBranchPilotAcceptances(client, planner, conclusionWindow)).entries[0].status, 'CURRENT');
      assert.equal(consolidated.filteredCount, '1');
      assert.equal(consolidated.pageSummary.CURRENT, 1);
      assert.deepEqual(consolidated.entries.map(row => [row.waveId, row.acceptanceId, row.status]), [[id, accepted.id, 'CURRENT']]);
      const reacceptanceBranch = (minimumReacceptanceDays, actor = planner) =>
        listBranchPilotAcceptances(client, actor, { waveId: id, minimumReacceptanceDays });
      assert.deepEqual((await reacceptanceBranch('0')).entries, []);
      await assert.rejects(listPilotAcceptances(client, other, id, { validity: '1' }), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      const returned = await attest();
      await review(returned, 'return');
      const afterReturn = await acceptance();
      assert.deepEqual(afterReturn.blockers, ['LATEST_ATTESTATION_RETURNED']);
      assert.equal(afterReturn.latestAttestation.id, returned.id);
      assert.deepEqual((await historyWithValidity()).acceptances[0].validity, {
        status: 'BLOCKED', latestConfirmedId: candidate.id, blockers: ['LATEST_ATTESTATION_RETURNED'],
      });
      const afterAcceptance = await createRolloutSupportIssue(client, planner, id, {
        category: 'DOCUMENT_REJECTION', severity: 'HIGH', reference: 'ACEITE-01', summary: 'Ocorrência após a conferência',
      });
      const outdated = await acceptance();
      assert.equal(outdated.comparison.status, 'OUTDATED');
      assert.deepEqual(outdated.blockers, ['SEVERE_ISSUES_OPEN', 'CONFIRMED_ATTESTATION_OUTDATED', 'LATEST_ATTESTATION_RETURNED']);
      const { comparison: detailedComparison, ...detailedReadiness } = await detailedAcceptance();
      const { sectionChanges, summaryChanges, milestoneChanges, ...comparison } = detailedComparison;
      assert.deepEqual({ ...detailedReadiness, comparison }, outdated);
      assert.equal(sectionChanges.find(section => section.section === 'SUPPORT').changes[0].id, afterAcceptance.id);
      assert.deepEqual(summaryChanges.map(change => change.field), ['openIssues', 'openSevereIssues']);
      assert.deepEqual(milestoneChanges, []);
      assert.deepEqual((await historyWithValidity()).acceptances[0].validity, {
        status: 'OUTDATED', latestConfirmedId: candidate.id, blockers: outdated.blockers,
      });
      assert.deepEqual((await branchOverview()).entries.map(row => [row.status, row.blockers]), [['OUTDATED', outdated.blockers]]);
      const outdatedSelection = { waveId: id, acceptanceStatus: 'OUTDATED', blocker: 'SEVERE_ISSUES_OPEN' };
      const outdatedQueue = await listBranchPilotAcceptances(client, planner, outdatedSelection);
      assert.deepEqual(outdatedQueue.filters, outdatedSelection);
      assert.deepEqual(outdatedQueue.entries.map(row => row.waveId), [id]);
      assert.equal(outdatedQueue.scannedCount, 1);
      const wrongStatus = await listBranchPilotAcceptances(client, planner, { ...outdatedSelection, acceptanceStatus: 'BLOCKED' });
      assert.deepEqual(wrongStatus.entries, []);
      assert.equal(wrongStatus.filteredCount, '1');
      assert.deepEqual(wrongStatus.pageBlockers, {});
      assert.deepEqual(await listPilotAcceptances(client, planner, id), { schemaVersion: 1, acceptances: [accepted], truncated: false });
      for (const action of ['start', 'resolve', 'close']) {
        await actOnRolloutSupportIssue(client, action === 'close' ? approver : planner, id, afterAcceptance.id, {
          action, reason: 'Tratativa da ocorrência após o aceite', ...(action === 'resolve' ? { evidenceReference: 'ACEITE-CORRECAO' } : {}),
        });
      }
      const replacement = await attest();
      const confirmedReplacement = await review(replacement, 'confirm');
      const newDiagnosis = await diagnoseAcceptance();
      assert.equal(newDiagnosis.status, 'REACCEPTANCE_REQUIRED');
      assert.equal(newDiagnosis.eligibleForAcceptance, true);
      assert.deepEqual((await diagnoseAcceptance(approver)).registration, { allowed: true, blocker: null });
      assert.equal(newDiagnosis.latestAcceptance.id, accepted.id);
      assert.equal(newDiagnosis.latestConfirmedAt.valueOf(), confirmedReplacement.reviewedAt.valueOf());
      assert.equal(newDiagnosis.evidenceComparison.attestationId, candidate.id);
      assert.equal(newDiagnosis.evidenceComparison.status, 'OUTDATED');
      assert.ok(newDiagnosis.evidenceComparison.sectionChanges.find(section => section.section === 'SUPPORT')
        .changes.some(change => change.id === afterAcceptance.id));
      assert.equal((await detailedAcceptance()).comparison.status, 'CURRENT');
      assert.deepEqual((await historyWithValidity()).acceptances[0].validity, {
        status: 'REACCEPTANCE_REQUIRED', latestConfirmedId: replacement.id, blockers: [],
      });
      const reacceptanceQueue = await reacceptanceBranch('0');
      assert.deepEqual(reacceptanceQueue.filters, { waveId: id, minimumReacceptanceDays: 0 });
      assert.equal(reacceptanceQueue.filteredCount, '1');
      assert.equal(reacceptanceQueue.pageSummary.REACCEPTANCE_REQUIRED, 1);
      assert.deepEqual(reacceptanceQueue.entries.map(row => [row.waveId, row.acceptanceId, row.latestConfirmedId, row.reacceptanceDays]),
        [[id, accepted.id, replacement.id, 0]]);
      assert.ok(reacceptanceQueue.entries[0].confirmedAt instanceof Date);
      const datedReacceptance = await listBranchPilotAcceptances(client, planner,
        { ...conclusionWindow, minimumReacceptanceDays: '0' });
      assert.deepEqual(datedReacceptance, { ...reacceptanceQueue,
        filters: { ...conclusionWindow, minimumReacceptanceDays: 0 },
        entries: reacceptanceQueue.entries.map(row => ({ ...row, concludedAt: concludedOnDay.entries[0].concludedAt })),
      });
      const reacceptanceDate = accepted.acceptedAt.toISOString().slice(0, 10);
      const byLastAcceptance = { acceptedFrom: reacceptanceDate, acceptedTo: reacceptanceDate };
      const datedByAcceptance = await listBranchPilotAcceptances(client, planner,
        { ...conclusionWindow, minimumReacceptanceDays: '0', ...byLastAcceptance });
      assert.deepEqual(datedByAcceptance, { ...datedReacceptance, filters: { ...datedReacceptance.filters, ...byLastAcceptance } });
      const confirmedAt = reacceptanceQueue.entries[0].confirmedAt;
      const confirmedDay = confirmedAt.toISOString().slice(0, 10);
      const confirmationWindow = { confirmedFrom: confirmedDay, confirmedTo: confirmedDay };
      const confirmedQueue = await listBranchPilotAcceptances(client, planner, { waveId: id, ...confirmationWindow });
      assert.equal(confirmedQueue.filteredCount, '1');
      assert.deepEqual(confirmedQueue.filters, { waveId: id, ...confirmationWindow });
      assert.deepEqual(confirmedQueue.entries.map(row => [row.waveId, row.confirmedAt]), [[id, confirmedAt]]);
      const allDates = { ...datedByAcceptance.filters, ...confirmationWindow };
      assert.deepEqual(await listBranchPilotAcceptances(client, planner, allDates), { ...datedByAcceptance, filters: allDates });
      const previousDay = new Date(confirmedAt.getTime() - 86_400_000).toISOString().slice(0, 10);
      const missedConfirmation = await listBranchPilotAcceptances(client, planner, { waveId: id, confirmedTo: previousDay });
      assert.equal(missedConfirmation.filteredCount, '0');
      assert.deepEqual(missedConfirmation.entries, []);
      assert.deepEqual((await listBranchPilotAcceptances(client, other, { waveId: id, ...confirmationWindow })).entries, []);
      await assert.rejects(listBranchPilotAcceptances(client, planner, { confirmedFrom: confirmedDay, confirmedTo: previousDay }),
        { code: 'INVALID_PILOT_ACCEPTANCE_BRANCH_CONFIRMED_WINDOW' });
      assert.deepEqual((await reacceptanceBranch('1')).entries, []);
      assert.deepEqual((await reacceptanceBranch('0', other)).entries, []);
      await assert.rejects(listBranchPilotAcceptances(client, planner, { minimumReacceptanceDays: '0', minimumPendingDays: '0' }),
        { code: 'INVALID_PILOT_ACCEPTANCE_REACCEPTANCE_AGE' });
      const renewed = await accept(approver, replacement.id);
      assert.equal((await diagnoseAcceptance()).eligibleForAcceptance, false);
      assert.equal((await diagnoseAcceptance()).latestAcceptance.id, renewed.id);
      assert.deepEqual((await historyWithValidity()).acceptances, [
        { ...renewed, validity: { status: 'CURRENT', latestConfirmedId: replacement.id, blockers: [] } },
        { ...accepted, validity: { status: 'SUPERSEDED', supersededById: renewed.id } },
      ]);
      const acceptedFrom = accepted.acceptedAt.toISOString().slice(0, 10);
      const acceptedTo = renewed.acceptedAt.toISOString().slice(0, 10);
      const historySelection = { validity: '1', acceptedFrom, acceptedTo, limit: '1' };
      const firstAcceptancePage = await listPilotAcceptances(client, planner, id, historySelection);
      assert.deepEqual(firstAcceptancePage.filters, { acceptedFrom, acceptedTo, limit: 1, cursor: null });
      assert.equal(firstAcceptancePage.filteredCount, '2');
      assert.equal(firstAcceptancePage.truncated, true);
      assert.equal(firstAcceptancePage.nextCursor, renewed.id);
      assert.equal(firstAcceptancePage.acceptances[0].validity.status, 'CURRENT');
      const secondAcceptancePage = await listPilotAcceptances(client, planner, id,
        { ...historySelection, cursor: firstAcceptancePage.nextCursor });
      assert.equal(secondAcceptancePage.filteredCount, '2');
      assert.equal(secondAcceptancePage.nextCursor, null);
      assert.deepEqual(secondAcceptancePage.acceptances,
        [{ ...accepted, validity: { status: 'SUPERSEDED', supersededById: renewed.id } }]);
      const dayBefore = new Date(Date.parse(acceptedFrom) - 86_400_000).toISOString().slice(0, 10);
      const olderAcceptances = await listPilotAcceptances(client, planner, id, { acceptedTo: dayBefore });
      assert.equal(olderAcceptances.filteredCount, '0');
      assert.deepEqual(olderAcceptances.acceptances, []);
      await assert.rejects(listPilotAcceptances(client, planner, id, { acceptedTo: dayBefore, cursor: firstAcceptancePage.nextCursor }),
        { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_CURSOR' });
      await assert.rejects(listPilotAcceptances(client, planner, id, { acceptedFrom, acceptedTo: dayBefore }),
        { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_DATES' });
      assert.deepEqual((await branchOverview()).entries.map(row => [row.status, row.acceptanceId]), [['CURRENT', renewed.id]]);
      assert.deepEqual((await reacceptanceBranch('0')).entries, []);
      for (let index = 0; index < 11; index++) {
        await createRolloutWave(client, planner, { name: `Aceite consolidado ${index}` });
      }
      const branchFirstPage = await listBranchPilotAcceptances(client, planner, { waveStatus: 'DRAFT' });
      const latestAcceptanceDate = { acceptedFrom: acceptedTo, acceptedTo };
      const branchByAcceptance = await listBranchPilotAcceptances(client, planner, latestAcceptanceDate);
      assert.deepEqual(branchByAcceptance.filters, latestAcceptanceDate);
      assert.equal(branchByAcceptance.filteredCount, '1');
      assert.equal(branchByAcceptance.nextCursor, null);
      assert.deepEqual(branchByAcceptance.entries.map(row => [row.status, row.acceptanceId]), [['CURRENT', renewed.id]]);
      const beforeAcceptance = await listBranchPilotAcceptances(client, planner, { acceptedTo: dayBefore });
      assert.equal(beforeAcceptance.filteredCount, '0');
      assert.deepEqual(beforeAcceptance.entries, []);
      await assert.rejects(listBranchPilotAcceptances(client, planner, { acceptedFrom, acceptedTo: dayBefore }),
        { code: 'INVALID_PILOT_ACCEPTANCE_BRANCH_ACCEPTED_WINDOW' });
      const branchNextPage = await listBranchPilotAcceptances(client, planner, { waveStatus: 'DRAFT', cursor: branchFirstPage.nextCursor });
      assert.equal(branchFirstPage.entries.length, 10);
      assert.ok(branchNextPage.entries.length > 0);
      assert.equal(branchFirstPage.pageSummary.BLOCKED, 10);
      assert.equal(branchFirstPage.pageBlockers.WAVE_NOT_CONCLUDED, 10);
      assert.equal(branchNextPage.pageBlockers.WAVE_NOT_CONCLUDED, branchNextPage.entries.length);
      assert.deepEqual((await branchOverview()).pageBlockers, {});
      assert.equal(branchFirstPage.filteredCount, branchNextPage.filteredCount);
      assert.ok(branchNextPage.entries.every(row => !branchFirstPage.entries.some(first => first.waveId === row.waveId)));
      const noMatchingBlocker = { waveStatus: 'DRAFT', blocker: 'LATEST_ATTESTATION_RETURNED' };
      const scannedFirstPage = await listBranchPilotAcceptances(client, planner, noMatchingBlocker);
      assert.deepEqual(scannedFirstPage.entries, []);
      assert.equal(scannedFirstPage.scannedCount, 10);
      assert.equal(scannedFirstPage.nextCursor, branchFirstPage.nextCursor);
      assert.equal(scannedFirstPage.filteredCount, branchFirstPage.filteredCount);
      const scannedNextPage = await listBranchPilotAcceptances(client, planner, {
        ...noMatchingBlocker, cursor: scannedFirstPage.nextCursor,
      });
      assert.deepEqual(scannedNextPage.entries, []);
      assert.equal(scannedNextPage.scannedCount, branchNextPage.entries.length);
      const currentOnly = { waveStatus: 'DRAFT', acceptanceStatus: 'CURRENT' };
      const emptyCurrentPage = await listBranchPilotAcceptances(client, planner, currentOnly);
      assert.deepEqual(emptyCurrentPage.entries, []);
      assert.equal(emptyCurrentPage.scannedCount, 10);
      assert.equal(emptyCurrentPage.nextCursor, branchFirstPage.nextCursor);
      const emptyCurrentTail = await listBranchPilotAcceptances(client, planner, { ...currentOnly, cursor: emptyCurrentPage.nextCursor });
      assert.deepEqual(emptyCurrentTail.entries, []);
      assert.equal(emptyCurrentTail.scannedCount, branchNextPage.entries.length);
      assert.equal(emptyCurrentTail.nextCursor, branchNextPage.nextCursor);
      const blockedPage = await listBranchPilotAcceptances(client, planner, { waveStatus: 'DRAFT', blocker: 'WAVE_NOT_CONCLUDED' });
      assert.deepEqual(blockedPage.entries, branchFirstPage.entries);
      assert.deepEqual(blockedPage.pageBlockers, branchFirstPage.pageBlockers);
      await assert.rejects(listBranchPilotAcceptances(client, planner, { blocker: 'UNKNOWN' }),
        { code: 'INVALID_PILOT_ACCEPTANCE_BLOCKER' });
      const firstTimed = await listPilotAcceptances(client, planner, id, { ...historySelection, timing: '1' });
      assert.equal(firstTimed.acceptances[0].timing.targetStatus, null);
      assert.equal(Date.parse(firstTimed.acceptances[0].timing.concludedAt), waitingForAcceptance.entries[0].concludedAt.valueOf());
      assert.equal(Date.parse(firstTimed.acceptances[0].timing.confirmedAt), reacceptanceQueue.entries[0].confirmedAt.valueOf());
      const timedTail = await listPilotAcceptances(client, planner, id, { ...historySelection, timing: '1', cursor: firstTimed.nextCursor });
      assert.equal(timedTail.acceptances[0].id, accepted.id);
      assert.equal(Date.parse(timedTail.acceptances[0].timing.confirmedAt), confirmedCandidate.reviewedAt.valueOf());
      const timedIds = [randomUUID(), randomUUID()];
      for (const [index, attestationId] of timedIds.entries()) {
        await client.query(`INSERT INTO erp_rollout_evidence_attestation
          (id, company_id, branch_id, wave_id, bundle, reason, created_by, created_at)
          SELECT $1, company_id, branch_id, wave_id, bundle, reason, created_by, '2099-01-01T10:00:00Z'
          FROM erp_rollout_evidence_attestation WHERE id = $2`, [attestationId, candidate.id]);
        await client.query(`UPDATE erp_rollout_evidence_attestation SET status = 'CONFIRMED', reviewed_by = $2,
          reviewed_at = '2099-01-01T11:00:00Z', review_reason = 'Meta de aceite' WHERE id = $1`, [attestationId, approver.id]);
        await client.query(`INSERT INTO erp_rollout_pilot_acceptance
          (id, company_id, branch_id, wave_id, attestation_id, readiness, reason, accepted_by, accepted_at)
          SELECT $1, company_id, branch_id, wave_id, $2, jsonb_build_object('status', 'READY', 'latestConfirmedId', $2::uuid),
            'Meta de aceite', accepted_by, $3::timestamptz FROM erp_rollout_pilot_acceptance WHERE id = $4`,
        [randomUUID(), attestationId, index === 0 ? '2099-01-01T12:00:00Z' : '2099-01-01T12:00:00.000001Z', accepted.id]);
      }
      const targetReport = await listPilotAcceptances(client, planner, id, { acceptedFrom: '2099-01-01', targetHours: '1' });
      assert.equal(targetReport.filteredCount, '2');
      assert.deepEqual(targetReport.targetSummary, { withinTarget: '1', overdue: '1', unclassified: '0' });
      assert.deepEqual(targetReport.acceptances.map(row => [row.attestationId, row.timing.minutesSincePrerequisites, row.timing.targetStatus]),
        [[timedIds[1], 60, 'OVERDUE'], [timedIds[0], 60, 'WITHIN_TARGET']]);
      const targetFilter = { acceptedFrom: '2099-01-01', targetHours: '1', targetStatus: 'WITHIN_TARGET', limit: '1' };
      const timely = await listPilotAcceptances(client, planner, id, targetFilter);
      assert.equal(timely.filteredCount, '1');
      assert.equal(timely.acceptances[0].attestationId, timedIds[0]);
      assert.deepEqual(timely.targetSummary, targetReport.targetSummary);
      assert.equal(timely.nextCursor, null);
      const emptyTarget = await listPilotAcceptances(client, planner, id, { ...targetFilter, targetStatus: 'UNCLASSIFIED' });
      assert.deepEqual(emptyTarget.acceptances, []);
      assert.deepEqual(emptyTarget.targetSummary, targetReport.targetSummary);
      await assert.rejects(listPilotAcceptances(client, planner, id, { ...targetFilter, cursor: targetReport.acceptances[0].id }),
        { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_CURSOR' });
      await assert.rejects(listPilotAcceptances(client, planner, id, { targetStatus: 'OVERDUE' }),
        { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_TARGET_STATUS' });
      await assert.rejects(listPilotAcceptances(client, planner, id, { timing: '0' }), { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_TIMING' });
      await assert.rejects(listPilotAcceptances(client, planner, id, { targetHours: '87601' }), { code: 'INVALID_PILOT_ACCEPTANCE_HISTORY_TARGET' });
      throw revertClosureTest;
    }), { message: revertClosureTest.message });
    await waveAction(approver, 'conclude');
    await assert.rejects(recordRehearsal({ reference: 'ENSAIO-5' }), { code: 'ROLLOUT_REHEARSAL_WAVE_STATE' });
    await assert.rejects(recordWindow(), { code: 'CUTOVER_WINDOW_WAVE_STATE' });
    assert.equal((await listCutoverRehearsals(db, planner, id)).rehearsals.length, 3);
    await parallelTest.test('suporte pós-corte registra tratativas imutáveis e requer validação independente', async () => {
      await assert.rejects(listRolloutSupport(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(recordIssue({}, other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(recordIssue({}, approver), { code: 'ROLLOUT_SUPPORT_ACCESS_DENIED' });
      await assert.rejects(recordIssue({ category: 'UNSUPPORTED' }), { code: 'INVALID_ROLLOUT_SUPPORT_CLASSIFICATION' });
      const registrations = await Promise.allSettled([recordIssue(), recordIssue({ reference: 'sup-1' })]);
      const issue = registrations.find(result => result.status === 'fulfilled').value;
      assert.equal(registrations.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_SUPPORT_DUPLICATE_REFERENCE');
      assert.deepEqual([issue.cutoverId, issue.status, issue.history], [cutover.id, 'OPEN', []]);
      const registrationDay = new Date(issue.createdAt).toISOString().slice(0, 10);
      const openActivity = await listRolloutSupport(db, planner, id, { activityFrom: registrationDay, activityTo: registrationDay });
      assert.deepEqual(openActivity.issues.map(row => [row.id, row.lastActivityAt]), [[issue.id, issue.createdAt]]);
      await assert.rejects(issueAction(issue.id, 'close', {}, approver), { code: 'ROLLOUT_SUPPORT_STATE_CONFLICT' });
      await assert.rejects(issueAction(issue.id, 'start', {}, other), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      assert.equal((await issueAction(issue.id, 'start')).status, 'IN_PROGRESS');
      await assert.rejects(issueAction(issue.id, 'resolve'), { code: 'INVALID_ROLLOUT_SUPPORT_INPUT' });
      assert.equal((await issueAction(issue.id, 'resolve', { evidenceReference: 'REL-1' }, assistant)).status, 'RESOLVED');
      for (const id of [planner.id, assistant.id]) {
        await assert.rejects(issueAction(issue.id, 'close', {}, { ...approver, id }), { code: 'ROLLOUT_SUPPORT_SEGREGATION_REQUIRED' });
      }
      assert.equal((await issueAction(issue.id, 'reopen', {}, approver)).status, 'IN_PROGRESS');
      await issueAction(issue.id, 'resolve', { evidenceReference: 'REL-2' });
      const decisions = await Promise.allSettled([issueAction(issue.id, 'close', {}, approver), issueAction(issue.id, 'close', {}, approver)]);
      assert.equal(decisions.find(result => result.status === 'fulfilled').value.status, 'CLOSED');
      assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_SUPPORT_STATE_CONFLICT');
      const { issues: [listed] } = await listRolloutSupport(db, approver, id);
      assert.deepEqual(listed.history.map(event => [event.action, event.evidenceReference]), [
        ['start', null], ['resolve', 'REL-1'], ['reopen', null], ['resolve', 'REL-2'], ['close', null],
      ]);
      const closedSupport = { issues: [listed], truncated: false, counts: { total: '1', open: '0', inProgress: '0', resolved: '0', closed: '1' } };
      const emptySupport = { issues: [], truncated: false, counts: { ...closedSupport.counts, total: '0', closed: '0' } };
      assert.deepEqual(await exportRolloutSupport(db, planner, id.toUpperCase()), { schemaVersion: 1, waveId: id, ...closedSupport });
      const selection = { status: 'CLOSED', category: listed.category, severity: listed.severity, reference: listed.reference.toLowerCase() };
      assert.deepEqual(await listRolloutSupport(db, approver, id, selection), closedSupport);
      assert.deepEqual(await exportRolloutSupport(db, planner, id, selection), {
        schemaVersion: 1, waveId: id, filters: selection, ...closedSupport,
      });
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...selection, status: 'RESOLVED' }), emptySupport);
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...selection, reference: '%' }), emptySupport);
      const reopenedFilters = { ...selection, minimumReopens: '1', limit: '1' };
      const reopenedSupport = await listRolloutSupport(db, planner, id, reopenedFilters);
      assert.deepEqual(reopenedSupport, { ...closedSupport, issues: [{ ...listed, reopenCount: '1' }],
        counts: { ...closedSupport.counts, reopenedIssues: '1' } });
      assert.deepEqual(await exportRolloutSupport(db, approver, id, reopenedFilters), {
        schemaVersion: 1, waveId: id, filters: { ...reopenedFilters, minimumReopens: 1, limit: 1 }, ...reopenedSupport,
      });
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...reopenedFilters, cursor: issue.id }), {
        ...reopenedSupport, issues: [],
      });
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...selection, minimumReopens: '2' }), {
        ...emptySupport, counts: { ...emptySupport.counts, reopenedIssues: '0' },
      });
      const openedDay = new Date(listed.createdAt).toISOString().slice(0, 10);
      const openedWindow = { openedFrom: openedDay, openedTo: openedDay };
      const datedSelection = { ...reopenedFilters, ...openedWindow };
      assert.deepEqual(await listRolloutSupport(db, planner, id, datedSelection), reopenedSupport);
      assert.deepEqual(await exportRolloutSupport(db, approver, id, datedSelection), {
        schemaVersion: 1, waveId: id, filters: { ...datedSelection, minimumReopens: 1, limit: 1 }, ...reopenedSupport,
      });
      const nextDay = new Date(Date.parse(openedDay) + 86_400_000).toISOString().slice(0, 10);
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...selection, openedFrom: nextDay }), emptySupport);
      const lastActivityAt = new Date(listed.history.at(-1).occurredAt);
      const activityDay = lastActivityAt.toISOString().slice(0, 10);
      const activitySelection = { ...selection, activityFrom: activityDay, activityTo: activityDay };
      const activeSupport = { ...closedSupport, issues: [{ ...listed, lastActivityAt }] };
      assert.deepEqual(await listRolloutSupport(db, planner, id, activitySelection), activeSupport);
      assert.deepEqual(await exportRolloutSupport(db, approver, id, activitySelection), {
        schemaVersion: 1, waveId: id, filters: activitySelection, ...activeSupport,
      });
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...activitySelection, cursor: issue.id }), {
        ...activeSupport, issues: [],
      });
      const afterActivity = new Date(Date.parse(activityDay) + 86_400_000).toISOString().slice(0, 10);
      assert.deepEqual(await listRolloutSupport(db, planner, id, { ...selection, activityFrom: afterActivity }), emptySupport);
      await assert.rejects(listRolloutSupport(null, planner, id, { activityFrom: afterActivity, activityTo: activityDay }),
        { code: 'INVALID_ROLLOUT_SUPPORT_ACTIVITY_WINDOW' });
      await assert.rejects(listRolloutSupport(null, planner, id, { openedFrom: nextDay, openedTo: openedDay }),
        { code: 'INVALID_ROLLOUT_SUPPORT_OPENED_WINDOW' });
      await assert.rejects(listRolloutSupport(null, planner, id, { minimumReopens: '-1' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_MINIMUM_REOPENS' });
      await assert.rejects(listRolloutSupport(null, planner, id, { minimumIdleHours: '87601' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_IDLE_HOURS' });
      await assert.rejects(listRolloutSupport(null, planner, id, { targetStatus: 'OVERDUE' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TARGET' });
      await assert.rejects(listRolloutSupport(null, planner, id, { targetHours: '0' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TARGET' });
      await assert.rejects(listRolloutSupport(null, planner, id, { idleHours: '0' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_IDLE_HOURS' });
      const undoIdleFixture = new Error('Reverter ocorrências de inatividade');
      await assert.rejects(transaction(db, async client => {
        const { rows: [older, started] } = await client.query(`
          INSERT INTO erp_rollout_support_issue
            (id, cutover_id, category, severity, reference, summary, created_by, created_at)
          VALUES
            (gen_random_uuid(), $1, 'OPERATIONAL', 'HIGH', 'ATRASADA', 'Ocorrência sem atendimento', $2,
              statement_timestamp() - interval '25 hours 30 minutes'),
            (gen_random_uuid(), $1, 'OPERATIONAL', 'HIGH', 'RECENTE', 'Ocorrência em atendimento', $2,
              statement_timestamp() - interval '28 hours')
          RETURNING id, created_at`, [cutover.id, planner.id]);
        const { rows: [transition] } = await client.query(`
          INSERT INTO erp_rollout_support_issue_event
            (issue_id, sequence, action, status, reason, actor_id, occurred_at)
          VALUES ($1, 1, 'start', 'IN_PROGRESS', 'Triagem concluída', $2, statement_timestamp() - interval '23 hours 30 minutes')
          RETURNING occurred_at`, [started.id, planner.id]);
        const allAges = await listRolloutSupport(client, planner, id, { idleHours: '1' });
        const ages = new Map(allAges.issues.map(item => [item.id, [item.idleHours, item.lastActivityAt]]));
        assert.deepEqual(ages.get(older.id), ['25', older.created_at]);
        assert.deepEqual(ages.get(started.id), ['23', transition.occurred_at]);
        assert.deepEqual(ages.get(issue.id), [null, lastActivityAt]);
        const idleSelection = { minimumIdleHours: '24', limit: '1' };
        const idlePage = await listRolloutSupport(client, planner, id, idleSelection);
        assert.deepEqual(idlePage.issues.map(item => item.id), [older.id]);
        assert.equal(idlePage.counts.total, '1');
        assert.deepEqual(await exportRolloutSupport(client, planner, id, idleSelection),
          { schemaVersion: 1, waveId: id, filters: { minimumIdleHours: 24, limit: 1 }, ...idlePage });
        assert.deepEqual(await listRolloutSupport(client, planner, id, { ...idleSelection, cursor: older.id }),
          { ...idlePage, issues: [] });
        const boundedIdle = { ...idleSelection, maximumIdleHours: '25' };
        assert.deepEqual(await exportRolloutSupport(client, planner, id, boundedIdle),
          { schemaVersion: 1, waveId: id, filters: { minimumIdleHours: 24, maximumIdleHours: 25, limit: 1 }, ...idlePage });
        const maximumOnly = await listRolloutSupport(client, planner, id, { maximumIdleHours: '23' });
        assert.deepEqual(maximumOnly.issues.map(item => [item.id, item.idleHours]), [[started.id, '23']]);
        assert.equal(maximumOnly.counts.total, '1');
        assert.deepEqual((await listRolloutSupport(client, planner, id, { ...boundedIdle, maximumIdleHours: '24' })).issues, []);
        for (const bound of ['23', '87601', '24\n']) {
          await assert.rejects(listRolloutSupport(null, planner, id, { ...boundedIdle, maximumIdleHours: bound }),
            { code: 'INVALID_ROLLOUT_SUPPORT_IDLE_HOURS' });
        }
        const targetSelection = { targetHours: '27', category: 'OPERATIONAL', limit: '1' };
        const overdue = await listRolloutSupport(client, planner, id, { ...targetSelection, targetStatus: 'OVERDUE' });
        assert.deepEqual(overdue.targetSummary, { overdue: '1', withinTarget: '1' });
        assert.deepEqual(overdue.issues.map(row => [row.id, row.targetStatus]), [[started.id, 'OVERDUE']]);
        assert.equal(overdue.issues[0].targetDueAt.toISOString(), new Date(started.created_at.getTime() + 27 * 3600000).toISOString());
        const within = await listRolloutSupport(client, planner, id, { ...targetSelection, targetStatus: 'WITHIN_TARGET' });
        assert.deepEqual(within.issues.map(row => row.id), [older.id]);
        assert.deepEqual(within.targetSummary, overdue.targetSummary);
        const breakdownSelection = { ...targetSelection, targetBreakdown: '1', targetStatus: 'WITHIN_TARGET' };
        const breakdown = await listRolloutSupport(client, planner, id, breakdownSelection);
        assert.deepEqual(breakdown.targetBreakdown.map(group => ({
          ...group, oldestOverdue: group.oldestOverdue && {
            ...group.oldestOverdue, dueAt: new Date(group.oldestOverdue.dueAt).toISOString(),
          },
        })), [
          { severity: 'HIGH', status: 'OPEN', pendingRole: 'rollout_planner', overdue: '0', withinTarget: '1', oldestOverdue: null },
          { severity: 'HIGH', status: 'IN_PROGRESS', pendingRole: 'rollout_planner', overdue: '1', withinTarget: '0',
            oldestOverdue: { issueId: started.id, reference: 'RECENTE', dueAt: overdue.issues[0].targetDueAt.toISOString() } },
        ]);
        assert.deepEqual(await exportRolloutSupport(client, planner, id, breakdownSelection), {
          schemaVersion: 1, waveId: id, filters: { targetHours: 27, targetStatus: 'WITHIN_TARGET', category: 'OPERATIONAL',
            limit: 1, targetBreakdown: '1' }, ...breakdown,
        });
        assert.deepEqual(await exportRolloutSupport(client, planner, id, { ...targetSelection, targetStatus: 'OVERDUE' }), {
          schemaVersion: 1, waveId: id, filters: { targetHours: 27, targetStatus: 'OVERDUE', category: 'OPERATIONAL', limit: 1 }, ...overdue,
        });
        const targetPage = await listRolloutSupport(client, planner, id, targetSelection);
        assert.equal(targetPage.truncated, true);
        assert.deepEqual((await listRolloutSupport(client, planner, id, { ...targetSelection, cursor: targetPage.nextCursor }))
          .targetSummary, targetPage.targetSummary);
        await client.query(`
          INSERT INTO erp_rollout_support_issue_event
            (issue_id, sequence, action, status, reason, evidence_reference, actor_id, occurred_at)
          VALUES
            ($1, 2, 'resolve', 'RESOLVED', 'Primeira solução', 'EVID-1', $2, $4::timestamptz + interval '60 minutes 40 seconds'),
            ($1, 3, 'reopen', 'IN_PROGRESS', 'Reavaliar solução', null, $3, $4::timestamptz + interval '90 minutes 40 seconds'),
            ($1, 4, 'resolve', 'RESOLVED', 'Segunda solução', 'EVID-2', $2, $4::timestamptz + interval '120 minutes 20 seconds')`,
        [started.id, planner.id, approver.id, transition.occurred_at]);
        const timingSelection = { stageTiming: '1', pendingRole: 'rollout_approver', limit: '1' };
        const awaitingValidation = await listRolloutSupport(client, approver, id, timingSelection);
        assert.equal(awaitingValidation.counts.total, '1');
        const [stage] = awaitingValidation.issues;
        assert.equal(stage.id, started.id);
        assert.equal(stage.pendingRole, 'rollout_approver');
        assert.equal(stage.stageMinutes.open, '270');
        assert.equal(stage.stageMinutes.inProgress, '90');
        assert.deepEqual(await exportRolloutSupport(client, approver, id, timingSelection),
          { schemaVersion: 1, waveId: id, filters: { stageTiming: '1', pendingRole: 'rollout_approver', limit: 1 }, ...awaitingValidation });
        const planning = await listRolloutSupport(client, planner, id, { stageTiming: '1', pendingRole: 'rollout_planner' });
        assert.deepEqual(planning.issues.map(item => [item.id, item.pendingRole]), [[older.id, 'rollout_planner']]);
        await client.query(`
          INSERT INTO erp_rollout_support_issue_event
            (issue_id, sequence, action, status, reason, actor_id, occurred_at)
          VALUES ($1, 5, 'close', 'CLOSED', 'Validação concluída', $2, $3::timestamptz + interval '130 minutes 20 seconds')`,
        [started.id, approver.id, transition.occurred_at]);
        const closedStage = await listRolloutSupport(client, approver, id, { stageTiming: '1', reference: 'RECENTE' });
        assert.deepEqual(closedStage.issues[0].stageMinutes, { open: '270', inProgress: '90', resolved: '40' });
        assert.equal(closedStage.issues[0].pendingRole, null);
        const { rows: [critical, newest] } = await client.query(`
          INSERT INTO erp_rollout_support_issue
            (id, cutover_id, category, severity, reference, summary, created_by, created_at)
          VALUES
            (gen_random_uuid(), $1, 'OPERATIONAL', 'CRITICAL', 'CRITICA', 'Aguardando atendimento', $2,
              statement_timestamp() - interval '24 hours 30 minutes'),
            (gen_random_uuid(), $1, 'OPERATIONAL', 'HIGH', 'NOVA', 'Aguardando atendimento', $2,
              statement_timestamp() - interval '12 hours 30 minutes')
          RETURNING id, created_at`, [cutover.id, planner.id]);
        const triageSelection = { triageSummary: '1', category: 'OPERATIONAL', limit: '1' };
        const triage = await listRolloutSupport(client, planner, id, triageSelection);
        assert.equal(triage.issues[0].id, newest.id);
        assert.deepEqual(triage.triageSummary.map(group => ({
          ...group, leastRecentActivityAt: new Date(group.leastRecentActivityAt),
        })), [
          { severity: 'CRITICAL', status: 'OPEN', pendingRole: 'rollout_planner', count: '1',
            leastRecentIssueId: critical.id, leastRecentReference: 'CRITICA', leastRecentActivityAt: critical.created_at, maxIdleHours: '24' },
          { severity: 'HIGH', status: 'OPEN', pendingRole: 'rollout_planner', count: '2',
            leastRecentIssueId: older.id, leastRecentReference: 'ATRASADA', leastRecentActivityAt: older.created_at, maxIdleHours: '25' },
        ]);
        const nextTriage = await listRolloutSupport(client, planner, id, { ...triageSelection, cursor: triage.nextCursor });
        assert.deepEqual(nextTriage.triageSummary, triage.triageSummary);
        assert.deepEqual(await exportRolloutSupport(client, planner, id, triageSelection),
          { schemaVersion: 1, waveId: id, filters: { category: 'OPERATIONAL', limit: 1, triageSummary: '1' }, ...triage });
        assert.deepEqual((await listRolloutSupport(client, planner, id, { ...triageSelection, status: 'CLOSED' })).triageSummary, []);
        throw undoIdleFixture;
      }), undoIdleFixture);
      const undoTrendFixture = new Error('Reverter ocorrências da evolução diária');
      const range = { from: '2025-06-01', to: '2025-06-04', severity: 'LOW' };
      await assert.rejects(transaction(db, async client => {
        const { rows: [prior] } = await client.query(`INSERT INTO erp_rollout_support_issue
          (id, cutover_id, category, severity, reference, summary, created_by, created_at)
          VALUES (gen_random_uuid(), $1, 'PERFORMANCE', 'LOW', 'TENDENCIA-ANTERIOR', 'Aberta antes do período', $2, '2025-05-30T12:00:00Z'),
            (gen_random_uuid(), $1, 'OPERATIONAL', 'LOW', 'TENDENCIA-NOVA', 'Aberta na virada UTC', $2, '2025-06-01T21:00:00-03')
          RETURNING id`, [cutover.id, planner.id]);
        await client.query(`INSERT INTO erp_rollout_support_issue_event
          (issue_id, sequence, action, status, reason, evidence_reference, actor_id, occurred_at)
          VALUES ($1, 1, 'start', 'IN_PROGRESS', 'Atendimento', NULL, $2, '2025-05-31T23:00:00Z'),
            ($1, 2, 'resolve', 'RESOLVED', 'Resolução', 'REL-1', $2, '2025-06-01T00:00:00Z'),
            ($1, 3, 'reopen', 'IN_PROGRESS', 'Reabertura', NULL, $3, '2025-06-02T00:00:00Z'),
            ($1, 4, 'resolve', 'RESOLVED', 'Nova resolução', 'REL-2', $2, '2025-06-03T01:00:00Z'),
            ($1, 5, 'close', 'CLOSED', 'Validação', NULL, $3, '2025-06-03T02:00:00Z')`, [prior.id, planner.id, approver.id]);
        const historicalFilters = { asOf: '2025-06-01', severity: 'LOW', targetHours: '50', idleHours: '1',
          minimumReopens: '0', stageTiming: '1', triageSummary: '1' };
        const historical = await listRolloutSupport(client, approver, id, historicalFilters);
        assert.deepEqual(historical.counts, { total: '1', open: '0', inProgress: '0', resolved: '1', closed: '0', reopenedIssues: '0' });
        const [visible] = historical.issues;
        assert.equal(visible.id, prior.id);
        assert.equal(visible.status, 'RESOLVED');
        assert.equal(visible.pendingRole, 'rollout_approver');
        assert.equal(visible.idleHours, '23');
        assert.deepEqual(visible.history.map(event => event.action), ['start', 'resolve']);
        assert.deepEqual(visible.stageMinutes, { open: '2100', inProgress: '60', resolved: '1439' });
        assert.deepEqual(historical.targetSummary, { overdue: '1', withinTarget: '0' });
        assert.deepEqual(historical.triageSummary.map(row => [row.leastRecentIssueId, row.maxIdleHours]), [[prior.id, '23']]);
        assert.deepEqual(await exportRolloutSupport(client, approver, id, historicalFilters), {
          schemaVersion: 1, waveId: id, filters: { ...historicalFilters, targetHours: 50, minimumReopens: 0 }, ...historical,
        });
        assert.deepEqual(await listRolloutSupport(client, approver, id, { ...historicalFilters, maximumIdleHours: '23' }), historical);
        assert.equal((await listRolloutSupport(client, approver, id, { ...historicalFilters, maximumIdleHours: '22' })).counts.total, '0');
        assert.deepEqual((await listRolloutSupport(client, planner, id, { ...historicalFilters, asOf: '2025-06-02' }))
          .issues.map(row => [row.reference, row.status, row.reopenCount]),
        [['TENDENCIA-NOVA', 'OPEN', '0'], ['TENDENCIA-ANTERIOR', 'IN_PROGRESS', '1']]);
        await assert.rejects(listRolloutSupport(null, planner, id, { asOf: '2025-02-30' }),
          { code: 'INVALID_ROLLOUT_SUPPORT_CUTOFF' });
        const report = await readRolloutSupportTrend(client, planner, id, range);
        assert.equal(report.backlogAtStart, '1');
        assert.deepEqual(report.days, [
          { day: '2025-06-01', opened: '0', reopened: '0', resolved: '1', closed: '0', backlogAtEnd: '1' },
          { day: '2025-06-02', opened: '1', reopened: '1', resolved: '0', closed: '0', backlogAtEnd: '2' },
          { day: '2025-06-03', opened: '0', reopened: '0', resolved: '1', closed: '1', backlogAtEnd: '1' },
          { day: '2025-06-04', opened: '0', reopened: '0', resolved: '0', closed: '0', backlogAtEnd: '1' },
        ]);
        const filteredTrend = await readRolloutSupportTrend(client, approver, id, { ...range, category: 'PERFORMANCE' });
        assert.deepEqual(filteredTrend.days.map(day => day.backlogAtEnd), ['1', '1', '0', '0']);
        assert.equal((await readRolloutSupportTrend(client, planner, id, { ...range, from: '2025-06-04' })).backlogAtStart, '1');
        const staged = await readRolloutSupportTrend(client, planner, id, { ...range, stageBreakdown: '1' });
        assert.deepEqual(staged.stagesAtStart, { open: '0', inProgress: '1', resolved: '0' });
        assert.deepEqual(staged.days.map(day => day.stagesAtEnd), [
          { open: '0', inProgress: '0', resolved: '1' },
          { open: '1', inProgress: '1', resolved: '0' },
          { open: '1', inProgress: '0', resolved: '0' },
          { open: '1', inProgress: '0', resolved: '0' },
        ]);
        for (const day of staged.days) {
          assert.equal(Object.values(day.stagesAtEnd).reduce((total, count) => total + BigInt(count), 0n), BigInt(day.backlogAtEnd));
        }
        const timed = await readRolloutSupportTrend(client, planner, id, { ...range, stageBreakdown: '1', targetHours: '85' });
        assert.equal(timed.filters.targetHours, 85);
        assert.deepEqual(timed.days[2].completionTiming, { measuredCount: '1', invalidChronologyCount: '0',
          minimumMinutes: '5160', averageMinutes: '5160', maximumMinutes: '5160', overTargetCount: '1' });
        assert.deepEqual(timed.days[3].completionTiming, { measuredCount: '0', invalidChronologyCount: '0',
          minimumMinutes: null, averageMinutes: null, maximumMinutes: null, overTargetCount: '0' });
        const exactlyAtTarget = await readRolloutSupportTrend(client, planner, id, { ...range, targetHours: '86' });
        assert.equal(exactlyAtTarget.days[2].completionTiming.overTargetCount, '0');
        const noTarget = await readRolloutSupportTrend(client, planner, id, { ...range, completionTiming: '1' });
        assert.equal(noTarget.days[2].completionTiming.overTargetCount, undefined);
        throw undoTrendFixture;
      }), undoTrendFixture);
      await assert.rejects(readRolloutSupportTrend(db, other, id, range), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(readRolloutSupportTrend(db, { ...planner, role: 'requester' }, id, range),
        { code: 'ROLLOUT_SUPPORT_ACCESS_DENIED' });
      await assert.rejects(readRolloutSupportTrend(null, planner, id, { from: '2025-01-01', to: '2025-04-01' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TREND_WINDOW' });
      await assert.rejects(readRolloutSupportTrend(null, planner, id, { ...range, stageBreakdown: '0' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TREND_STAGES' });
      await assert.rejects(readRolloutSupportTrend(null, planner, id, { ...range, targetHours: '0' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TREND_COMPLETION' });
      await assert.rejects(listRolloutSupport(null, planner, id, { triageSummary: '0' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_TRIAGE_SUMMARY' });
      await assert.rejects(listRolloutSupport(null, planner, id, { pendingRole: 'UNKNOWN' }),
        { code: 'INVALID_ROLLOUT_SUPPORT_STAGE_TIMING' });
      await assert.rejects(listRolloutSupport(db, planner, id, { severity: 'UNKNOWN' }), { code: 'INVALID_ROLLOUT_SUPPORT_FILTERS' });
      await assert.rejects(exportRolloutSupport(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportRolloutSupport(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportRolloutSupport(db, { ...planner, role: 'requester' }, id), { code: 'ROLLOUT_SUPPORT_ACCESS_DENIED' });
      assert.equal((await getRolloutWave(db, planner, id)).status, 'CONCLUDED');
      await assert.rejects(db.query('DELETE FROM erp_rollout_support_issue WHERE id = $1', [issue.id]), { code: 'P0001' });
      await assert.rejects(db.query('UPDATE erp_rollout_support_issue_event SET reason = $2 WHERE issue_id = $1', [issue.id, 'Direto']), { code: 'P0001' });
    });
    await parallelTest.test('confirma interrupção e exige encerramento das ocorrências graves para retomar', async () => {
      const lowerRisk = await recordIssue({ reference: 'BAIXA', severity: 'LOW' });
      const severe = await recordIssue({ reference: 'GRAVE', severity: 'HIGH' });
      const propose = (decision, issueId = severe.id, actor = planner) => transaction(db, client =>
        createRolloutException(client, actor, id, { decision, issueId, evidenceReference: 'REG-2027', reason: 'Operação acompanhada' }));
      const review = (record, decision = 'confirm', actor = approver) => transaction(db, client =>
        reviewRolloutException(client, actor, id, record.id, { decision, reason: 'Conferência independente' }));
      async function close(issue) {
        await issueAction(issue.id, 'start');
        await issueAction(issue.id, 'resolve', { evidenceReference: 'CORRECAO' });
        await issueAction(issue.id, 'close', {}, approver);
      }

      await assert.rejects(listRolloutExceptions(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(propose('INTERRUPT', severe.id, approver), { code: 'ROLLOUT_EXCEPTION_ACCESS_DENIED' });
      await assert.rejects(propose('INTERRUPT', lowerRisk.id), { code: 'ROLLOUT_EXCEPTION_SEVERE_ISSUE_REQUIRED' });
      await assert.rejects(propose('CONTINUE'), { code: 'ROLLOUT_EXCEPTION_INTERRUPT_REQUIRED' });
      const race = await Promise.allSettled([propose('INTERRUPT'), propose('INTERRUPT')]);
      const pending = race.find(result => result.status === 'fulfilled').value;
      assert.equal(pending.status, 'PENDING');
      assert.equal(race.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_EXCEPTION_REVIEW_PENDING');
      await assert.rejects(review(pending, 'confirm', { ...approver, id: planner.id }), { code: 'ROLLOUT_EXCEPTION_SEGREGATION_REQUIRED' });
      const reviews = await Promise.allSettled([review(pending), review(pending)]);
      assert.equal(reviews.find(result => result.status === 'fulfilled').value.status, 'CONFIRMED');
      assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_EXCEPTION_ALREADY_REVIEWED');
      const interruptedBundle = await bundleFor(id, approver);
      assert.deepEqual(interruptedBundle.gaps, ['SEVERE_ISSUES_OPEN', 'INTERRUPTION_IN_EFFECT']);
      assert.equal(interruptedBundle.summary.openSevereIssues, '1');
      assert.equal(interruptedBundle.summary.confirmedRehearsal, true);
      assert.equal(interruptedBundle.exceptions.effectiveDecision.id, pending.id);
      const interruptedAttestation = await transaction(db, client => createEvidenceAttestation(client, planner, id,
        { reason: 'Preservar a decisão vigente de interrupção' }), { consistentSnapshot: true });
      await transaction(db, client => reviewEvidenceAttestation(client, approver, id, interruptedAttestation.id,
        { decision: 'confirm', reason: 'Conferir a evidência de interrupção' }));
      await assert.rejects(propose('CONTINUE'), { code: 'ROLLOUT_EXCEPTION_UNRESOLVED_ISSUES' });
      await close(severe);
      const firstContinuation = await propose('CONTINUE');
      const discovered = await recordIssue({ reference: 'NOVA-CRITICA', severity: 'CRITICAL' });
      await assert.rejects(review(firstContinuation), { code: 'ROLLOUT_EXCEPTION_UNRESOLVED_ISSUES' });
      assert.equal((await review(firstContinuation, 'return')).status, 'RETURNED');
      assert.equal((await listRolloutExceptions(db, planner, id)).effectiveDecision?.id, pending.id);
      await close(discovered);
      const continuation = await propose('CONTINUE');
      assert.equal((await review(continuation)).status, 'CONFIRMED');
      const records = await listRolloutExceptions(db, approver, id);
      assert.equal(records.effectiveDecision?.decision, 'CONTINUE');
      assert.deepEqual(records.exceptions.map(record => [record.revision, record.status]), [[3, 'CONFIRMED'], [2, 'RETURNED'], [1, 'CONFIRMED']]);
      assert.deepEqual(await transaction(db, client => exportRolloutExceptions(client, approver, id.toUpperCase()), { consistentSnapshot: true }), {
        schemaVersion: 1, waveId: id, ...records,
      });
      const filters = { decision: 'CONTINUE', status: 'RETURNED', issueId: severe.id.toUpperCase() };
      const filteredRecords = { exceptions: [records.exceptions[1]], effectiveDecision: records.effectiveDecision, truncated: false };
      assert.deepEqual(await listRolloutExceptions(db, approver, id, filters), filteredRecords);
      assert.deepEqual(await exportRolloutExceptions(db, approver, id, filters), {
        schemaVersion: 1, waveId: id, filters: { ...filters, issueId: severe.id }, ...filteredRecords,
      });
      const reviewedDay = records.exceptions[1].reviewedAt.toISOString().slice(0, 10);
      const reviewWindow = { reviewedFrom: reviewedDay, reviewedTo: reviewedDay, limit: 1, status: 'RETURNED' };
      const reviewPage = await listRolloutExceptions(db, approver, id, reviewWindow);
      assert.deepEqual(reviewPage, { ...filteredRecords, filteredCount: '1', nextCursor: null });
      assert.deepEqual(await exportRolloutExceptions(db, approver, id, reviewWindow), {
        schemaVersion: 1, waveId: id, filters: reviewWindow, ...reviewPage,
      });
      const earlierReviews = await listRolloutExceptions(db, approver, id, { reviewedTo: '2000-01-01', limit: 1 });
      assert.equal(earlierReviews.filteredCount, '0');
      assert.deepEqual(earlierReviews.effectiveDecision, records.effectiveDecision);
      await assert.rejects(listRolloutExceptions(null, approver, id, { reviewedFrom: '2027-03-01', reviewedTo: '2027-02-28' }),
        { code: 'INVALID_ROLLOUT_EXCEPTION_REVIEW_WINDOW' });
      const firstPage = await listRolloutExceptions(db, approver, id, { status: 'CONFIRMED', limit: '1' });
      assert.deepEqual(firstPage, { exceptions: [records.exceptions[0]], effectiveDecision: records.effectiveDecision,
        truncated: true, filteredCount: '2', nextCursor: 3 });
      const secondFilters = { status: 'CONFIRMED', limit: 1, cursor: firstPage.nextCursor };
      const secondPage = await listRolloutExceptions(db, approver, id, secondFilters);
      assert.deepEqual(secondPage, { exceptions: [records.exceptions[2]], effectiveDecision: records.effectiveDecision,
        truncated: false, filteredCount: '2', nextCursor: null });
      assert.deepEqual(await exportRolloutExceptions(db, approver, id, secondFilters),
        { schemaVersion: 1, waveId: id, filters: secondFilters, ...secondPage });
      const emptyPage = await listRolloutExceptions(db, approver, id, { status: 'CONFIRMED', cursor: '1' });
      assert.deepEqual(emptyPage.exceptions, []);
      assert.equal(emptyPage.filteredCount, '2');
      await assert.rejects(listRolloutExceptions(db, approver, id, { cursor: '2147483648' }),
        { code: 'INVALID_ROLLOUT_EXCEPTION_CURSOR' });
      const dossier = await exportRolloutExceptionDossier(db, planner, id, pending.id);
      assert.deepEqual(dossier, { schemaVersion: 1, waveId: id, exception: records.exceptions[2],
        linkedIssue: { id: severe.id, reference: severe.reference, category: severe.category, severity: severe.severity, status: 'CLOSED' },
        effectiveDecisionId: continuation.id });
      await assert.rejects(exportRolloutExceptionDossier(db, external, id, pending.id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await transaction(db, async client => {
        await client.query('SAVEPOINT historical_exception_fixture');
        const historyWaveId = randomUUID();
        const historyCutover = randomUUID();
        const historyIssue = randomUUID();
        const historyInterrupt = randomUUID();
        const historyContinue = randomUUID();
        await client.query(`INSERT INTO erp_rollout_wave (id, company_id, branch_id, name, status, created_by, created_at)
          VALUES ($1, $2, $3, 'Onda de teste histórico', 'IN_PROGRESS', $4, '2005-01-01T00:00Z')`,
        [historyWaveId, planner.companyId, planner.branchId, planner.id]);
        await client.query(`INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by, authorized_at)
          VALUES ($1, $2, $3, 'Corte de teste', $4, '2005-01-01T01:00Z')`,
        [historyCutover, historyWaveId, [randomUUID(), randomUUID()], approver.id]);
        await client.query(`INSERT INTO erp_rollout_support_issue (id, cutover_id, category, severity, reference, summary, created_by, created_at)
          VALUES ($1, $2, 'OPERATIONAL', 'HIGH', 'TESTE-CORTE', 'Ocorrência histórica', $3, '2005-01-01T02:00Z')`,
        [historyIssue, historyCutover, planner.id]);
        await client.query(`INSERT INTO erp_rollout_support_issue_event
          (issue_id, sequence, action, status, reason, evidence_reference, actor_id, occurred_at) VALUES
          ($1, 1, 'resolve', 'RESOLVED', 'Corrigida', 'TESTE', $2, '2005-01-02T23:59:59.999999Z'),
          ($1, 2, 'close', 'CLOSED', 'Validada', NULL, $2, '2005-01-03T00:00Z')`, [historyIssue, approver.id]);
        await client.query(`INSERT INTO erp_rollout_exception
          (id, cutover_id, issue_id, revision, decision, evidence_reference, reason, created_by, created_at) VALUES
          ($1, $3, $4, 1, 'INTERRUPT', 'TESTE', 'Interromper', $5, '2005-01-01T23:59:59.999999Z'),
          ($2, $3, $4, 2, 'CONTINUE', 'TESTE', 'Retomar', $5, '2005-01-03T00:00Z')`,
        [historyInterrupt, historyContinue, historyCutover, historyIssue, planner.id]);
        await client.query(`INSERT INTO erp_rollout_exception_review
          (exception_id, created_by, status, reviewed_by, reason, reviewed_at) VALUES
          ($1, $3, 'CONFIRMED', $4, 'Interrupção validada', '2005-01-02T00:00Z'),
          ($2, $3, 'CONFIRMED', $4, 'Retomada validada', '2005-01-03T00:00Z')`,
        [historyInterrupt, historyContinue, planner.id, approver.id]);

        const opening = await listRolloutExceptions(client, approver, historyWaveId, { asOf: '2005-01-01', status: 'PENDING', limit: 1 });
        assert.deepEqual(opening.exceptions.map(row => [row.id, row.status, row.reviewReason]), [[historyInterrupt, 'PENDING', null]]);
        assert.equal(opening.effectiveDecision, null);
        const confirmedAtCut = await exportRolloutExceptions(client, approver, historyWaveId,
          { asOf: '2005-01-02', decision: 'CONTINUE', limit: 1 });
        assert.equal(confirmedAtCut.filteredCount, '0');
        assert.equal(confirmedAtCut.effectiveDecision.id, historyInterrupt);
        assert.equal(confirmedAtCut.filters.asOf, '2005-01-02');
        const dossierAtCut = await exportRolloutExceptionDossier(client, planner, historyWaveId, historyInterrupt, { asOf: '2005-01-02' });
        assert.equal(dossierAtCut.linkedIssue.status, 'RESOLVED');
        assert.equal(dossierAtCut.effectiveDecisionId, historyInterrupt);
        assert.equal(dossierAtCut.asOf, '2005-01-02');
        await assert.rejects(exportRolloutExceptionDossier(client, planner, historyWaveId, historyContinue, { asOf: '2005-01-02' }),
          { code: 'ROLLOUT_EXCEPTION_NOT_FOUND' });
        await client.query('ROLLBACK TO SAVEPOINT historical_exception_fixture');
      });
      await assert.rejects(listRolloutExceptions(null, approver, id, { asOf: '2027-02-29' }), { code: 'INVALID_ROLLOUT_EXCEPTION_CUTOFF' });
      await assert.rejects(listRolloutExceptions(db, approver, id, { status: 'INVALID' }), { code: 'INVALID_ROLLOUT_EXCEPTION_FILTERS' });
      await assert.rejects(exportRolloutExceptions(db, other, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportRolloutExceptions(db, external, id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });
      await assert.rejects(exportRolloutExceptions(db, { ...planner, role: 'requester' }, id), { code: 'ROLLOUT_EXCEPTION_ACCESS_DENIED' });
      const continuedBundle = await bundleFor(id);
      assert.deepEqual(continuedBundle.gaps, []);
      assert.equal(continuedBundle.summary.openIssues, '1');
      assert.equal(continuedBundle.parallelRun.cutover.id, cutover.id);
      assert.equal(continuedBundle.rehearsals.rehearsals[0].baselineCount, '9007199254740993');
      assert.equal(continuedBundle.cutoverWindows.windows.find(row => row.id === continuedBundle.cutoverWindows.effectiveWindowId).communicationReference, 'AVISO-3');
      assert.equal(continuedBundle.exceptions.effectiveDecision.id, continuation.id);
      const decisionChanges = (await compare(id, interruptedAttestation.id, approver)).milestoneChanges
        .filter(change => change.field.startsWith('effectiveDecision'));
      assert.deepEqual(decisionChanges, [
        { field: 'effectiveDecision', before: 'INTERRUPT', after: 'CONTINUE' },
        { field: 'effectiveDecisionId', before: pending.id, after: continuation.id },
      ]);
      assert.equal((await getRolloutWave(db, planner, id)).status, 'CONCLUDED');
      await assert.rejects(db.query('DELETE FROM erp_rollout_exception WHERE id = $1', [pending.id]), { code: 'P0001' });
      await assert.rejects(db.query('DELETE FROM erp_rollout_exception_review WHERE exception_id = $1', [pending.id]), { code: 'P0001' });
    });
    await parallelTest.test('dossiê sinaliza paginação sem ocultar ocorrência grave antiga', async () => {
      const older = await recordIssue({ reference: 'CRITICA-ANTIGA', severity: 'CRITICAL' });
      await db.query(`INSERT INTO erp_rollout_support_issue
          (id, cutover_id, category, severity, reference, summary, created_by, created_at)
        SELECT gen_random_uuid(), $1, 'OPERATIONAL', 'LOW', 'TESTE-' || ordinal, 'Ocorrência de paginação', $2,
          $3::timestamptz + make_interval(secs => ordinal)
        FROM generate_series(1, 101) ordinal`, [cutover.id, planner.id, older.createdAt]);
      const bundle = await bundleFor(id);
      assert.equal(bundle.support.truncated, true);
      assert.ok(!bundle.support.issues.some(issue => issue.id === older.id));
      const supportFilters = { status: 'OPEN', reference: 'TESTE-', limit: '100' };
      const first = await listRolloutSupport(db, planner, id, supportFilters);
      assert.deepEqual(first.counts, { total: '101', open: '101', inProgress: '0', resolved: '0', closed: '0' });
      assert.equal(first.nextCursor, first.issues.at(-1).id);
      const query = { ...supportFilters, cursor: first.nextCursor };
      const next = await listRolloutSupport(db, planner, id, query);
      assert.deepEqual(next.issues.map(issue => issue.reference), ['TESTE-1']);
      assert.equal(next.truncated, false);
      assert.deepEqual(next.counts, first.counts);
      assert.deepEqual(await exportRolloutSupport(db, planner, id, query), {
        schemaVersion: 1, waveId: id, filters: { ...query, limit: 100 }, ...next,
      });
      const withoutReopen = await listRolloutSupport(db, planner, id, { ...query, minimumReopens: '0' });
      assert.equal(withoutReopen.issues[0].reopenCount, '0');
      assert.deepEqual(withoutReopen.counts, { ...first.counts, reopenedIssues: '0' });
      await assert.rejects(listRolloutSupport(db, planner, id, { cursor: randomUUID() }), { code: 'INVALID_ROLLOUT_SUPPORT_CURSOR' });
      await assert.rejects(listRolloutSupport(null, planner, id, { limit: '101' }), { code: 'INVALID_ROLLOUT_SUPPORT_LIMIT' });
      assert.equal(bundle.summary.openSevereIssues, '1');
      assert.deepEqual(bundle.gaps, ['SEVERE_ISSUES_OPEN']);
      const attestation = await transaction(db, client => createEvidenceAttestation(client, planner, id,
        { reason: 'Conferir uma onda com histórico paginado' }), { consistentSnapshot: true });
      const partial = await compare(id, attestation.id);
      assert.equal(partial.status, 'INDETERMINATE');
      assert.deepEqual(partial.partialSections, ['SUPPORT']);
      assert.deepEqual(partial.changedSections, []);
      assert.deepEqual(partial.sectionChanges, []);
      assert.deepEqual(partial.summaryChanges, []);
      await transaction(db, client => reviewEvidenceAttestation(client, approver, id, attestation.id,
        { decision: 'confirm', reason: 'Conferência dos registros disponíveis' }));
      const page = await worklist();
      assert.equal(page.summary.byStatus.INDETERMINATE, 1);
      const partialRow = page.entries.find(row => row.waveId === id);
      assert.equal(partialRow.status, 'INDETERMINATE');
      assert.deepEqual(partialRow.partialSections, ['SUPPORT']);
      const addIssues = (from, through) => db.query(`INSERT INTO erp_rollout_support_issue
          (id, cutover_id, category, severity, reference, summary, created_by, created_at)
        SELECT gen_random_uuid(), $1, 'OPERATIONAL', 'LOW', 'TESTE-' || ordinal, 'Ocorrência de paginação', $2,
          $3::timestamptz + make_interval(secs => ordinal)
        FROM generate_series($4::integer, $5::integer) ordinal`, [cutover.id, planner.id, older.createdAt, from, through]);
      await addIssues(102, 102);
      const shiftReport = await compare(id, attestation.id);
      const [shift] = shiftReport.sectionChanges;
      assert.deepEqual(shiftReport.summaryChanges, [
        { field: 'openIssues', before: bundle.summary.openIssues, after: String(BigInt(bundle.summary.openIssues) + 1n) },
      ]);
      assert.equal(shift.section, 'SUPPORT');
      assert.equal(shift.changeCount, 2);
      assert.deepEqual(shift.changes.map(item => [item.kind, item.before?.reference ?? null, item.after?.reference ?? null]),
        [['ENTERED_PAGE', null, 'TESTE-102'], ['LEFT_PAGE', 'TESTE-2', null]]);
      assert.deepEqual(shift.changes[0].after.details, { category: 'OPERATIONAL', severity: 'LOW' });
      await addIssues(103, 122);
      const [bounded] = (await compare(id, attestation.id)).sectionChanges;
      assert.equal(bounded.changeCount, 42);
      assert.equal(bounded.changes.length, 20);
      assert.equal(bounded.truncated, true);
      await issueAction(older.id, 'start');
      await issueAction(older.id, 'resolve', { evidenceReference: 'CORRECAO-ANTIGA' });
      await issueAction(older.id, 'close', {}, approver);
      assert.deepEqual((await compare(id, attestation.id)).summaryChanges, [
        { field: 'openIssues', before: bundle.summary.openIssues, after: String(BigInt(bundle.summary.openIssues) + 20n) },
        { field: 'openSevereIssues', before: '1', after: '0' },
      ]);
    });
  });

  await t.test('prontidão limita a amostra sem perder totais e preserva dossiês anteriores', async () => {
    const { id } = await create(planner, { name: 'Onda com datas bloqueadas', plannedStartDate: '2025-11-01' });
    const waveAction = (actor, action, fields = {}) => transaction(db, client =>
      actOnRolloutWave(client, actor, id, action, { reason: 'Preparar operação paralela', ...fields }));
    for (const criterion of ROLLOUT_CRITERIA) {
      await waveAction(planner, 'record_evidence', { criterion, evidenceReference: `PAR-${criterion}` });
    }
    await waveAction(approver, 'approve');
    await waveAction(approver, 'start');
    const observations = [];
    for (let day = 1; day <= 26; day += 1) {
      observations.push(await transaction(db, client => createParallelObservation(client, planner, id, {
        businessDate: `2025-11-${String(day).padStart(2, '0')}`, legacyReference: 'LEG', erpReference: 'ERP', reason: 'Conferir compras',
        checks: [{ metric: 'Compras', legacyCount: '1', erpCount: day === 26 ? '2' : '1' }],
      })));
    }
    await transaction(db, client => reviewParallelObservation(client, approver, id, observations[25].id, {
      decision: 'reject', reason: 'Revisão independente encontrou diferença',
    }));
    const report = await exportParallelRun(db, approver, id, { status: 'APPROVED', limit: 1 });
    assert.deepEqual(report.observations, []);
    assert.deepEqual(report.readiness.dayCounts, { total: '26', pending: '25', rejected: '1', divergent: '1', blocked: '26' });
    assert.deepEqual(report.readiness.blockingDays.map(day => day.observationId), observations.slice(1).reverse().map(row => row.id));
    assert.deepEqual(report.readiness.blockingDays[0], {
      businessDate: '2025-11-26', observationId: observations[25].id, revision: 1, status: 'REJECTED', hasDifference: true,
    });
    assert.equal(report.readiness.blockingDaysTruncated, true);
    const bundle = await bundleFor(id);
    const { dayCounts, blockingDays, blockingDaysTruncated, ...legacyReadiness } = bundle.parallelRun.readiness;
    bundle.parallelRun.readiness = legacyReadiness;
    const attestationId = randomUUID();
    await db.query(`INSERT INTO erp_rollout_evidence_attestation (id, company_id, branch_id, wave_id, bundle, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, 'Dossiê antes do diagnóstico de datas', $6)`,
    [attestationId, planner.companyId, planner.branchId, id, bundle, planner.id]);
    assert.equal((await compare(id, attestationId)).status, 'CURRENT');
    await transaction(db, client => reviewParallelObservation(client, approver, id, observations[0].id, {
      decision: 'approve', reason: 'Comparação sem diferenças',
    }));
    // Simula uma autorização histórica que referenciou um registro bloqueado duas vezes.
    await db.query(`INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by)
      VALUES ($1, $2, $3, 'Registro histórico incompleto', $4)`,
    [randomUUID(), id, [observations[25].id, observations[25].id], approver.id]);
    await db.query(`INSERT INTO erp_rollout_parallel_review (observation_id, status, reason, reviewed_by, reviewed_at)
      SELECT $1, 'APPROVED', 'Revisão posterior à autorização', $2, authorized_at + interval '1 second'
      FROM erp_rollout_parallel_cutover WHERE wave_id = $3`, [observations[1].id, approver.id, id]);
    const audit = await auditParallelCutover(db, approver, id);
    assert.equal(audit.status, 'DIVERGENT');
    assert.equal(audit.eligibleDays, '1');
    assert.equal(audit.blockedDays, '25');
    assert.equal(audit.issueCount, '3');
    assert.deepEqual(audit.issues, [
      { kind: 'DUPLICATE', observationId: observations[25].id, businessDate: '2025-11-26', occurrences: '1' },
      { kind: 'MISSING', observationId: observations[0].id, businessDate: '2025-11-01', occurrences: '1' },
      { kind: 'UNEXPECTED', observationId: observations[25].id, businessDate: '2025-11-26', occurrences: '2' },
    ]);
  });
  await t.test('histórico recorta a data do parecer em UTC e preserva o diagnóstico de toda a onda', async () => {
    const { id } = await create(planner, { name: 'Onda com pareceres em dias distintos' });
    const bundle = await bundleFor(id);
    await transaction(db, async client => {
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      async function capture(capturedAt, decision, reviewedAt) {
        const attestationId = randomUUID();
        await client.query(`INSERT INTO erp_rollout_evidence_attestation (id, company_id, branch_id, wave_id, bundle, reason, created_by, created_at)
          VALUES ($1, $2, $3, $4, $5, 'Retrato para o histórico', $6, $7)`,
        [attestationId, planner.companyId, planner.branchId, id, bundle, planner.id, capturedAt]);
        if (decision) await client.query(`UPDATE erp_rollout_evidence_attestation
          SET status = $2, reviewed_at = $3, reviewed_by = $4, review_reason = 'Parecer registrado' WHERE id = $1`,
        [attestationId, decision, reviewedAt, approver.id]);
        return attestationId;
      }
      await capture('2026-08-20T20:00:00Z', 'RETURNED', '2026-08-21T00:00:00Z');
      const firstReview = await capture('2026-08-21T21:00:00Z', 'CONFIRMED', '2026-08-22T00:00:00Z');
      const lastReview = await capture('2026-08-22T22:00:00Z', 'RETURNED', '2026-08-22T23:59:59.999999Z');
      const latestConfirmedId = await capture('2026-08-22T23:00:00Z', 'CONFIRMED', '2026-08-23T00:00:00Z');
      await capture('2026-08-22T23:30:00Z');
      const dates = { reviewedFrom: '2026-08-22', reviewedTo: '2026-08-22' };
      const page = options => listEvidenceAttestations(client, approver, id, { ...dates, ...options });
      const first = await page({ limit: 1 });
      assert.deepEqual(first.attestations.map(row => row.id), [lastReview]);
      assert.equal(first.nextCursor, lastReview);
      assert.equal(first.filteredCount, '2');
      assert.equal(first.hasPending, true);
      assert.equal(first.latestConfirmedId, latestConfirmedId);
      const second = await page({ limit: 1, cursor: first.nextCursor });
      assert.deepEqual(second.attestations.map(row => row.id), [firstReview]);
      assert.equal(second.filteredCount, '2');
      assert.equal(second.nextCursor, null);
      const confirmed = await page({ status: 'CONFIRMED' });
      assert.equal(confirmed.filteredCount, '1');
      assert.deepEqual(confirmed.attestations.map(row => row.id), [firstReview]);
      const branchByConfirmation = params => listBranchPilotAcceptances(client, approver, { waveId: id, ...params });
      assert.equal((await branchByConfirmation({ confirmedFrom: '2026-08-22', confirmedTo: '2026-08-22' })).filteredCount, '0');
      const confirmedAtMidnight = await branchByConfirmation({ confirmedFrom: '2026-08-23', confirmedTo: '2026-08-23' });
      assert.equal(confirmedAtMidnight.filteredCount, '1');
      assert.deepEqual(confirmedAtMidnight.entries.map(row => [row.latestConfirmedId, row.confirmedAt.toISOString()]),
        [[latestConfirmedId, '2026-08-23T00:00:00.000Z']]);
      assert.equal((await page({ status: 'PENDING' })).filteredCount, '0');
      assert.equal((await page({ reviewedTo: undefined })).filteredCount, '3');
      assert.equal((await page({ reviewedFrom: undefined })).filteredCount, '3');
      assert.deepEqual(await exportEvidenceAttestations(client, approver, id, { ...dates, limit: 1, cursor: lastReview }), {
        schemaVersion: 1, waveId: id, filters: { ...dates, status: null, cursor: lastReview, limit: 1 }, ...second,
      });
      await assert.rejects(page({ reviewedTo: '2026-08-21' }), { code: 'INVALID_EVIDENCE_ATTESTATION_REVIEW_WINDOW' });
      await assert.rejects(page({ reviewedFrom: '2026-02-30' }), { code: 'INVALID_EVIDENCE_ATTESTATION_REVIEW_WINDOW' });
    });
  });
});
