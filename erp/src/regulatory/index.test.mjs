import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnRegulatoryChange, compareRegulatoryReviewCycles, createRegulatoryChange, exportRegulatoryChangeDossier, exportRegulatoryDeadlines, exportRegulatoryRegistry, getRegulatoryChange,
  listRegulatoryChangeRegistry, listRegulatoryChanges, listRegulatoryDeadlines } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('mudança por filial preserva revisões, evidências e papéis segregados', { skip: !url }, async t => {
  const schema = `erp_regulatory_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './024-regulatory-changes.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const analyst = { id: 'analyst', role: 'regulatory_analyst', companyId: 'co', branchId: 'main' };
  const reviewer = { ...analyst, id: 'reviewer', role: 'regulatory_reviewer' };
  const release = { ...analyst, id: 'release', role: 'regulatory_release' };
  const other = { ...analyst, branchId: 'other' };
  const external = { ...analyst, companyId: 'external' };
  const entry = { title: 'Norma de exemplo', jurisdiction: 'br-sp', effectiveDate: '2027-03-01',
    sourceUrl: 'HTTPS://example.invalid/norma?versao=2', impact: 'Rever o processo local de conferência' };
  const create = (actor, payload = entry) => transaction(db, client => createRegulatoryChange(client, actor, payload));
  await assert.rejects(create(reviewer), { code: 'REGULATORY_ACCESS_DENIED' });
  for (const sourceUrl of ['http://example.invalid', 'https:example.invalid', 'https:///example.invalid',
    'https://user:password@example.invalid/ato', 'https://@example.invalid/', 'https://example.invalid/a b',
    'https://example.invalid\\pasta', 'javascript:alert(0)']) {
    await assert.rejects(create(analyst, { ...entry, sourceUrl }), { code: 'INVALID_REGULATORY_SOURCE' });
  }
  const draft = await create(analyst);
  assert.equal(draft.jurisdiction, 'BR-SP');
  assert.equal(draft.sourceUrl, 'https://example.invalid/norma?versao=2');
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.activationTiming, null);
  assert.deepEqual(await listRegulatoryChanges(db, other), []);
  assert.deepEqual(await listRegulatoryChanges(db, external), []);
  await assert.rejects(getRegulatoryChange(db, other, draft.id), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
  const initial = await compareRegulatoryReviewCycles(db, reviewer, draft.id);
  assert.equal(initial.currentCycle.number, 1);
  assert.equal(initial.currentCycle.preparation, null);
  assert.equal(initial.returnedCycle, null);
  assert.deepEqual(initial.changes, []);
  await assert.rejects(compareRegulatoryReviewCycles(db, other, draft.id), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
  await assert.rejects(compareRegulatoryReviewCycles(db, external, draft.id), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
  await assert.rejects(compareRegulatoryReviewCycles(db, { ...reviewer, role: 'controller' }, draft.id), { code: 'REGULATORY_ACCESS_DENIED' });

  const act = (actor, action, payload = {}) => transaction(db, client =>
    actOnRegulatoryChange(client, actor, draft.id, action, { reason: 'Revisão de teste', ...payload }));
  await assert.rejects(act(analyst, 'simulate', { evidenceReference: 'SIM-01' }), { code: 'REGULATORY_STATE_CONFLICT' });
  await assert.rejects(act(analyst, 'prepare'), { code: 'INVALID_REGULATORY_INPUT' });
  await assert.rejects(act(analyst, 'revise', { jurisdiction: 'BR-SP' }), { code: 'INVALID_REGULATORY_INPUT' });
  const concurrent = await Promise.allSettled(['PREP-01', 'PREP-02'].map(evidenceReference => act(analyst, 'prepare', { evidenceReference })));
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'REGULATORY_STATE_CONFLICT');
  await act(analyst, 'simulate', { evidenceReference: 'SIM-01' });
  await act(analyst, 'submit');
  const options = await getRegulatoryChange(db, reviewer, draft.id, { actions: '1' });
  assert.deepEqual(options.actions.approve, { allowed: true, blocker: null });
  assert.deepEqual(options.actions.prepare, { allowed: false, blocker: 'REGULATORY_ACCESS_DENIED' });
  const selfReview = await getRegulatoryChange(db, { ...reviewer, id: analyst.id }, draft.id, { actions: '1' });
  assert.equal(selfReview.actions.approve.blocker, 'REGULATORY_SEGREGATION_REQUIRED');
  assert.equal((await getRegulatoryChange(db, analyst, draft.id, { actions: '1' })).actions.prepare.blocker, 'REGULATORY_STATE_CONFLICT');
  const historicalOptions = await getRegulatoryChange(db, reviewer, draft.id,
    { actions: '1', asOf: draft.createdAt.toISOString().slice(0, 10) });
  assert.ok(Object.values(historicalOptions.actions).every(action => !action.allowed && action.blocker === 'REGULATORY_HISTORICAL_READ_ONLY'));
  await assert.rejects(act({ ...reviewer, id: analyst.id }, 'approve'), { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  assert.equal((await act(reviewer, 'request_changes')).status, 'DRAFT');
  const returned = await compareRegulatoryReviewCycles(db, reviewer, draft.id);
  assert.equal(returned.currentCycle.number, 2);
  assert.equal(returned.currentCycle.simulation, null);
  assert.equal(returned.returnedCycle.number, 1);
  assert.equal(returned.returnedCycle.simulation.evidenceReference, 'SIM-01');
  assert.equal(returned.returnedCycle.decision.actorId, reviewer.id);
  assert.deepEqual(returned.changes, []);
  const pendingTiming = await compareRegulatoryReviewCycles(db, reviewer, draft.id, { includeTiming: '1' });
  assert.ok(Object.values(pendingTiming.timing.current).every(value => value === null));
  assert.equal(pendingTiming.timing.returned.approvalToActivationMinutes, null);
  const revision = await act(analyst, 'revise', { impact: 'Incluir o tratamento de documentos rejeitados' });
  assert.equal(revision.history.at(-1).details.before.impact, entry.impact);
  assert.equal(revision.history.at(-1).details.after.impact, revision.impact);
  await assert.rejects(act(reviewer, 'approve'), { code: 'REGULATORY_STATE_CONFLICT' });
  await act(analyst, 'prepare', { evidenceReference: 'PREP-NOVA' });
  await act({ ...analyst, id: 'simulator' }, 'simulate', { evidenceReference: 'SIM-02' });
  await act(analyst, 'submit');
  await assert.rejects(act({ ...reviewer, id: 'simulator' }, 'approve'), { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  assert.equal((await act(reviewer, 'approve')).status, 'APPROVED');
  await assert.rejects(act({ ...release, id: reviewer.id }, 'record_activation', { evidenceReference: 'CHANGE-001' }),
    { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  const registered = await act(release, 'record_activation', { evidenceReference: 'CHANGE-001' });
  assert.equal(registered.status, 'ACTIVATION_RECORDED');
  assert.equal(registered.history.at(-1).evidenceReference, 'CHANGE-001');
  assert.deepEqual(registered.history.map(row => row.action),
    ['create', 'prepare', 'simulate', 'submit', 'request_changes', 'revise', 'prepare', 'simulate', 'submit', 'approve', 'record_activation']);
  const comparison = await compareRegulatoryReviewCycles(db, reviewer, draft.id);
  assert.deepEqual(comparison.changes, [{ field: 'impact', before: entry.impact, after: revision.impact }]);
  assert.equal(comparison.currentCycle.preparation.evidenceReference, 'PREP-NOVA');
  assert.equal(comparison.currentCycle.simulation.actorId, 'simulator');
  assert.equal(comparison.currentCycle.activation.evidenceReference, 'CHANGE-001');
  assert.equal(comparison.returnedCycle.simulation.evidenceReference, 'SIM-01');
  assert.equal(comparison.returnedCycle.activation, null);
  await assert.rejects(act(release, 'record_activation', { evidenceReference: 'CHANGE-002' }), { code: 'REGULATORY_STATE_CONFLICT' });

  await t.test('reconstitui o cadastro, o parecer e a ativação no fim da data UTC', async () => {
    const { rows: timeline } = await db.query(
      'SELECT id::text, action, occurred_at FROM erp_regulatory_change_event WHERE change_id = $1 ORDER BY id', [registered.id]);
    const boundary = timeline.findIndex(row => row.action === 'revise');
    try {
      await db.query(`UPDATE erp_regulatory_change_event SET occurred_at = '2099-01-02T00:00:00Z'
        WHERE change_id = $1 AND id >= $2`, [registered.id, timeline[boundary].id]);
      await db.query(`UPDATE erp_regulatory_change_event SET occurred_at = '2099-01-03T00:00:00Z'
        WHERE change_id = $1 AND action = 'record_activation'`, [registered.id]);
      const beforeRevision = { asOf: '2099-01-01' };
      const cutoff = await getRegulatoryChange(db, reviewer, registered.id, beforeRevision);
      assert.equal(cutoff.impact, entry.impact);
      assert.equal(cutoff.status, 'DRAFT');
      assert.equal(cutoff.activationTiming, null);
      assert.equal(cutoff.history.at(-1).action, 'request_changes');
      assert.deepEqual(await exportRegulatoryChangeDossier(db, reviewer, registered.id, beforeRevision), { schemaVersion: 1, change: cutoff });
      const cycles = await compareRegulatoryReviewCycles(db, reviewer, registered.id, beforeRevision);
      assert.equal(cycles.asOf, beforeRevision.asOf);
      assert.equal(cycles.currentCycle.approval, null);
      assert.deepEqual(cycles.changes, []);
      const approved = await getRegulatoryChange(db, reviewer, registered.id, { asOf: '2099-01-02' });
      assert.equal(approved.status, 'APPROVED');
      assert.equal(approved.impact, revision.impact);
      assert.equal(approved.activationTiming, null);
      const activated = await getRegulatoryChange(db, reviewer, registered.id, { asOf: '2099-01-03' });
      assert.equal(activated.status, 'ACTIVATION_RECORDED');
      assert.equal(activated.activationTiming.localDate, '2099-01-02');
      await assert.rejects(getRegulatoryChange(db, other, registered.id, beforeRevision), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
      await assert.rejects(getRegulatoryChange(db, reviewer, registered.id, { asOf: '2000-01-01' }), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
      await assert.rejects(getRegulatoryChange(null, reviewer, registered.id, { asOf: '2099-02-30' }), { code: 'INVALID_REGULATORY_DOSSIER_CUTOFF' });
    } finally {
      for (const row of timeline.slice(boundary)) {
        await db.query('UPDATE erp_regulatory_change_event SET occurred_at = $1 WHERE id = $2', [row.occurred_at, row.id]);
      }
    }
  });

  await t.test('fila ordena vigências no fuso da filial e usa evidências do ciclo atual', async () => {
    await assert.rejects(listRegulatoryDeadlines(db, { ...analyst, role: 'controller' }), { code: 'REGULATORY_ACCESS_DENIED' });
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { days: 181 }), { code: 'INVALID_REGULATORY_DEADLINE_HORIZON' });
    const baseline = await listRegulatoryDeadlines(db, analyst, { days: '2' });
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.timeZone, 'America/Sao_Paulo');
    const date = offset => new Date(Date.parse(`${baseline.asOf}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
    const past = await create(analyst, { ...entry, effectiveDate: date(-2) });
    const today = await create(analyst, { ...entry, effectiveDate: date(0) });
    const future = await create(analyst, { ...entry, effectiveDate: date(2) });
    await create(analyst, { ...entry, effectiveDate: date(3) });
    await create(other, { ...entry, effectiveDate: date(-3) });
    await create(external, { ...entry, effectiveDate: date(-4) });
    const transition = (actor, action, evidenceReference) => transaction(db, client =>
      actOnRegulatoryChange(client, actor, today.id, action, { reason: 'Conferir fila de vigências', evidenceReference }));
    await transition(analyst, 'prepare', 'PREP-A');
    await transition(analyst, 'simulate', 'SIM-A');
    await transition(analyst, 'submit');
    const before = await listRegulatoryDeadlines(db, reviewer, { days: 2 });
    assert.equal(before.through, date(2));
    assert.deepEqual(before.changes.map(row => [row.id, row.deadlineStatus, row.daysUntilEffective]), [
      [past.id, 'OVERDUE', -2], [today.id, 'DUE_TODAY', 0], [future.id, 'UPCOMING', 2],
    ]);
    assert.deepEqual(before.changes[1].evidence, { preparation: 'PREP-A', simulation: 'SIM-A' });
    const withEvidence = await exportRegulatoryDeadlines(db, reviewer, { days: '2', jurisdiction: ' br-sp ' });
    assert.deepEqual(JSON.parse(JSON.stringify(withEvidence)), JSON.parse(JSON.stringify({
      schemaVersion: 1, ...before, filters: { days: 2, jurisdiction: 'BR-SP' },
    })));
    await transition(reviewer, 'request_changes');
    await transition(analyst, 'prepare', 'PREP-B');
    const revisedWorklist = await listRegulatoryDeadlines(db, analyst, { days: 2 });
    assert.deepEqual(revisedWorklist.changes[1].evidence, { preparation: 'PREP-B', simulation: null });
    const federal = await create(analyst, { ...entry, jurisdiction: 'BR', effectiveDate: date(0) });
    await create(other, { ...entry, jurisdiction: 'BR', effectiveDate: date(-5) });
    await create(external, { ...entry, jurisdiction: 'BR', effectiveDate: date(-6) });
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { jurisdiction: 'BR_*' }), { code: 'INVALID_REGULATORY_JURISDICTION' });
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { jurisdiction: ['BR', 'BR-SP'] }), { code: 'INVALID_REGULATORY_INPUT' });
    const filtered = await listRegulatoryDeadlines(db, analyst, { days: 2, jurisdiction: ' br ' });
    assert.equal(filtered.through, date(2));
    assert.deepEqual(filtered.changes.map(row => row.id), [federal.id]);
    assert.deepEqual((await listRegulatoryDeadlines(db, analyst, { days: 2, jurisdiction: 'PT' })).changes, []);

    await db.query(`INSERT INTO erp_regulatory_change (id, company_id, branch_id, title, jurisdiction, effective_date,
      source_url, impact, status, created_by)
      SELECT gen_random_uuid(), 'co', 'main', 'Registro de teste', 'BR-SP', $1,
        'https://example.invalid/norma', 'Impacto de teste', 'DRAFT', 'analyst' FROM generate_series(1, 101)`, [date(-8)]);
    const unfiltered = await exportRegulatoryDeadlines(db, analyst, { days: 2 });
    assert.equal(unfiltered.truncated, true);
    assert.equal(unfiltered.changes.length, 100);
    assert.deepEqual(unfiltered.filters, { days: 2, jurisdiction: null });
    assert.equal(unfiltered.summary.total, '105');
    assert.deepEqual(unfiltered.summary.groups.find(group => group.status === 'DRAFT' && group.deadlineStatus === 'OVERDUE'),
      { status: 'DRAFT', deadlineStatus: 'OVERDUE', total: '102' });
    const continuation = { days: 2, limit: '2', cursor: unfiltered.nextCursor };
    assert.equal(continuation.cursor, `${date(-8)}|${unfiltered.changes.at(-1).id}`);
    const second = await listRegulatoryDeadlines(db, analyst, continuation);
    assert.deepEqual(second.changes.map(row => row.daysUntilEffective), [-8, -2]);
    assert.equal(second.changes[1].id, past.id);
    assert.ok(second.changes.every(row => unfiltered.changes.every(first => first.id !== row.id)));
    assert.deepEqual(second.summary, unfiltered.summary);
    const overdueSelection = { days: 2, jurisdiction: 'BR-SP', overdueFrom: '8', overdueTo: '8', limit: '2' };
    const overduePage = await exportRegulatoryDeadlines(db, analyst, overdueSelection);
    assert.deepEqual(overduePage.filters, { days: 2, jurisdiction: 'BR-SP', overdueFrom: 8, overdueTo: 8, limit: 2 });
    assert.deepEqual(overduePage.changes.map(row => row.daysUntilEffective), [-8, -8]);
    assert.deepEqual(overduePage.summary, { total: '101', groups: [{ status: 'DRAFT', deadlineStatus: 'OVERDUE', total: '101' }] });
    const nextOverduePage = await listRegulatoryDeadlines(db, analyst, { ...overdueSelection, cursor: overduePage.nextCursor });
    assert.deepEqual(nextOverduePage.summary, overduePage.summary);
    assert.ok(nextOverduePage.changes.every(row => overduePage.changes.every(first => first.id !== row.id)));
    const effectiveSelection = { days: 2, effectiveFrom: date(-8), effectiveTo: date(-8), title: ' REGISTRO DE TESTE ', limit: 2 };
    const effectivePage = await exportRegulatoryDeadlines(db, analyst, effectiveSelection);
    assert.deepEqual(effectivePage.summary, overduePage.summary);
    assert.equal(effectivePage.filters.title, 'REGISTRO DE TESTE');
    assert.equal(effectivePage.filters.effectiveFrom, date(-8));
    assert.ok(effectivePage.changes.every(row => row.effectiveDate === date(-8)));
    const effectiveNext = await listRegulatoryDeadlines(db, analyst, { ...effectiveSelection, cursor: effectivePage.nextCursor });
    assert.deepEqual(effectiveNext.summary, effectivePage.summary);
    assert.equal((await listRegulatoryDeadlines(db, analyst, { ...effectiveSelection, title: '%' })).summary.total, '0');
    await assert.rejects(listRegulatoryDeadlines(null, analyst, { effectiveFrom: date(1), effectiveTo: date(0) }),
      { code: 'INVALID_REGULATORY_EFFECTIVE_WINDOW' });
    const recentOverdue = await listRegulatoryDeadlines(db, analyst, { days: 2, overdueTo: 2 });
    assert.deepEqual(recentOverdue.changes.map(row => row.id), [past.id]);
    const oldestOverdue = await listRegulatoryDeadlines(db, analyst, { days: 2, overdueFrom: '8' });
    assert.equal(oldestOverdue.summary.total, '101');
    assert.equal((await listRegulatoryDeadlines(db, analyst, { ...overdueSelection, deadlineStatus: 'UPCOMING' })).summary.total, '0');
    for (const invalid of [{ overdueFrom: '0' }, { overdueFrom: '1.5' }, { overdueFrom: ['1', '2'] }, { overdueFrom: 5, overdueTo: 2 }]) {
      await assert.rejects(listRegulatoryDeadlines(null, analyst, invalid), { code: 'INVALID_REGULATORY_OVERDUE_RANGE' });
    }
    assert.deepEqual(await exportRegulatoryDeadlines(db, analyst, continuation), {
      schemaVersion: 1, ...second, filters: { days: 2, jurisdiction: null, limit: 2, cursor: continuation.cursor },
    });
    const last = await listRegulatoryDeadlines(db, analyst, { days: 2, cursor: second.nextCursor });
    assert.deepEqual(new Set(last.changes.map(row => row.id)), new Set([today.id, federal.id, future.id]));
    assert.equal(last.nextCursor, null);
    assert.equal(last.truncated, false);
    assert.deepEqual(last.summary, unfiltered.summary);
    await assert.rejects(listRegulatoryDeadlines(db, other, continuation), { code: 'INVALID_REGULATORY_DEADLINE_CURSOR' });
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { ...continuation, jurisdiction: 'BR' }),
      { code: 'INVALID_REGULATORY_DEADLINE_CURSOR' });
    await assert.rejects(listRegulatoryDeadlines(null, analyst, { cursor: 'inválido' }), { code: 'INVALID_REGULATORY_DEADLINE_CURSOR' });
    await assert.rejects(listRegulatoryDeadlines(null, analyst, { limit: '101' }), { code: 'INVALID_REGULATORY_DEADLINE_LIMIT' });
    const filteredAfterLimit = await listRegulatoryDeadlines(db, analyst, { days: 2, jurisdiction: 'BR' });
    assert.equal(filteredAfterLimit.truncated, false);
    assert.deepEqual(filteredAfterLimit.changes.map(row => row.id), [federal.id]);
    assert.deepEqual(await exportRegulatoryDeadlines(db, analyst, { days: 2, jurisdiction: 'BR' }), {
      schemaVersion: 1, ...filteredAfterLimit, filters: { days: 2, jurisdiction: 'BR' },
    });
    const selected = { days: 2, jurisdiction: 'BR-SP', status: 'PREPARED', deadlineStatus: 'DUE_TODAY' };
    const selectedQueue = await listRegulatoryDeadlines(db, analyst, selected);
    assert.equal(selectedQueue.truncated, false);
    assert.deepEqual(selectedQueue.changes.map(row => row.id), [today.id]);
    assert.deepEqual(await exportRegulatoryDeadlines(db, analyst, selected), { schemaVersion: 1, ...selectedQueue, filters: selected });
    const awaitingSimulation = { ...selected, evidenceStatus: 'SIMULATION_MISSING' };
    const simulationQueue = await listRegulatoryDeadlines(db, analyst, awaitingSimulation);
    assert.deepEqual(simulationQueue.changes.map(row => [row.id, row.evidenceStatus]), [[today.id, 'SIMULATION_MISSING']]);
    assert.deepEqual(await exportRegulatoryDeadlines(db, analyst, awaitingSimulation),
      { schemaVersion: 1, ...simulationQueue, filters: awaitingSimulation });
    const withoutPreparation = { days: 2, jurisdiction: 'BR-SP', evidenceStatus: 'PREPARATION_MISSING', limit: '1' };
    const missingFirst = await listRegulatoryDeadlines(db, analyst, withoutPreparation);
    assert.equal(missingFirst.summary.total, '103');
    assert.equal(missingFirst.changes[0].evidenceStatus, 'PREPARATION_MISSING');
    assert.deepEqual((await listRegulatoryDeadlines(db, analyst, { ...withoutPreparation, cursor: missingFirst.nextCursor })).summary, missingFirst.summary);
    assert.equal((await listRegulatoryDeadlines(db, analyst, { ...selected, evidenceStatus: 'COMPLETE' })).summary.total, '0');
    await assert.rejects(listRegulatoryDeadlines(null, analyst, { evidenceStatus: 'UNKNOWN' }), { code: 'INVALID_REGULATORY_DEADLINE_EVIDENCE_STATUS' });
    assert.deepEqual((await listRegulatoryDeadlines(db, analyst, { ...selected, deadlineStatus: 'UPCOMING' })).changes, []);
    assert.deepEqual((await listRegulatoryDeadlines(db, other, selected)).changes, []);
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { status: 'ACTIVATION_RECORDED' }), { code: 'INVALID_REGULATORY_STATUS' });
    await assert.rejects(listRegulatoryDeadlines(db, analyst, { deadlineStatus: 'EXPIRED' }), { code: 'INVALID_REGULATORY_DEADLINE_STATUS' });
    assert.deepEqual((await exportRegulatoryDeadlines(db, other, { days: 2, jurisdiction: 'BR-SP' })).changes.map(row => row.daysUntilEffective), [-3]);
    await assert.rejects(exportRegulatoryDeadlines(db, { ...analyst, role: 'controller' }), { code: 'REGULATORY_ACCESS_DENIED' });
    const draftSelection = { days: 2, jurisdiction: 'BR-SP', status: 'DRAFT', limit: 1 };
    const firstDraft = await listRegulatoryDeadlines(db, analyst, draftSelection);
    const promoted = firstDraft.changes[0].id;
    await transaction(db, client => actOnRegulatoryChange(client, analyst, promoted, 'prepare',
      { reason: 'Preparar mudança da página anterior', evidenceReference: 'PREP-PAGE' }));
    const nextDraft = await listRegulatoryDeadlines(db, analyst, { ...draftSelection, cursor: firstDraft.nextCursor });
    assert.equal(nextDraft.summary.total, String(BigInt(firstDraft.summary.total) - 1n));
    assert.equal(nextDraft.changes.length, 1);
    assert.notEqual(nextDraft.changes[0].id, promoted);
  });

  await t.test('lista mudanças por situação antes do limite e preserva o escopo', async () => {
    assert.equal((await listRegulatoryChanges(db, reviewer)).length, 100);
    assert.ok(!(await listRegulatoryChanges(db, reviewer)).some(change => change.id === registered.id));
    const activation = { status: 'ACTIVATION_RECORDED' };
    assert.deepEqual((await listRegulatoryChanges(db, reviewer, activation)).map(({ id, status }) => [id, status]),
      [[registered.id, 'ACTIVATION_RECORDED']]);
    assert.deepEqual(await listRegulatoryChanges(db, other, activation), []);
    assert.deepEqual(await listRegulatoryChanges(db, external, activation), []);
    await assert.rejects(listRegulatoryChanges(db, analyst, { status: '' }), { code: 'INVALID_REGULATORY_STATUS' });
    await assert.rejects(listRegulatoryChanges(db, { ...analyst, role: 'controller' }, activation), { code: 'REGULATORY_ACCESS_DENIED' });
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, activation), {
      schemaVersion: 1, filters: activation, changes: await listRegulatoryChanges(db, reviewer, activation), truncated: false,
    });
    const recorded = await getRegulatoryChange(db, reviewer, registered.id);
    const window = { ...activation, jurisdiction: recorded.jurisdiction.toLowerCase(), effectiveFrom: recorded.effectiveDate,
      effectiveTo: recorded.effectiveDate };
    const selected = await listRegulatoryChanges(db, reviewer, window);
    assert.deepEqual(selected.map(row => row.id), [registered.id]);
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, window), {
      schemaVersion: 1, filters: { ...window, jurisdiction: recorded.jurisdiction }, changes: selected, truncated: false,
    });
    assert.deepEqual(await listRegulatoryChanges(db, reviewer, { ...window, jurisdiction: 'PT' }), []);
    assert.deepEqual(await listRegulatoryChanges(db, other, window), []);
    await assert.rejects(listRegulatoryChanges(null, reviewer, { effectiveFrom: '2027-01-02', effectiveTo: '2027-01-01' }),
      { code: 'INVALID_REGULATORY_EFFECTIVE_WINDOW' });
    assert.deepEqual(await exportRegulatoryChangeDossier(db, reviewer, registered.id), { schemaVersion: 1, change: recorded });
    await assert.rejects(exportRegulatoryChangeDossier(db, other, registered.id), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer), {
      schemaVersion: 1, filters: { status: null }, changes: await listRegulatoryChanges(db, reviewer), truncated: true,
    });
    assert.deepEqual((await exportRegulatoryRegistry(db, other, activation)).changes, []);
    assert.deepEqual((await exportRegulatoryRegistry(db, external, activation)).changes, []);
    await assert.rejects(exportRegulatoryRegistry(db, analyst, { status: '' }), { code: 'INVALID_REGULATORY_STATUS' });
    await assert.rejects(exportRegulatoryRegistry(db, { ...analyst, role: 'controller' }, activation), { code: 'REGULATORY_ACCESS_DENIED' });
  });

  await t.test('compara o registro de ativação e a vigência pelo dia local da filial', async () => {
    const activation = (await getRegulatoryChange(db, reviewer, registered.id)).history.at(-1);
    try {
      for (const [timestamp, localDate, daysFromEffective] of [
        ['2027-03-01T02:59:59Z', '2027-02-28', -1],
        ['2027-03-01T03:00:00Z', '2027-03-01', 0],
        ['2027-03-03T02:59:59Z', '2027-03-02', 1],
      ]) {
        await db.query("UPDATE erp_regulatory_change_event SET occurred_at = $1 WHERE change_id = $2 AND action = 'record_activation'",
          [timestamp, registered.id]);
        const dossier = await exportRegulatoryChangeDossier(db, reviewer, registered.id);
        assert.deepEqual(dossier.change.activationTiming, { localDate, timeZone: 'America/Sao_Paulo', daysFromEffective });
      }
    } finally {
      await db.query("UPDATE erp_regulatory_change_event SET occurred_at = $1 WHERE change_id = $2 AND action = 'record_activation'",
        [activation.occurredAt, registered.id]);
    }
  });

  await t.test('busca referências do histórico e pagina o registro sem perder precisão do cursor', async () => {
    const selection = { status: 'ACTIVATION_RECORDED', evidenceReference: ' sim-01 ', limit: '1' };
    const historicalEvidence = await listRegulatoryChangeRegistry(db, reviewer, selection);
    assert.equal(historicalEvidence.filteredCount, '1');
    assert.deepEqual(historicalEvidence.changes.map(change => change.id), [registered.id]);
    assert.equal(historicalEvidence.nextCursor, null);
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, selection), {
      schemaVersion: 1, filters: { ...selection, evidenceReference: 'sim-01', limit: 1 }, ...historicalEvidence,
    });
    for (const actor of [other, external]) {
      assert.equal((await listRegulatoryChangeRegistry(db, actor, selection)).filteredCount, '0');
    }
    assert.equal((await listRegulatoryChangeRegistry(db, reviewer, { limit: 1, evidenceReference: '%' })).filteredCount, '0');
    await assert.rejects(listRegulatoryChangeRegistry(db, reviewer, { limit: 101 }), { code: 'INVALID_REGULATORY_REGISTRY_LIMIT' });
    await assert.rejects(listRegulatoryChangeRegistry(db, reviewer, { cursor: 'inválido' }), { code: 'INVALID_REGULATORY_REGISTRY_CURSOR' });

    const firstChange = await create(analyst);
    const secondChange = await create(analyst);
    await db.query(`UPDATE erp_regulatory_change SET updated_at = CASE WHEN id = $1
      THEN '2099-01-01T00:00:00.000002Z'::timestamptz ELSE '2099-01-01T00:00:00.000001Z'::timestamptz END
      WHERE id IN ($1, $2)`, [firstChange.id, secondChange.id]);
    const firstPage = await listRegulatoryChangeRegistry(db, reviewer, { limit: 1 });
    assert.deepEqual(firstPage.changes.map(change => change.id), [firstChange.id]);
    assert.equal(firstPage.nextCursor, `2099-01-01T00:00:00.000002Z|${firstChange.id}`);
    const nextPage = await listRegulatoryChangeRegistry(db, reviewer, { limit: 1, cursor: firstPage.nextCursor });
    assert.deepEqual(nextPage.changes.map(change => change.id), [secondChange.id]);
    assert.equal(nextPage.filteredCount, firstPage.filteredCount);
    const largePage = await listRegulatoryChangeRegistry(db, reviewer, { limit: 100 });
    const remainder = await listRegulatoryChangeRegistry(db, reviewer, { limit: 100, cursor: largePage.nextCursor });
    assert.ok(remainder.changes.some(change => change.id === registered.id));
    assert.ok(remainder.changes.every(change => !largePage.changes.some(previous => previous.id === change.id)));
  });

  await t.test('filtra pelo último parecer registrado em UTC e mantém o total antes da página', async () => {
    const makeReturned = async actor => {
      const change = await create(actor);
      for (const [action, evidenceReference] of [['prepare', 'PREP-INTERVALO'], ['simulate', 'SIM-INTERVALO'], ['submit']]) {
        await transaction(db, client => actOnRegulatoryChange(client, actor, change.id, action,
          { reason: 'Preparar parecer no intervalo', evidenceReference }));
      }
      await transaction(db, client => actOnRegulatoryChange(client, { ...actor, id: 'reviewer', role: 'regulatory_reviewer' },
        change.id, 'request_changes', { reason: 'Conferir o recorte' }));
      return change.id;
    };
    const returnedId = await makeReturned(analyst);
    const otherId = await makeReturned(other);
    await db.query(`UPDATE erp_regulatory_change_event SET occurred_at = CASE
      WHEN change_id = $1 AND action = 'request_changes' THEN '2080-02-28T23:59:59.999999Z'::timestamptz
      WHEN change_id = $1 THEN '2080-02-29T23:59:59.999999Z'::timestamptz
      ELSE '2080-02-29T00:00:00.000000Z'::timestamptz END
      WHERE change_id IN ($1, $2, $3) AND action IN ('approve', 'request_changes')`, [registered.id, returnedId, otherId]);

    const filters = { jurisdiction: 'BR-SP', decidedFrom: '2080-02-29', decidedTo: '2080-02-29', limit: 1, summary: '1' };
    const page = await listRegulatoryChangeRegistry(db, reviewer, filters);
    assert.equal(page.filteredCount, '2');
    assert.deepEqual(page.summary, { total: '2', groups: [
      { jurisdiction: 'BR-SP', status: 'ACTIVATION_RECORDED', total: '1' },
      { jurisdiction: 'BR-SP', status: 'DRAFT', total: '1' },
    ] });
    assert.ok(page.nextCursor);
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, filters), { schemaVersion: 1, filters: { status: null, ...filters }, ...page });
    const next = await listRegulatoryChangeRegistry(db, reviewer, { ...filters, cursor: page.nextCursor });
    assert.equal(next.filteredCount, page.filteredCount);
    assert.deepEqual(next.summary, page.summary);
    assert.equal(next.nextCursor, null);
    assert.deepEqual([...page.changes, ...next.changes].map(row => row.id).sort(), [registered.id, returnedId].sort());
    assert.deepEqual((await listRegulatoryChanges(db, other, filters)).map(row => row.id), [otherId]);
    assert.deepEqual(await listRegulatoryChanges(db, external, filters), []);
    assert.deepEqual((await listRegulatoryChangeRegistry(db, external, filters)).summary, { total: '0', groups: [] });
    const approvedFilters = { ...filters, reviewOutcome: 'APPROVED' };
    const approvedPage = await listRegulatoryChangeRegistry(db, reviewer, approvedFilters);
    assert.equal(approvedPage.filteredCount, '1');
    assert.deepEqual(approvedPage.changes.map(row => [row.id, row.status, row.latestReview]), [
      [registered.id, 'ACTIVATION_RECORDED', { outcome: 'APPROVED', occurredAt: new Date('2080-02-29T23:59:59.999Z') }],
    ]);
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, approvedFilters), {
      schemaVersion: 1, filters: { status: null, ...approvedFilters }, ...approvedPage,
    });
    const returnedFilters = { ...filters, reviewOutcome: 'CHANGES_REQUESTED' };
    assert.deepEqual((await listRegulatoryChanges(db, reviewer, returnedFilters)).map(row => [row.id, row.status, row.latestReview.outcome]),
      [[returnedId, 'DRAFT', 'CHANGES_REQUESTED']]);
    assert.deepEqual((await listRegulatoryChanges(db, other, returnedFilters)).map(row => row.id), [otherId]);
    const undecided = await listRegulatoryChanges(db, reviewer, { reviewOutcome: 'NO_DECISION', limit: 1 });
    assert.equal(undecided.length, 1);
    assert.equal(undecided[0].latestReview, null);
    assert.deepEqual(await listRegulatoryChanges(db, reviewer, { ...filters, reviewOutcome: 'NO_DECISION' }), []);
    await assert.rejects(listRegulatoryChangeRegistry(null, reviewer, { reviewOutcome: 'UNKNOWN' }), { code: 'INVALID_REGULATORY_REVIEW_OUTCOME' });
    await assert.rejects(listRegulatoryChangeRegistry(null, reviewer, { summary: '0' }), { code: 'INVALID_REGULATORY_REGISTRY_SUMMARY' });
    const earlier = await listRegulatoryChanges(db, reviewer, { jurisdiction: 'BR-SP', decidedTo: '2080-02-28' });
    assert.ok(!earlier.some(row => [registered.id, returnedId].includes(row.id)));
    assert.deepEqual(await listRegulatoryChanges(db, reviewer, { decidedFrom: '2080-03-01' }), []);
    for (const selection of [{ decidedTo: '2081-02-29' }, { decidedFrom: '2080-02-29', decidedTo: '2080-02-28' }]) {
      await assert.rejects(listRegulatoryChanges(null, reviewer, selection), { code: 'INVALID_REGULATORY_DECIDED_WINDOW' });
    }
  });

  await t.test('compara somente a devolução mais recente e a diferença líquida dos campos', async () => {
    const { id } = await create(analyst);
    const advance = (actor, action, payload = {}) => transaction(db, client =>
      actOnRegulatoryChange(client, actor, id, action, { reason: 'Conferência do ciclo', ...payload }));
    for (const cycle of [1, 2]) {
      await advance(analyst, 'prepare', { evidenceReference: `PREP-${cycle}` });
      await advance(analyst, 'simulate', { evidenceReference: `SIM-${cycle}` });
      await advance(analyst, 'submit');
      await advance(reviewer, 'request_changes');
    }
    await advance(analyst, 'revise', { title: 'Título intermediário', effectiveDate: '2027-03-15' });
    await advance(analyst, 'revise', { title: entry.title });
    const report = await compareRegulatoryReviewCycles(db, reviewer, id);
    assert.equal(report.returnedCycle.number, 2);
    assert.equal(report.returnedCycle.preparation.evidenceReference, 'PREP-2');
    assert.equal(report.currentCycle.number, 3);
    assert.equal(report.currentCycle.preparation, null);
    assert.deepEqual(report.changes, [{ field: 'effectiveDate', before: entry.effectiveDate, after: '2027-03-15' }]);
  });

  await t.test('mede os intervalos fechados do ciclo atual e do ciclo devolvido', async () => {
    await db.query("UPDATE erp_regulatory_change SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1", [registered.id]);
    await db.query(`WITH ordered AS (
      SELECT id, row_number() OVER (ORDER BY id)::int AS position
      FROM erp_regulatory_change_event WHERE change_id = $1
    ) UPDATE erp_regulatory_change_event event SET occurred_at = '2026-01-01T00:00:00Z'::timestamptz
      + ($2::int[])[ordered.position] * interval '1 minute'
    FROM ordered WHERE event.id = ordered.id`, [registered.id, [0, 5, 17, 22, 42, 43, 50, 55, 65, 80, 91]]);
    const report = await compareRegulatoryReviewCycles(db, reviewer, registered.id, { includeTiming: '1' });
    assert.deepEqual(report.timing, {
      current: { openingToPreparationMinutes: 8, preparationToSimulationMinutes: 5, simulationToSubmissionMinutes: 10,
        submissionToDecisionMinutes: 15, approvalToActivationMinutes: 11 },
      returned: { openingToPreparationMinutes: 5, preparationToSimulationMinutes: 12, simulationToSubmissionMinutes: 5,
        submissionToDecisionMinutes: 20, approvalToActivationMinutes: null },
    });
    assert.equal((await compareRegulatoryReviewCycles(db, reviewer, registered.id)).timing, undefined);
    await assert.rejects(compareRegulatoryReviewCycles(db, other, registered.id, { includeTiming: '1' }), { code: 'REGULATORY_CHANGE_NOT_FOUND' });
    await assert.rejects(compareRegulatoryReviewCycles(db, reviewer, registered.id, { includeTiming: '0' }), { code: 'INVALID_REGULATORY_REVIEW_TIMING' });
  });

  await t.test('busca título literal antes do resumo e do cursor', async () => {
    const first = await create(analyst, { ...entry, title: 'Indicador 5% de teste' });
    const second = await create(analyst, { ...entry, title: 'Outro indicador 5% interno' });
    await create(analyst, { ...entry, title: 'Indicador 50 de teste' });
    const selection = { title: '  INDICADOR 5%  ', limit: 1, summary: '1' };
    const page = await listRegulatoryChangeRegistry(db, reviewer, selection);
    const next = await listRegulatoryChangeRegistry(db, reviewer, { ...selection, cursor: page.nextCursor });
    assert.equal(page.filteredCount, '2');
    assert.deepEqual(page.summary, { total: '2', groups: [{ jurisdiction: 'BR-SP', status: 'DRAFT', total: '2' }] });
    assert.deepEqual(next.summary, page.summary);
    assert.deepEqual([...page.changes, ...next.changes].map(change => change.id).sort(), [first.id, second.id].sort());
    assert.deepEqual(await exportRegulatoryRegistry(db, reviewer, selection),
      { schemaVersion: 1, filters: { status: null, ...selection, title: 'INDICADOR 5%' }, ...page });
    assert.equal((await listRegulatoryChangeRegistry(db, other, selection)).filteredCount, '0');
    await assert.rejects(listRegulatoryChangeRegistry(null, reviewer, { title: '\0' }), { code: 'INVALID_REGULATORY_INPUT' });
  });
});
