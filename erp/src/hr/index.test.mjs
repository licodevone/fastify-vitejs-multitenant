import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { changeHrAssignment, compareHrStaffing, createHrCollaborator, createHrPosition, createHrTeam, exportHrCollaborator, exportHrPositions, exportHrStaffingSummary, getHrStaffingSummary,
  listHrPositions, listHrRegistry, listHrStaffingHistory, listHrStaffingMovements } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('RH isola filial e permissões e preserva lotações sob transferência concorrente', { skip: !url }, async t => {
  const schema = `erp_hr_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './016-hr-registry.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'hr_manager' };
  const reader = { ...manager, id: 'reader', role: 'hr_reader' };
  const external = { ...manager, companyId: 'other' };
  const remote = { ...manager, branchId: 'other' };
  const team = (actor, name) => transaction(db, client => createHrTeam(client, actor, { name }));
  const position = (actor, teamId, title, supervisorPositionId) => transaction(db, client =>
    createHrPosition(client, actor, { teamId, title, ...(supervisorPositionId ? { supervisorPositionId } : {}) }));
  const create = (actor, payload) => transaction(db, client => createHrCollaborator(client, actor, payload));
  const change = (actor, personId, action, payload) => transaction(db, client =>
    changeHrAssignment(client, actor, personId, action, payload));

  await assert.rejects(team(reader, 'Operação'), { code: 'HR_ACCESS_DENIED' });
  await assert.rejects(listHrRegistry(db, { ...manager, role: 'controller' }), { code: 'HR_ACCESS_DENIED' });
  const operations = await team(manager, 'Operação');
  await assert.rejects(team(manager, 'operação'), { code: 'HR_TEAM_DUPLICATE' });
  const remoteTeam = await team(remote, 'Operação');
  const lead = await position(manager, operations.id, 'Líder');
  await assert.rejects(position(remote, remoteTeam.id, 'Auxiliar', lead.id), { code: 'HR_ORGANIZATION_NOT_FOUND' });
  const assistant = await position(manager, operations.id, 'Auxiliar', lead.id);
  const otherPosition = await position(manager, operations.id, 'Analista', lead.id);
  const payload = { code: 'OP-1', name: 'Colaboradora Teste', positionId: assistant.id, startsOn: '2000-01-01' };
  await assert.rejects(create(manager, { ...payload, privateData: 'campo fora do escopo' }), { code: 'HR_UNSUPPORTED_FIELDS' });
  await assert.rejects(create(remote, payload), { code: 'HR_POSITION_NOT_FOUND' });
  const person = await create(manager, payload);
  await assert.rejects(create(manager, payload), { code: 'HR_COLLABORATOR_DUPLICATE' });
  assert.equal(person.assignments[0].status, 'ACTIVE');
  assert.deepEqual((await listHrRegistry(db, external)).collaborators, []);
  assert.deepEqual((await listHrRegistry(db, remote)).collaborators, []);
  const transfer = { positionId: otherPosition.id, effectiveOn: '2000-03-01', reason: 'Mudança de equipe' };
  await assert.rejects(change(reader, person.id, 'transfer', transfer), { code: 'HR_ACCESS_DENIED' });
  await assert.rejects(change(manager, person.id, 'transfer', { ...transfer, effectiveOn: '2000-01-01' }),
    { code: 'HR_ASSIGNMENT_DATE_ORDER' });
  const attempts = await Promise.allSettled([1, 2].map(() => change(manager, person.id, 'transfer', transfer)));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const moved = attempts.find(result => result.status === 'fulfilled').value;
  assert.deepEqual(moved.assignments.map(record => record.status), ['ACTIVE', 'ENDED']);
  assert.equal(moved.assignments[1].endsOn, moved.assignments[0].startsOn);
  assert.equal(moved.assignments[1].endReason, transfer.reason);
  const ended = await change(manager, person.id, 'end', { effectiveOn: '2000-07-01', reason: 'Fim da lotação' });
  assert.equal(ended.assignments[0].status, 'ENDED');
  const movementWindow = { from: '2000-01-01', to: '2000-07-01' };
  const history = await listHrStaffingMovements(db, reader, movementWindow);
  assert.deepEqual(history.totals, { starts: '1', ends: '1', transfersIn: '0', transfersOut: '0', internalTransfers: '1' });
  assert.deepEqual(history.teams, [{ teamId: operations.id, name: operations.name, ...history.totals }]);
  assert.ok(!JSON.stringify(history).includes(person.id));
  const monthlyHistory = await listHrStaffingMovements(db, reader, { ...movementWindow, teamId: operations.id, monthly: '1' });
  assert.deepEqual(monthlyHistory.totals, history.totals);
  assert.deepEqual(monthlyHistory.teams, history.teams);
  assert.deepEqual(monthlyHistory.months.map(row => [row.month, row.starts, row.internalTransfers, row.ends]), [
    ['2000-01', '1', '0', '0'], ['2000-03', '0', '1', '0'], ['2000-07', '0', '0', '1'],
  ]);
  assert.ok(!JSON.stringify(monthlyHistory).includes(person.id));
  const internalRoute = { originTeamId: operations.id, originName: operations.name,
    destinationTeamId: operations.id, destinationName: operations.name, count: '1' };
  const historyWithRoutes = await listHrStaffingMovements(db, reader, { ...movementWindow, transferRoutes: '1' });
  assert.deepEqual(historyWithRoutes, { ...history, filters: { ...history.filters, transferRoutes: '1' }, routes: [internalRoute] });
  assert.deepEqual((await listHrStaffingMovements(db, remote, { ...movementWindow, transferRoutes: '1' })).routes, []);
  await assert.rejects(listHrStaffingMovements(null, reader, { ...movementWindow, transferRoutes: '0' }), { code: 'INVALID_HR_TRANSFER_ROUTES' });
  const comparisonDates = { from: '2000-02-29', to: '2000-03-01' };
  const comparisonSelection = { ...comparisonDates, teamId: operations.id.toUpperCase() };
  const comparison = await compareHrStaffing(db, reader, comparisonSelection);
  assert.deepEqual(comparison.filters, { ...comparisonDates, teamId: operations.id });
  assert.deepEqual(comparison.totals, { positionCount: '3', assignedBefore: '1', assignedAfter: '1', gainedAssignments: '1',
    lostAssignments: '1', increasedAssignments: '0', decreasedAssignments: '0', unchangedCount: '1' });
  assert.deepEqual(comparison.teams, [{ teamId: operations.id, name: operations.name, ...comparison.totals }]);
  assert.doesNotMatch(JSON.stringify(comparison), new RegExp(`${person.id}|OP-1|Colaboradora Teste|${assistant.id}`));
  await assert.rejects(compareHrStaffing(db, remote, comparisonSelection), { code: 'HR_STAFFING_TEAM_NOT_FOUND' });
  await assert.rejects(compareHrStaffing(null, reader, { from: comparisonDates.to, to: comparisonDates.from }), { code: 'INVALID_HR_STAFFING_COMPARISON_RANGE' });
  await assert.rejects(compareHrStaffing(null, reader, { ...comparisonDates, compareCollaborators: '0' }),
    { code: 'INVALID_HR_STAFFING_COLLABORATOR_COMPARISON' });
  await assert.rejects(compareHrStaffing(null, { ...reader, role: 'controller' }, comparisonDates), { code: 'HR_ACCESS_DENIED' });
  assert.deepEqual((await listHrStaffingMovements(db, remote, movementWindow)).teams, []);
  await assert.rejects(listHrStaffingMovements(null, { ...reader, role: 'controller' }, movementWindow), { code: 'HR_ACCESS_DENIED' });
  await assert.rejects(listHrStaffingMovements(null, reader, { from: movementWindow.to, to: movementWindow.from }), { code: 'INVALID_HR_MOVEMENT_RANGE' });
  await assert.rejects(change(manager, person.id, 'end', { effectiveOn: '2000-07-02', reason: 'Repetida' }), { code: 'HR_ASSIGNMENT_CLOSED' });
  const scheduled = await create(manager, { ...payload, code: 'OP-2', startsOn: '2999-01-01' });
  assert.equal(scheduled.assignments[0].status, 'SCHEDULED');
  const registry = await listHrRegistry(db, reader);
  assert.equal(registry.positions.find(row => row.id === assistant.id).supervisorPositionId, lead.id);
  assert.deepEqual(registry.collaborators.find(row => row.id === person.id), ended);
  await assert.rejects(exportHrCollaborator(db, remote, person.id), { code: 'HR_COLLABORATOR_NOT_FOUND' });
  await assert.rejects(exportHrCollaborator(db, external, person.id), { code: 'HR_COLLABORATOR_NOT_FOUND' });
  await assert.rejects(exportHrCollaborator(db, { ...reader, role: 'controller' }, person.id), { code: 'HR_ACCESS_DENIED' });
  assert.deepEqual(await exportHrCollaborator(db, reader, person.id), { schemaVersion: 1, asOf: registry.asOf, collaborator: ended });
  const found = await listHrRegistry(db, reader, { code: ' op-1 ', name: 'colaboradora' });
  assert.deepEqual(found, { ...registry, collaborators: [ended] });
  const atDate = { code: 'OP-1', assignmentStatus: 'ASSIGNED', teamId: operations.id, limit: '1' };
  const beforeTransfer = await listHrRegistry(db, reader, { ...atDate, asOf: '2000-02-29' });
  assert.equal(beforeTransfer.asOf, '2000-02-29');
  assert.equal(beforeTransfer.total, '1');
  assert.deepEqual(beforeTransfer.collaborators[0].assignments.map(row => [row.positionId, row.status]),
    [[otherPosition.id, 'SCHEDULED'], [assistant.id, 'ACTIVE']]);
  const onTransfer = await listHrRegistry(db, reader, { ...atDate, asOf: '2000-03-01' });
  assert.deepEqual(onTransfer.collaborators[0].assignments.map(row => [row.positionId, row.status]),
    [[otherPosition.id, 'ACTIVE'], [assistant.id, 'ENDED']]);
  const positionSelection = { ...atDate, positionId: assistant.id.toUpperCase() };
  assert.deepEqual(await listHrRegistry(db, reader, { ...positionSelection, asOf: beforeTransfer.asOf }), beforeTransfer);
  assert.equal((await listHrRegistry(db, reader, { ...positionSelection, asOf: onTransfer.asOf })).total, '0');
  assert.deepEqual(await listHrRegistry(db, reader, { ...positionSelection, asOf: onTransfer.asOf, positionId: otherPosition.id }), onTransfer);
  assert.equal((await listHrRegistry(db, remote, { ...positionSelection, asOf: beforeTransfer.asOf })).total, '0');
  await assert.rejects(listHrRegistry(null, reader, { positionId: 'posição inválida' }), { code: 'INVALID_HR_REGISTRY_POSITION' });
  assert.equal((await listHrRegistry(db, reader, { ...atDate, asOf: '2000-07-01' })).total, '0');
  assert.equal((await listHrRegistry(db, remote, { ...atDate, asOf: '2000-03-01' })).total, '0');
  assert.deepEqual(await exportHrCollaborator(db, reader, person.id, { asOf: beforeTransfer.asOf }),
    { schemaVersion: 1, asOf: beforeTransfer.asOf, collaborator: beforeTransfer.collaborators[0] });
  await assert.rejects(listHrRegistry(db, reader, { asOf: '2000-02-30' }), { code: 'INVALID_HR_DATE' });
  await assert.rejects(exportHrCollaborator(db, reader, person.id, { asOf: '' }), { code: 'INVALID_HR_DATE' });
  assert.deepEqual((await listHrRegistry(db, reader, { name: '%' })).collaborators, []);
  assert.deepEqual((await listHrRegistry(db, external, { code: 'OP-1' })).collaborators, []);
  await assert.rejects(listHrRegistry(db, reader, { code: 'OP 1' }), { code: 'INVALID_HR_CODE' });
  await assert.rejects(listHrRegistry(db, reader, { assignmentStatus: 'ACTIVE' }), { code: 'INVALID_HR_REGISTRY_ASSIGNMENT_STATUS' });
  await assert.rejects(listHrRegistry(db, reader, { teamId: `${operations.id}\n` }), { code: 'INVALID_HR_REGISTRY_TEAM' });

  const registryPageFilters = { name: 'COLABORADORA', assignmentStatus: 'UNASSIGNED', limit: '1' };
  const registryFirstPage = await listHrRegistry(db, reader, registryPageFilters);
  assert.deepEqual(registryFirstPage, { ...registry, collaborators: [ended], total: '2', nextCursor: person.id });
  const registryNextPage = await listHrRegistry(db, reader, { ...registryPageFilters, cursor: person.id.toUpperCase() });
  assert.deepEqual(registryNextPage, { ...registry, collaborators: [scheduled], total: '2', nextCursor: null });
  const registryEndPage = await listHrRegistry(db, reader, { ...registryPageFilters, cursor: scheduled.id });
  assert.deepEqual(registryEndPage, { ...registry, collaborators: [], total: '2', nextCursor: null });
  await assert.rejects(listHrRegistry(db, remote, { limit: 1, cursor: person.id }), { code: 'INVALID_HR_REGISTRY_CURSOR' });
  await assert.rejects(listHrRegistry(null, reader, { cursor: 'inválido' }), { code: 'INVALID_HR_REGISTRY_CURSOR' });
  await assert.rejects(listHrRegistry(null, reader, { limit: '101' }), { code: 'INVALID_HR_REGISTRY_LIMIT' });

  await t.test('resume posições por equipe e conta as atribuições vigentes mesmo com mais de um colaborador na posição', async () => {
    const counts = (positionCount, positionsWithAssignment, positionsWithoutAssignment, assignedCollaborators) => ({
      positionCount, positionsWithAssignment, positionsWithoutAssignment, assignedCollaborators,
    });
    const emptyTeam = await team(manager, 'Administração');
    await create(manager, { ...payload, code: 'OP-3', startsOn: registry.asOf });
    await create(manager, { ...payload, code: 'OP-4' });
    const ending = await create(manager, { ...payload, code: 'OP-5', positionId: lead.id });
    await change(manager, ending.id, 'end', { effectiveOn: registry.asOf, reason: 'Encerramento no dia da consulta' });
    const remotePosition = await position(remote, remoteTeam.id, 'Analista');
    await create(remote, { ...payload, positionId: remotePosition.id });
    const assigned = await listHrRegistry(db, reader, { assignmentStatus: 'ASSIGNED', teamId: operations.id.toUpperCase() });
    assert.deepEqual(assigned.collaborators.map(row => row.code), ['OP-3', 'OP-4']);
    assert.deepEqual(assigned.teams, (await listHrRegistry(db, reader)).teams);
    assert.deepEqual(assigned.positions, registry.positions);
    const unassigned = await listHrRegistry(db, reader, { assignmentStatus: 'UNASSIGNED', name: 'colaboradora' });
    assert.deepEqual(unassigned.collaborators.map(row => row.code), ['OP-1', 'OP-2', 'OP-5']);
    assert.deepEqual((await listHrRegistry(db, reader, { assignmentStatus: 'UNASSIGNED', teamId: operations.id })).collaborators, []);
    assert.deepEqual((await listHrRegistry(db, reader, { teamId: remoteTeam.id })).collaborators, []);
    assert.deepEqual((await listHrRegistry(db, external, { teamId: operations.id })).collaborators, []);
    await assert.rejects(listHrRegistry(db, { ...reader, role: 'controller' }, { teamId: operations.id }), { code: 'HR_ACCESS_DENIED' });
    await assert.rejects(getHrStaffingSummary(db, { ...manager, role: 'controller' }), { code: 'HR_ACCESS_DENIED' });
    await assert.rejects(getHrStaffingSummary(null, reader, { teamId: 'equipe-invalida' }), { code: 'INVALID_HR_STAFFING_TEAM' });
    const branchSummary = await getHrStaffingSummary(db, reader);
    assert.deepEqual(branchSummary, {
      asOf: registry.asOf,
      teams: [
        { teamId: emptyTeam.id, name: emptyTeam.name, ...counts(0, 0, 0, 0) },
        { teamId: operations.id, name: operations.name, ...counts(3, 1, 2, 2) },
      ],
      totals: counts(3, 1, 2, 2),
    });
    for (const row of branchSummary.teams) {
      const { teamId, name, ...totals } = row;
      assert.deepEqual(await getHrStaffingSummary(db, reader, { teamId: teamId.toUpperCase() }), {
        asOf: registry.asOf, teams: [row], totals,
      });
    }
    const emptySummary = { asOf: registry.asOf, teams: [], totals: counts(0, 0, 0, 0) };
    assert.deepEqual(await getHrStaffingSummary(db, reader, { teamId: remoteTeam.id }), emptySummary);
    assert.deepEqual(await getHrStaffingSummary(db, reader, { teamId: randomUUID() }), emptySummary);
    assert.deepEqual(await getHrStaffingSummary(db, external, { teamId: operations.id }), emptySummary);
    assert.deepEqual((await getHrStaffingSummary(db, remote)).totals, counts(1, 1, 0, 1));
    assert.deepEqual(await getHrStaffingSummary(db, external), emptySummary);
    const branchExport = await exportHrStaffingSummary(db, reader);
    assert.deepEqual(JSON.parse(JSON.stringify(branchExport)), { schemaVersion: 1, ...branchSummary, filters: { teamId: null } });
    assert.deepEqual(await exportHrStaffingSummary(db, reader, { teamId: operations.id.toUpperCase() }), {
      schemaVersion: 1, ...branchSummary, teams: [branchSummary.teams[1]], filters: { teamId: operations.id },
    });
    assert.deepEqual(await exportHrStaffingSummary(db, reader, { teamId: remoteTeam.id }), {
      schemaVersion: 1, ...emptySummary, filters: { teamId: remoteTeam.id },
    });
    assert.deepEqual(await exportHrStaffingSummary(db, external, { teamId: operations.id }), {
      schemaVersion: 1, ...emptySummary, filters: { teamId: operations.id },
    });
    await assert.rejects(exportHrStaffingSummary(null, { ...manager, role: 'controller' }), { code: 'HR_ACCESS_DENIED' });
    await assert.rejects(exportHrStaffingSummary(null, reader, { teamId: 'equipe-invalida' }), { code: 'INVALID_HR_STAFFING_TEAM' });
    await assert.rejects(getHrStaffingSummary(null, reader, { asOf: '2000-02-30' }), { code: 'INVALID_HR_DATE' });
    const scope = { teamId: operations.id };
    for (const [asOf, totals] of [
      ['2000-02-29', counts(3, 2, 1, 3)],
      ['2000-03-01', counts(3, 3, 0, 3)],
      ['2000-07-01', counts(3, 2, 1, 2)],
      ['2999-01-01', counts(3, 1, 2, 3)],
    ]) {
      const result = { asOf, teams: [{ teamId: operations.id, name: operations.name, ...totals }], totals };
      assert.deepEqual(await getHrStaffingSummary(db, reader, { ...scope, asOf }), result);
      assert.deepEqual(await exportHrStaffingSummary(db, reader, { ...scope, asOf }),
        { schemaVersion: 1, ...result, filters: scope });
    }
    assert.deepEqual(await getHrStaffingSummary(db, reader, { teamId: remoteTeam.id, asOf: '2000-03-01' }),
      { ...emptySummary, asOf: '2000-03-01' });

    const range = { from: '2000-02-10', to: '2000-03-01' };
    const expectedHistory = {
      schemaVersion: 1, filters: { ...range, teamId: operations.id }, months: [
        { asOf: '2000-02-29', ...counts('3', '2', '1', '3') },
        { asOf: '2000-03-01', ...counts('3', '3', '0', '3') },
      ],
    };
    assert.deepEqual(await listHrStaffingHistory(db, reader, { ...range, teamId: operations.id.toUpperCase() }), expectedHistory);
    assert.deepEqual(await listHrStaffingHistory(db, reader, range),
      { ...expectedHistory, filters: { ...range, teamId: null } });
    assert.deepEqual((await listHrStaffingHistory(db, reader, { ...range, teamId: emptyTeam.id })).months,
      expectedHistory.months.map(({ asOf }) => ({ asOf, ...counts('0', '0', '0', '0') })));
    assert.deepEqual((await listHrStaffingHistory(db, reader, { from: '2000-06-30', to: '2000-07-01' })).months, [
      { asOf: '2000-06-30', ...counts('3', '3', '0', '3') },
      { asOf: '2000-07-01', ...counts('3', '2', '1', '2') },
    ]);
    assert.equal((await listHrStaffingHistory(db, reader, { from: '2000-01-01', to: '2001-12-31' })).months.length, 24);
    await assert.rejects(listHrStaffingHistory(db, reader, { ...range, teamId: remoteTeam.id }), { code: 'HR_STAFFING_TEAM_NOT_FOUND' });
    await assert.rejects(listHrStaffingHistory(db, external, { ...range, teamId: operations.id }), { code: 'HR_STAFFING_TEAM_NOT_FOUND' });
    await assert.rejects(listHrStaffingHistory(null, { ...reader, role: 'controller' }, range), { code: 'HR_ACCESS_DENIED' });
    await assert.rejects(listHrStaffingHistory(null, reader, { from: '2000-01-31', to: '2002-01-01' }), { code: 'INVALID_HR_STAFFING_HISTORY_RANGE' });
    await assert.rejects(listHrStaffingHistory(null, reader, { ...range, from: '2000-03-02' }), { code: 'INVALID_HR_STAFFING_HISTORY_RANGE' });
    await assert.rejects(listHrStaffingHistory(null, reader, { ...range, to: '2000-02-30' }), { code: 'INVALID_HR_DATE' });
    await assert.rejects(listHrStaffingHistory(null, reader, { ...range, teamId: 'inválido' }), { code: 'INVALID_HR_STAFFING_TEAM' });

    const planned = await create(manager, { ...payload, code: 'OP-6', positionId: lead.id, startsOn: '3000-01-01' });
    await create(manager, { ...payload, code: 'OP-7', positionId: lead.id, startsOn: '3000-02-01' });
    const plannedSelection = { ...scope, asOf: registry.asOf, includePlanned: '1' };
    const plannedSummary = await getHrStaffingSummary(db, reader, plannedSelection);
    const plannedTotals = { ...counts(3, 1, 2, 2), positionsWithoutAssignmentWithFuture: 1,
      positionsWithoutAssignmentWithoutFuture: 1 };
    assert.deepEqual(plannedSummary.totals, plannedTotals);
    assert.deepEqual(plannedSummary.teams, [{ teamId: operations.id, name: operations.name, ...plannedTotals }]);
    assert.doesNotMatch(JSON.stringify(plannedSummary), new RegExp(`${planned.id}|${lead.id}|OP-6|Colaboradora Teste`));
    assert.deepEqual(await exportHrStaffingSummary(db, reader, plannedSelection),
      { schemaVersion: 1, ...plannedSummary, filters: { ...scope, includePlanned: '1' } });
    const horizonSelection = { ...scope, asOf: registry.asOf, plannedThrough: '3000-01-01' };
    const horizon = await getHrStaffingSummary(db, reader, horizonSelection);
    const horizonTotals = { ...plannedTotals, positionsStartingThrough: 1, positionsStartingAfter: 0 };
    assert.equal(horizon.plannedThrough, '3000-01-01');
    assert.deepEqual(horizon.totals, horizonTotals);
    assert.deepEqual(horizon.teams, [{ teamId: operations.id, name: operations.name, ...horizonTotals }]);
    assert.deepEqual(await exportHrStaffingSummary(db, reader, horizonSelection),
      { schemaVersion: 1, ...horizon, filters: { ...scope, plannedThrough: '3000-01-01' } });
    assert.doesNotMatch(JSON.stringify(horizon), new RegExp(`${planned.id}|${lead.id}|OP-6|Colaboradora Teste`));
    const shorter = await getHrStaffingSummary(db, reader, { ...horizonSelection, plannedThrough: '2999-12-31' });
    assert.deepEqual(shorter.totals, { ...plannedTotals, positionsStartingThrough: 0, positionsStartingAfter: 1 });
    const active = await getHrStaffingSummary(db, reader, { ...horizonSelection, asOf: '3000-01-01', plannedThrough: '3000-02-01' });
    assert.equal(active.totals.positionsStartingThrough, 0);
    assert.equal(active.totals.positionsStartingAfter, 0);
    assert.deepEqual((await getHrStaffingSummary(db, remote, horizonSelection)).totals,
      { ...counts(0, 0, 0, 0), positionsWithoutAssignmentWithFuture: 0, positionsWithoutAssignmentWithoutFuture: 0,
        positionsStartingThrough: 0, positionsStartingAfter: 0 });
    for (const plannedThrough of [registry.asOf, '1999-01-01', '3000-02-29']) {
      await assert.rejects(getHrStaffingSummary(null, reader, { ...horizonSelection, plannedThrough }),
        { code: 'INVALID_HR_STAFFING_PLANNED_THROUGH' });
    }
    assert.deepEqual((await getHrStaffingSummary(db, reader, { ...plannedSelection, asOf: '3000-01-01' })).totals,
      { ...counts(3, 2, 1, 4), positionsWithoutAssignmentWithFuture: 0, positionsWithoutAssignmentWithoutFuture: 1 });
    assert.deepEqual((await getHrStaffingSummary(db, remote, plannedSelection)).totals,
      { ...counts(0, 0, 0, 0), positionsWithoutAssignmentWithFuture: 0, positionsWithoutAssignmentWithoutFuture: 0 });
    await assert.rejects(getHrStaffingSummary(null, reader, { includePlanned: '0' }), { code: 'INVALID_HR_STAFFING_PLANNED_FILTER' });
  });

  await t.test('consulta posições por equipe com somente os campos da estrutura', async () => {
    const administration = await team(manager, 'Compras');
    const buyer = await position(manager, administration.id, 'Comprador', lead.id);
    const projectPosition = ({ id, teamId, title, supervisorPositionId }) => ({ id, teamId, title, supervisorPositionId });

    const branch = await listHrPositions(db, reader);
    assert.deepEqual(branch.positions, (await listHrRegistry(db, reader)).positions.map(projectPosition));
    assert.deepEqual(await listHrPositions(db, reader, { teamId: administration.id.toUpperCase() }),
      { positions: [projectPosition(buyer)] });
    assert.equal((await listHrPositions(db, remote, { teamId: remoteTeam.id })).positions.length, 1);
    assert.deepEqual(await listHrPositions(db, reader, { teamId: remoteTeam.id }), { positions: [] });
    assert.deepEqual(await listHrPositions(db, external, { teamId: operations.id }), { positions: [] });
    await assert.rejects(listHrPositions(db, reader, { teamId: '' }), { code: 'INVALID_HR_POSITION_TEAM' });
    await assert.rejects(listHrPositions(db, { ...manager, role: 'controller' }), { code: 'HR_ACCESS_DENIED' });
    assert.deepEqual(await exportHrPositions(db, manager), { schemaVersion: 1, filters: { teamId: null }, ...branch });
    assert.deepEqual(await exportHrPositions(db, reader, { teamId: administration.id.toUpperCase() }),
      { schemaVersion: 1, filters: { teamId: administration.id }, positions: [projectPosition(buyer)] });
    const directs = { title: ' COMPR ', supervisorPositionId: lead.id.toUpperCase() };
    assert.deepEqual(await listHrPositions(db, reader, directs), { positions: [projectPosition(buyer)] });
    assert.deepEqual(await exportHrPositions(db, reader, { ...directs, teamId: administration.id }), {
      schemaVersion: 1, filters: { teamId: administration.id, title: 'COMPR', supervisorPositionId: lead.id }, positions: [projectPosition(buyer)],
    });
    assert.deepEqual(await listHrPositions(db, reader, { ...directs, teamId: operations.id }), { positions: [] });
    assert.deepEqual(await listHrPositions(db, remote, directs), { positions: [] });
    assert.deepEqual(await listHrPositions(db, reader, { ...directs, title: '%' }), { positions: [] });
    await assert.rejects(listHrPositions(null, reader, { supervisorPositionId: 'inválida' }), { code: 'INVALID_HR_POSITION_SUPERVISOR' });
    assert.deepEqual((await exportHrPositions(db, reader, { teamId: remoteTeam.id })).positions, []);
    assert.deepEqual((await exportHrPositions(db, external, { teamId: operations.id })).positions, []);
    await assert.rejects(exportHrPositions(db, reader, { teamId: '' }), { code: 'INVALID_HR_POSITION_TEAM' });
    await assert.rejects(exportHrPositions(db, { ...manager, role: 'controller' }), { code: 'HR_ACCESS_DENIED' });
  });
  await t.test('mantém o colaborador na equipe vigente até a data de uma transferência futura', async () => {
    const destination = await team(manager, 'Equipe de destino');
    const destinationPosition = await position(manager, destination.id, 'Posição de destino');
    const { collaborators: [collaborator] } = await listHrRegistry(db, reader, { code: 'OP-3' });
    await change(manager, collaborator.id, 'transfer', {
      positionId: destinationPosition.id, effectiveOn: '2999-01-01', reason: 'Transferência agendada',
    });
    const current = await listHrRegistry(db, reader, { teamId: operations.id, code: collaborator.code });
    assert.deepEqual(current.collaborators[0].assignments.map(row => row.status), ['SCHEDULED', 'ACTIVE']);
    const future = await listHrRegistry(db, reader, { teamId: destination.id, code: collaborator.code });
    assert.deepEqual(future.collaborators, []);
    const movements = await listHrStaffingMovements(db, reader, { from: '2999-01-01', to: '2999-01-01' });
    assert.deepEqual(movements.totals, { starts: '1', ends: '0', transfersIn: '1', transfersOut: '1', internalTransfers: '0' });
    assert.equal(movements.teams.find(row => row.teamId === operations.id).transfersOut, '1');
    assert.equal(movements.teams.find(row => row.teamId === destination.id).transfersIn, '1');
    const outgoing = await listHrStaffingMovements(db, reader, { from: '2999-01-01', to: '2999-01-01', teamId: operations.id });
    assert.equal(outgoing.totals.transfersOut, '1');
    assert.equal(outgoing.totals.transfersIn, '0');
    const externalRoute = { originTeamId: operations.id, originName: operations.name,
      destinationTeamId: destination.id, destinationName: destination.name, count: '1' };
    for (const teamId of [undefined, operations.id, destination.id]) {
      const routes = await listHrStaffingMovements(db, reader, {
        from: '2999-01-01', to: '2999-01-01', teamId, transferRoutes: '1', monthly: '1',
      });
      assert.deepEqual(routes.routes, [externalRoute]);
      assert.ok(!JSON.stringify(routes).includes(collaborator.id));
    }
    const dates = { from: '2998-12-31', to: '2999-01-01', compareCollaborators: '1' };
    const continuity = await compareHrStaffing(db, reader, dates);
    assert.deepEqual(continuity.filters, { ...dates, teamId: null });
    assert.deepEqual(continuity.totals.collaborators, { bothDates: '2', onlyBefore: '0', onlyAfter: '1' });
    assert.deepEqual(continuity.teams.find(row => row.teamId === operations.id).collaborators,
      { bothDates: '1', onlyBefore: '1', onlyAfter: '1' });
    const selected = await compareHrStaffing(db, reader, { ...dates, teamId: destination.id });
    assert.deepEqual(selected.totals.collaborators, { bothDates: '0', onlyBefore: '0', onlyAfter: '1' });
    assert.deepEqual(selected.teams[0].collaborators, selected.totals.collaborators);
    assert.doesNotMatch(JSON.stringify(continuity), new RegExp(`${collaborator.id}|OP-3|Colaboradora Teste`));
    await assert.rejects(compareHrStaffing(db, remote, { ...dates, teamId: destination.id }), { code: 'HR_STAFFING_TEAM_NOT_FOUND' });
  });
  await db.query(`INSERT INTO erp_hr_collaborator (id, company_id, branch_id, code, name, created_by)
    SELECT gen_random_uuid(), 'co', 'main', 'A-' || rank, 'Cadastro auxiliar', 'manager'
    FROM generate_series(1, 101) AS rows(rank)`);
  assert.ok(!(await listHrRegistry(db, reader)).collaborators.some(row => row.id === person.id));
  assert.deepEqual((await listHrRegistry(db, reader, { code: 'OP-1' })).collaborators, [ended]);
  assert.deepEqual((await listHrRegistry(db, reader, { assignmentStatus: 'ASSIGNED' })).collaborators.map(row => row.code), ['OP-3', 'OP-4']);
  assert.deepEqual((await listHrRegistry(db, reader, { teamId: operations.id })).collaborators.map(row => row.code), ['OP-3', 'OP-4']);
  await t.test('distingue aumento e redução em posições com atribuição nas duas datas', async () => {
    const dates = comparisonDates;
    const sampleTeam = await team(manager, 'Equipe de comparação');
    const growing = await position(manager, sampleTeam.id, 'Posição com aumento');
    const shrinking = await position(manager, sampleTeam.id, 'Posição com redução');
    const hire = (code, positionId, startsOn = dates.from) => create(manager, { code, name: code, positionId, startsOn });
    await hire('COMPARA-1', growing.id);
    await hire('COMPARA-2', growing.id, dates.to);
    await hire('COMPARA-3', shrinking.id);
    const leaving = await hire('COMPARA-4', shrinking.id);
    await change(manager, leaving.id, 'end', { effectiveOn: dates.to, reason: 'Fim atribuído' });
    const variation = await compareHrStaffing(db, reader, { ...dates, teamId: sampleTeam.id });
    assert.deepEqual(variation.totals, { positionCount: '2', assignedBefore: '2', assignedAfter: '2', gainedAssignments: '0',
      lostAssignments: '0', increasedAssignments: '1', decreasedAssignments: '1', unchangedCount: '0' });
    const unchanged = await compareHrStaffing(db, reader, { from: dates.to, to: dates.to, teamId: sampleTeam.id });
    assert.equal(unchanged.totals.unchangedCount, '2');
  });
});
