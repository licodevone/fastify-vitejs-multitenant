import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applyPayrollAction, createPayrollCategory, createPayrollInput, exportPayrollCategories, exportPayrollInput, exportPayrollMonthSummary, getPayrollInput,
  listPayrollAssignments, listPayrollInputs, listPayrollReadiness, previewPayrollMonth } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const preparer = { id: 'prep', companyId: 'a', branchId: 'sp', role: 'payroll_preparer' };
const officer = { ...preparer, id: 'officer', role: 'payroll_officer' };
const period = '2026-04';
const category = { code: 'HORAS-PILOTO', unit: 'hours', name: 'Horas conferidas' };

test('protege funções e rejeita valores monetários e competências inválidas', async () => {
  await assert.rejects(createPayrollCategory(null, preparer, category), { code: 'PAYROLL_ACCESS_DENIED' });
  await assert.rejects(previewPayrollMonth(null, { ...officer, role: 'requester' }, { period }), { code: 'PAYROLL_ACCESS_DENIED' });
  await assert.rejects(listPayrollReadiness(null, { ...officer, role: 'requester' }, { period }), { code: 'PAYROLL_ACCESS_DENIED' });
  await assert.rejects(listPayrollReadiness(null, officer, { period: '2026-13' }), { code: 'INVALID_PAYROLL_PERIOD' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, blocker: 'INVALID' }), { code: 'INVALID_PAYROLL_READINESS_BLOCKER' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, cursor: 'INVALID' }), { code: 'INVALID_CURSOR' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, revisionAge: '0' }), { code: 'INVALID_PAYROLL_REVISION_AGE' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, categorySummary: '0' }), { code: 'INVALID_PAYROLL_READINESS_CATEGORY_SUMMARY' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, reviewTiming: 'OVER_TARGET' }),
    { code: 'INVALID_PAYROLL_READINESS_REVIEW_TIMING' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, reviewTargetHours: '24', reviewTiming: 'INVALID' }),
    { code: 'INVALID_PAYROLL_READINESS_REVIEW_TIMING' });
  await assert.rejects(listPayrollReadiness(null, officer, { period, reviewTargetHours: '0' }),
    { code: 'INVALID_PAYROLL_REVIEW_TARGET' });
  for (const minRevisionDays of ['-1', '1.5', '01', '3651', null]) {
    await assert.rejects(listPayrollReadiness(null, officer, { period, minRevisionDays }), { code: 'INVALID_PAYROLL_MIN_REVISION_DAYS' });
  }
  await assert.rejects(createPayrollCategory(null, officer, { ...category, unit: 'BRL' }), { code: 'INVALID_PAYROLL_UNIT' });
  await assert.rejects(listPayrollAssignments({ query() { throw new Error('Banco não deve ser consultado.'); } },
    preparer, { period: '2026-13' }), { code: 'INVALID_PAYROLL_PERIOD' });
  await assert.rejects(listPayrollAssignments(null, preparer, { period, collaboratorCode: 'FUNC%01' }),
    { code: 'INVALID_PAYROLL_SEARCH' });
  for (const asOf of ['2026-02-30', '', ['2026-04-10'], null]) {
    await assert.rejects(getPayrollInput(null, officer, randomUUID(), { asOf }), { code: 'INVALID_PAYROLL_INPUT_CUTOFF' });
  }
  await assert.rejects(createPayrollInput(null, preparer, {
    period, collaboratorId: randomUUID(), assignmentId: randomUUID(), categoryCode: category.code, reference: 'A1',
    eventDate: '2026-04-10', quantity: '3', grossSalaryMinor: '90000',
  }), { code: 'INVALID_PAYROLL_INPUT' });
});

test('folha mensal confere vínculo, competência e revisão independente com versões imutáveis', { skip: !testUrl }, async t => {
  const schema = `erp_payroll_test_${randomUUID().replaceAll('-', '')}`;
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
      '../hr/016-hr-registry.sql', './031-payroll-inputs.sql']) {
      await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'), ('a','mg','Minas Gerais','BR-MG'), ('b','sp','Externa','BR-SP')");
  });
  const [team, position, worker] = [randomUUID(), randomUUID(), randomUUID()];
  const assignment = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  await db.query("INSERT INTO erp_hr_team (id,company_id,branch_id,name,created_by) VALUES ($1,'a','sp','Equipe','rh')", [team]);
  await db.query(`INSERT INTO erp_hr_position (id,company_id,branch_id,team_id,title,created_by)
    VALUES ($1,'a','sp',$2,'Operador','rh')`, [position, team]);
  await db.query(`INSERT INTO erp_hr_collaborator (id,company_id,branch_id,code,name,created_by)
    VALUES ($1,'a','sp','FUNC-01','Nome restrito ao cadastro','rh')`, [worker]);
  await db.query(`INSERT INTO erp_hr_assignment (id,company_id,branch_id,collaborator_id,position_id,starts_on,created_by)
    VALUES ($1,'a','sp',$2,$3,'2026-04-05','rh')`, [assignment, worker, position]);

  const selected = await listPayrollAssignments(db, preparer, { period });
  assert.deepEqual(selected.assignments, [{ assignmentId: assignment, collaboratorId: worker, collaboratorCode: 'FUNC-01',
    positionTitle: 'Operador', startsOn: '2026-04-05', endsOn: null }]);
  assert.deepEqual((await listPayrollAssignments(db, { ...preparer, branchId: 'mg' }, { period })).assignments, []);
  assert.deepEqual((await listPayrollAssignments(db, preparer, { period: '2026-03' })).assignments, []);
  await t.test('encontra o vínculo pelo código mesmo fora da primeira página', async () => {
    await db.query(`WITH workers AS (
      INSERT INTO erp_hr_collaborator (id, company_id, branch_id, code, name, created_by)
      SELECT gen_random_uuid(), 'a', 'sp', 'DEC-' || number, 'Colaborador ' || number, 'rh'
      FROM generate_series(1, 101) number RETURNING id, code
    ) INSERT INTO erp_hr_assignment (id, company_id, branch_id, collaborator_id, position_id, starts_on, created_by)
      SELECT ('00000000-0000-0000-0000-' || lpad(split_part(code, '-', 2), 12, '0'))::uuid,
        'a', 'sp', workers.id, $1, '2026-04-01', 'rh' FROM workers`, [position]);
    const firstPage = await listPayrollAssignments(db, preparer, { period });
    assert.equal(firstPage.assignments.length, 100);
    assert.ok(!firstPage.assignments.some(item => item.assignmentId === assignment));
    assert.deepEqual(await listPayrollAssignments(db, preparer, { period, collaboratorCode: ' func-01 ' }), selected);
    const secondPage = await listPayrollAssignments(db, preparer, { period, cursor: firstPage.nextCursor });
    assert.equal(secondPage.assignments.at(-1).assignmentId, assignment);
    assert.deepEqual(await listPayrollAssignments(db, { ...preparer, branchId: 'mg' }, { period, collaboratorCode: 'FUNC-01' }),
      { assignments: [], nextCursor: null });
  });
  await transaction(db, client => createPayrollCategory(client, officer, category));
  const draft = { period, collaboratorId: worker, assignmentId: assignment, categoryCode: category.code, reference: 'T-1',
    eventDate: '2026-04-15', quantity: '2.5001' };
  const create = input => transaction(db, client => createPayrollInput(client, preparer, input));
  await assert.rejects(create({ ...draft, eventDate: '2026-03-31' }), { code: 'INVALID_PAYROLL_DATE' });
  await assert.rejects(create({ ...draft, eventDate: '2026-04-04' }), { code: 'PAYROLL_ASSIGNMENT_MISMATCH' });
  await assert.rejects(create({ ...draft, collaboratorId: randomUUID() }), { code: 'PAYROLL_ASSIGNMENT_MISMATCH' });
  const initial = await create(draft);
  assert.equal(initial.status, 'DRAFT');
  assert.equal(initial.quantity, '2.5001');
  assert.equal(initial.categoryName, category.name);
  assert.equal(initial.collaboratorCode, 'FUNC-01');
  const configExport = { schemaVersion: 1, categories: [category] };
  assert.deepEqual(await exportPayrollCategories(db, officer), configExport);
  assert.deepEqual(await exportPayrollCategories(db, preparer), configExport);
  assert.deepEqual((await exportPayrollCategories(db, { ...officer, branchId: 'mg' })).categories, []);
  assert.deepEqual((await exportPayrollCategories(db, { ...officer, companyId: 'b' })).categories, []);
  await assert.rejects(exportPayrollCategories(db, { ...officer, role: 'requester' }), { code: 'PAYROLL_ACCESS_DENIED' });
  await assert.rejects(create(draft), { code: 'DUPLICATE_PAYROLL_INPUT' });
  const actions = (actor, action, input) => transaction(db, client => applyPayrollAction(client, actor, initial.id, action, input));
  await assert.rejects(actions(officer, 'review', { version: 1, decision: 'approve', reason: 'Antes do envio' }), { code: 'PAYROLL_INVALID_STATE' });
  await actions(preparer, 'submit', { version: 1 });
  const pendingFlow = await previewPayrollMonth(db, officer, { period, reviewFlow: '1' });
  assert.deepEqual(pendingFlow.reviewFlow, [{ categoryCode: category.code, pending: '1', approved: '0', rejected: '0',
    minimumHours: null, averageHours: null, maximumHours: null }]);
  await assert.rejects(actions({ ...officer, id: preparer.id }, 'review', {
    version: 2, decision: 'approve', reason: 'Autorrevisão',
  }), { code: 'PAYROLL_SEGREGATION_REQUIRED' });
  await actions(officer, 'review', { version: 2, decision: 'reject', reason: 'Recontar horas' });
  const corrected = await actions(preparer, 'revise', { version: 3, eventDate: draft.eventDate, quantity: '2.75' });
  assert.equal(corrected.version, 4);
  await actions(preparer, 'submit', { version: 4 });
  const approvals = await Promise.allSettled([
    actions(officer, 'review', { version: 5, decision: 'approve', reason: 'Conferido' }),
    actions(officer, 'review', { version: 5, decision: 'approve', reason: 'Conferido' }),
  ]);
  assert.equal(approvals.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(approvals.find(item => item.status === 'rejected').reason.code, 'STALE_PAYROLL_VERSION');
  const preview = await previewPayrollMonth(db, officer, { period });
  const reviewSelection = { period, reviewFlow: '1' };
  const reviewedFlow = await previewPayrollMonth(db, officer, reviewSelection);
  const [cycle] = reviewedFlow.reviewFlow;
  assert.deepEqual([cycle.categoryCode, cycle.pending, cycle.approved, cycle.rejected], [category.code, '0', '1', '1']);
  for (const duration of [cycle.minimumHours, cycle.averageHours, cycle.maximumHours]) assert.match(duration, /^[0-9]+$/);
  const reviewExport = await exportPayrollMonthSummary(db, officer, reviewSelection);
  assert.deepEqual(reviewExport.reviewFlow, reviewedFlow.reviewFlow);
  assert.doesNotMatch(JSON.stringify(reviewExport), /collaboratorCode|assignmentId|reviewReason/);
  assert.deepEqual((await previewPayrollMonth(db, { ...officer, branchId: 'mg' }, reviewSelection)).reviewFlow, []);
  await assert.rejects(previewPayrollMonth(null, officer, { period, reviewFlow: '0' }), { code: 'INVALID_PAYROLL_REVIEW_FLOW' });
  assert.deepEqual(preview.counts, { APPROVED: 1, DRAFT: 0, SUBMITTED: 0, REJECTED: 0 });
  assert.equal(preview.readyForSubmission, false);
  assert.equal(preview.inputs[0].quantity, '2.75');
  assert.equal(preview.invalidAssignments, 0);
  assert.deepEqual(preview.readiness, { status: 'REVIEWED', blockers: [], byStatus: [
    { status: 'DRAFT', valid: 0, invalid: 0 },
    { status: 'SUBMITTED', valid: 0, invalid: 0 },
    { status: 'APPROVED', valid: 1, invalid: 0 },
    { status: 'REJECTED', valid: 0, invalid: 0 },
  ] });
  assert.deepEqual(preview.categoryTotals, [{ categoryCode: category.code, categoryName: category.name, unit: category.unit,
    total: 1, invalidAssignments: 0, validApproved: 1, approvedQuantity: '2.75' }]);
  assert.deepEqual((await listPayrollReadiness(db, officer, { period })).inputs, []);
  const detail = await getPayrollInput(db, officer, initial.id);
  assert.deepEqual(detail.history.map(version => version.status), ['APPROVED', 'SUBMITTED', 'DRAFT', 'REJECTED', 'SUBMITTED', 'DRAFT']);
  assert.equal(detail.history.at(-1).quantity, '2.5001');
  assert.deepEqual(await exportPayrollInput(db, officer, initial.id), { schemaVersion: 1, input: detail });
  await assert.rejects(exportPayrollInput(db, { ...officer, branchId: 'mg' }, initial.id), { code: 'PAYROLL_INPUT_NOT_FOUND' });
  await assert.rejects(exportPayrollInput(db, { ...officer, role: 'requester' }, initial.id), { code: 'PAYROLL_ACCESS_DENIED' });
  assert.equal((await listPayrollInputs(db, { ...officer, branchId: 'mg' }, { period })).inputs.length, 0);
  const waiting = await create({ ...draft, reference: 'T-2' });
  const approved = await listPayrollInputs(db, officer, { period, status: 'APPROVED' });
  assert.deepEqual(approved.inputs.map(row => row.id), [initial.id]);
  assert.deepEqual((await listPayrollInputs(db, preparer, { period, status: 'DRAFT' })).inputs.map(row => row.id), [waiting.id]);
  assert.deepEqual(await listPayrollInputs(db, officer, { period, status: 'DRAFT', cursor: waiting.id }), { inputs: [], nextCursor: null });
  assert.deepEqual(await listPayrollInputs(db, officer, { period, status: 'REJECTED' }), { inputs: [], nextCursor: null });
  assert.deepEqual(await listPayrollInputs(db, officer, { period: '2026-03', status: 'APPROVED' }), { inputs: [], nextCursor: null });
  assert.deepEqual(await listPayrollInputs(db, { ...officer, companyId: 'b' }, { period, status: 'APPROVED' }), { inputs: [], nextCursor: null });
  await assert.rejects(listPayrollInputs(db, officer, { period, status: 'INVALID' }), { code: 'PAYROLL_INVALID_STATUS' });
  await assert.rejects(listPayrollInputs(db, { ...officer, role: 'requester' }, { period, status: 'APPROVED' }), { code: 'PAYROLL_ACCESS_DENIED' });
  await assert.rejects(getPayrollInput(db, { ...officer, companyId: 'b' }, initial.id), { code: 'PAYROLL_INPUT_NOT_FOUND' });
  await assert.rejects(db.query('DELETE FROM erp_payroll_revision'), /append-only/);
  assert.equal((await db.query('SELECT 1 FROM erp_ledger_entry')).rowCount, 0);
  await db.query(`UPDATE erp_hr_assignment SET ends_on='2026-04-15', ended_by='rh', ended_at=now(),
    end_reason='Retificação de vínculo' WHERE id = $1`, [assignment]);
  assert.equal((await previewPayrollMonth(db, officer, { period })).invalidAssignments, 2);
  await transaction(db, async client => {
    for (let index = 0; index < 100; index++) {
      await createPayrollInput(client, preparer, { ...draft, eventDate: '2026-04-14', reference: `RESUMO-${index}` });
    }
  });
  const fullMonth = await previewPayrollMonth(db, preparer, { period });
  assert.equal(fullMonth.total, 102);
  assert.equal(fullMonth.truncated, true);
  assert.equal(fullMonth.inputs.length, 100);
  assert.deepEqual(fullMonth.counts, { APPROVED: 1, DRAFT: 101, SUBMITTED: 0, REJECTED: 0 });
  assert.equal(fullMonth.invalidAssignments, 2);
  assert.deepEqual(fullMonth.readiness, { status: 'PENDING', blockers: [
    { code: 'DRAFT_INPUTS', count: 101 }, { code: 'INVALID_ASSIGNMENTS', count: 2 },
  ], byStatus: [
    { status: 'DRAFT', valid: 100, invalid: 1 },
    { status: 'SUBMITTED', valid: 0, invalid: 0 },
    { status: 'APPROVED', valid: 0, invalid: 1 },
    { status: 'REJECTED', valid: 0, invalid: 0 },
  ] });
  assert.deepEqual(fullMonth.categoryTotals, [{ ...preview.categoryTotals[0], total: 102, invalidAssignments: 2,
    validApproved: 0, approvedQuantity: '0' }]);
  const readiness = await listPayrollReadiness(db, preparer, { period });
  assert.equal(readiness.total, 102);
  assert.equal(readiness.filteredTotal, 102);
  assert.deepEqual(readiness.blockers, fullMonth.readiness.blockers);
  assert.equal(readiness.inputs.length, 100);
  const readinessNext = await listPayrollReadiness(db, preparer, { period, cursor: readiness.nextCursor });
  assert.equal(readinessNext.total, 102);
  assert.deepEqual(readinessNext.blockers, readiness.blockers);
  assert.equal(readinessNext.nextCursor, null);
  assert.equal(readinessNext.inputs.length, 2);
  const categorized = await listPayrollReadiness(db, preparer, { period, categorySummary: '1' });
  assert.deepEqual(categorized.categorySummary, [{ categoryCode: category.code, categoryName: category.name,
    total: '102', draft: '101', submitted: '0', rejected: '0', invalidAssignments: '2' }]);
  const categorizedNext = await listPayrollReadiness(db, preparer, { period, categorySummary: '1', cursor: categorized.nextCursor });
  assert.equal(categorizedNext.inputs.length, 2);
  assert.deepEqual(categorizedNext.categorySummary, categorized.categorySummary);
  const draftPage = await listPayrollReadiness(db, officer, { period, blocker: 'DRAFT_INPUTS' });
  assert.equal(draftPage.inputs.length, 100);
  assert.equal(draftPage.filteredTotal, 101);
  const draftLast = await listPayrollReadiness(db, officer, { period, blocker: 'DRAFT_INPUTS', cursor: draftPage.nextCursor });
  assert.equal(draftLast.inputs.length, 1);
  assert.equal(draftLast.filteredTotal, draftPage.filteredTotal);
  assert.deepEqual(draftLast.filters, { blocker: 'DRAFT_INPUTS', cursor: draftPage.nextCursor });
  assert.equal(new Set([...draftPage.inputs, ...draftLast.inputs].map(input => input.id)).size, 101);
  const draftSummary = await listPayrollReadiness(db, officer, { period, categorySummary: '1', blocker: 'DRAFT_INPUTS', cursor: draftPage.nextCursor });
  assert.deepEqual(draftSummary.categorySummary, [{ ...categorized.categorySummary[0], total: '101', invalidAssignments: '1' }]);
  const invalidReadiness = await listPayrollReadiness(db, officer, { period, blocker: 'INVALID_ASSIGNMENTS' });
  assert.equal(invalidReadiness.filteredTotal, 2);
  assert.deepEqual(invalidReadiness.blockers, readiness.blockers);
  const invalidApproved = invalidReadiness.inputs.find(input => input.id === initial.id);
  assert.deepEqual(invalidApproved, { id: initial.id, reference: initial.reference,
    categoryCode: category.code, categoryName: category.name, eventDate: initial.eventDate, status: 'APPROVED', version: 6,
    blockers: ['INVALID_ASSIGNMENTS'] });
  assert.deepEqual(invalidReadiness.inputs.find(input => input.id === waiting.id).blockers, ['DRAFT_INPUTS', 'INVALID_ASSIGNMENTS']);
  assert.equal((await listPayrollReadiness(db, { ...officer, branchId: 'mg' }, { period })).total, 0);
  assert.deepEqual((await listPayrollReadiness(db, { ...officer, branchId: 'mg' }, { period, categorySummary: '1' })).categorySummary, []);
  assert.equal((await listPayrollReadiness(db, { ...officer, companyId: 'b' }, { period })).total, 0);
  assert.equal((await listPayrollReadiness(db, officer, { period: '2026-03' })).total, 0);
  const { inputs, truncated, ...summary } = fullMonth;
  assert.deepEqual(await exportPayrollMonthSummary(db, officer, { period }), { schemaVersion: 1, ...summary });
  assert.deepEqual(await listPayrollInputs(db, officer, { period, status: 'APPROVED', assignmentValidity: 'VALID' }), { inputs: [], nextCursor: null });
  assert.deepEqual((await listPayrollInputs(db, officer, { period, status: 'APPROVED', assignmentValidity: 'INVALID' })).inputs
    .map(row => row.id), [initial.id]);
  const validDrafts = await listPayrollInputs(db, officer, { period, status: 'DRAFT', assignmentValidity: 'VALID' });
  assert.equal(validDrafts.inputs.length, 100);
  assert.equal(validDrafts.nextCursor, null);
  await assert.rejects(listPayrollInputs(db, officer, { period, assignmentValidity: 'ANY' }), { code: 'PAYROLL_INVALID_ASSIGNMENT_VALIDITY' });
  const first = await listPayrollInputs(db, officer, { period });
  const later = (await listPayrollInputs(db, officer, { period, cursor: first.nextCursor })).inputs.at(-1);
  const selection = { period, status: later.status, collaboratorCode: ' func-01 ', reference: later.reference };
  assert.deepEqual(await listPayrollInputs(db, officer, selection), { inputs: [later], nextCursor: null });
  assert.deepEqual((await listPayrollInputs(db, officer, { ...selection, collaboratorCode: 'MISSING' })).inputs, []);
  assert.deepEqual((await listPayrollInputs(db, officer, { ...selection, reference: 'MISSING' })).inputs, []);
  assert.deepEqual((await listPayrollInputs(db, { ...officer, branchId: 'mg' }, selection)).inputs, []);
  await assert.rejects(listPayrollInputs(db, officer, { ...selection, reference: '%' }), { code: 'INVALID_PAYROLL_SEARCH' });
  const otherBranch = await previewPayrollMonth(db, { ...officer, branchId: 'mg' }, { period });
  assert.deepEqual(otherBranch.counts, { APPROVED: 0, DRAFT: 0, SUBMITTED: 0, REJECTED: 0 });
  assert.deepEqual(otherBranch.readiness, { status: 'EMPTY', blockers: [], byStatus: [
    { status: 'DRAFT', valid: 0, invalid: 0 },
    { status: 'SUBMITTED', valid: 0, invalid: 0 },
    { status: 'APPROVED', valid: 0, invalid: 0 },
    { status: 'REJECTED', valid: 0, invalid: 0 },
  ] });
  assert.deepEqual((await exportPayrollMonthSummary(db, { ...officer, branchId: 'mg' }, { period })).categoryTotals, []);
  assert.deepEqual((await exportPayrollMonthSummary(db, { ...officer, companyId: 'b' }, { period })).categoryTotals, []);
  await assert.rejects(exportPayrollMonthSummary(db, { ...officer, role: 'requester' }, { period }), { code: 'PAYROLL_ACCESS_DENIED' });

  const approve = async movement => transaction(db, async client => {
    await applyPayrollAction(client, preparer, movement.id, 'submit', { version: 1 });
    await applyPayrollAction(client, officer, movement.id, 'review', { version: 2, decision: 'approve', reason: 'Conferido' });
  });
  await approve(validDrafts.inputs[0]);
  await approve(validDrafts.inputs[1]);
  await transaction(db, async client => {
    await applyPayrollAction(client, preparer, validDrafts.inputs[2].id, 'submit', { version: 1 });
    await applyPayrollAction(client, preparer, validDrafts.inputs[3].id, 'submit', { version: 1 });
    await applyPayrollAction(client, officer, validDrafts.inputs[3].id, 'review', { version: 2, decision: 'reject', reason: 'Em desacordo' });
  });
  assert.deepEqual((await previewPayrollMonth(db, preparer, { period })).readiness.blockers, [
    { code: 'DRAFT_INPUTS', count: 97 }, { code: 'SUBMITTED_INPUTS', count: 1 },
    { code: 'REJECTED_INPUTS', count: 1 }, { code: 'INVALID_ASSIGNMENTS', count: 2 },
  ]);
  const forReview = await listPayrollReadiness(db, officer, { period, blocker: 'SUBMITTED_INPUTS' });
  const rejected = await listPayrollReadiness(db, officer, { period, blocker: 'REJECTED_INPUTS' });
  assert.deepEqual(forReview.inputs.map(input => input.id), [validDrafts.inputs[2].id]);
  assert.deepEqual(rejected.inputs.map(input => input.id), [validDrafts.inputs[3].id]);
  const dayCategory = { code: 'DIAS-PILOTO', unit: 'days', name: 'Dias conferidos' };
  await transaction(db, client => createPayrollCategory(client, officer, dayCategory));
  await approve(await create({ ...draft, eventDate: '2026-04-14', categoryCode: dayCategory.code, reference: 'D-01', quantity: '1.2' }));
  assert.deepEqual((await previewPayrollMonth(db, officer, { period })).categoryTotals, [
    { categoryCode: dayCategory.code, categoryName: dayCategory.name, unit: dayCategory.unit,
      total: 1, invalidAssignments: 0, validApproved: 1, approvedQuantity: '1.2' },
    { ...preview.categoryTotals[0], total: 102, invalidAssignments: 2, validApproved: 2, approvedQuantity: '5.0002' },
  ]);
  const categorySelection = { period, categoryCode: dayCategory.code, eventFrom: '2026-04-14', eventTo: '2026-04-14',
    status: 'APPROVED', assignmentValidity: 'VALID' };
  const selectedCategory = await listPayrollInputs(db, officer, categorySelection);
  assert.deepEqual(selectedCategory.inputs.map(input => input.reference), ['D-01']);
  assert.equal(selectedCategory.nextCursor, null);
  assert.deepEqual((await listPayrollInputs(db, officer, { ...categorySelection, eventFrom: '2026-04-15', eventTo: undefined })).inputs, []);
  assert.deepEqual((await listPayrollInputs(db, { ...officer, branchId: 'mg' }, categorySelection)).inputs, []);
  await assert.rejects(listPayrollInputs(null, officer, { period, eventFrom: '2026-04-30', eventTo: '2026-04-01' }), {
    code: 'INVALID_PAYROLL_EVENT_WINDOW',
  });
  const dayDraft = await create({ ...draft, eventDate: '2026-04-14', categoryCode: dayCategory.code, reference: 'D-02', quantity: '1.2' });
  const readinessFilters = { categoryCode: dayCategory.code, blocker: 'DRAFT_INPUTS', eventFrom: '2026-04-14', eventTo: '2026-04-14' };
  const selectedReadiness = await listPayrollReadiness(db, officer, { period, ...readinessFilters });
  const completeReadiness = await listPayrollReadiness(db, officer, { period });
  assert.equal(selectedReadiness.filteredTotal, 1);
  assert.equal(selectedReadiness.total, completeReadiness.total);
  assert.deepEqual(selectedReadiness.blockers, completeReadiness.blockers);
  assert.deepEqual(selectedReadiness.filters, readinessFilters);
  assert.deepEqual(selectedReadiness.inputs.map(row => row.id), [dayDraft.id]);
  assert.equal(Object.hasOwn(selectedReadiness.inputs[0], 'event_date'), false);
  assert.equal(Object.hasOwn(selectedReadiness.inputs[0], 'quantity'), false);
  const afterDraft = await listPayrollReadiness(db, officer, { period, ...readinessFilters, cursor: dayDraft.id });
  assert.deepEqual(afterDraft.inputs, []);
  assert.equal(afterDraft.filteredTotal, 1);
  const selectedSummary = await listPayrollReadiness(db, officer, { period, ...readinessFilters, categorySummary: '1', cursor: dayDraft.id });
  assert.deepEqual(selectedSummary.inputs, []);
  assert.deepEqual(selectedSummary.categorySummary, [{ categoryCode: dayCategory.code, categoryName: dayCategory.name,
    total: '1', draft: '1', submitted: '0', rejected: '0', invalidAssignments: '0' }]);
  assert.equal((await listPayrollReadiness(db, officer, { period, ...readinessFilters, eventFrom: undefined, eventTo: '2026-04-13' })).filteredTotal, 0);
  assert.equal((await listPayrollReadiness(db, { ...officer, branchId: 'mg' }, { period, ...readinessFilters })).filteredTotal, 0);
  await assert.rejects(listPayrollReadiness(null, officer, { period, eventFrom: '2026-04-30', eventTo: '2026-04-01' }), {
    code: 'INVALID_PAYROLL_EVENT_WINDOW',
  });
  assert.equal(Object.hasOwn(selectedReadiness.inputs[0], 'revisionAgeDays'), false);
  const older = randomUUID();
  await db.query(`INSERT INTO erp_payroll_input
    (id,company_id,branch_id,period,collaborator_id,assignment_id,category_code,reference,owner_id)
    VALUES ($1,'a','sp','2026-04-01',$2,$3,$4,'D-OLD','prep')`, [older, worker, assignment, dayCategory.code]);
  await db.query(`INSERT INTO erp_payroll_revision
    (input_id,period,version,event_date,quantity,status,action,acted_by,acted_at)
    VALUES ($1,'2026-04-01',1,'2026-04-14',1.2,'DRAFT','create','prep',clock_timestamp() - interval '97 hours')`, [older]);
  const ageSelection = { period, ...readinessFilters, minRevisionDays: '4' };
  const aged = await listPayrollReadiness(db, officer, ageSelection);
  assert.equal(aged.filteredTotal, 1);
  assert.equal(aged.total, completeReadiness.total + 1);
  assert.equal(aged.filters.minRevisionDays, 4);
  assert.deepEqual(aged.inputs.map(({ id, revisionAgeDays }) => [id, revisionAgeDays]), [[older, 4]]);
  assert.equal((await listPayrollReadiness(db, officer, { ...ageSelection, minRevisionDays: '5' })).filteredTotal, 0);
  assert.equal((await listPayrollReadiness(db, { ...officer, branchId: 'mg' }, ageSelection)).filteredTotal, 0);
  await transaction(db, client => applyPayrollAction(client, preparer, older, 'submit', { version: 1 }));
  const olderDossier = await getPayrollInput(db, officer, older);
  const draftDay = new Date(olderDossier.history.at(-1).actedAt).toISOString().slice(0, 10);
  const selectedDossier = await getPayrollInput(db, officer, older, { asOf: draftDay });
  assert.deepEqual(selectedDossier, {
    ...olderDossier.history.at(-1), asOf: draftDay, assignmentBasis: 'CURRENT_ASSIGNMENT',
    history: [olderDossier.history.at(-1)], historyTruncated: false,
  });
  assert.deepEqual(await exportPayrollInput(db, officer, older, { asOf: draftDay }), { schemaVersion: 1, input: selectedDossier });
  await assert.rejects(getPayrollInput(db, officer, older, { asOf: '2000-01-01' }), { code: 'PAYROLL_INPUT_NOT_FOUND' });
  await assert.rejects(getPayrollInput(db, { ...officer, branchId: 'mg' }, older, { asOf: draftDay }),
    { code: 'PAYROLL_INPUT_NOT_FOUND' });
  const submittedAge = await listPayrollReadiness(db, officer, { ...ageSelection, blocker: 'SUBMITTED_INPUTS', revisionAge: '1', minRevisionDays: '0' });
  assert.deepEqual(submittedAge.inputs.map(({ id, revisionAgeDays }) => [id, revisionAgeDays]), [[older, 0]]);
  assert.equal((await listPayrollReadiness(db, officer, { ...ageSelection, blocker: 'SUBMITTED_INPUTS' })).filteredTotal, 0);

  const targetCategory = { code: 'META-PILOTO', unit: 'hours', name: 'Meta da revisão interna' };
  await transaction(db, client => createPayrollCategory(client, officer, targetCategory));
  await db.query(`WITH fixtures AS (
    INSERT INTO erp_payroll_input (id, company_id, branch_id, period, collaborator_id, assignment_id, category_code, reference, owner_id)
    SELECT gen_random_uuid(), 'a', 'sp', '2026-04-01', $1, $2, $3, 'META-' || index, 'prep'
    FROM generate_series(1, 4) index RETURNING id, reference, period
  ), events AS (
    SELECT id, period, 1 AS version, 'DRAFT' AS status, 'create' AS action, 'prep' AS actor,
      statement_timestamp() - interval '50 hours' AS occurred_at, NULL::text AS reason FROM fixtures
    UNION ALL SELECT id, period, 2, 'SUBMITTED', 'submit', 'prep', statement_timestamp() -
      CASE WHEN reference = 'META-4' THEN interval '1 hour' ELSE interval '48 hours' END, NULL FROM fixtures
    UNION ALL SELECT id, period, 3, 'APPROVED', 'review', 'officer', statement_timestamp() - interval '24 hours', 'No limite'
      FROM fixtures WHERE reference = 'META-1'
    UNION ALL SELECT id, period, 3, 'REJECTED', 'review', 'officer', statement_timestamp() - interval '23 hours 59 minutes 59 seconds', 'Depois do limite'
      FROM fixtures WHERE reference = 'META-2'
  ) INSERT INTO erp_payroll_revision (input_id, period, version, event_date, quantity, status, action, acted_by, acted_at, review_reason)
  SELECT id, period, version, '2026-04-14', 1, status, action, actor, occurred_at, reason FROM events`,
  [worker, assignment, targetCategory.code]);
  const targetSelection = { period, reviewTargetHours: '24' };
  const targetPreview = await previewPayrollMonth(db, officer, targetSelection);
  assert.equal(targetPreview.reviewTargetHours, 24);
  assert.deepEqual(targetPreview.reviewFlow.find(row => row.categoryCode === targetCategory.code), {
    categoryCode: targetCategory.code, pending: '2', approved: '1', rejected: '1', minimumHours: '24', averageHours: '24',
    maximumHours: '24', withinTarget: '1', overTarget: '1', pendingOverTarget: '1',
  });
  const readinessTarget = { ...targetSelection, categoryCode: targetCategory.code, categorySummary: '1' };
  const within = await listPayrollReadiness(db, officer, { ...readinessTarget, reviewTiming: 'WITHIN_TARGET' });
  const late = await listPayrollReadiness(db, officer, { ...readinessTarget, reviewTiming: 'OVER_TARGET' });
  assert.deepEqual(within.inputs.map(row => [row.reference, row.reviewTiming]), [['META-4', 'WITHIN_TARGET']]);
  assert.deepEqual(late.inputs.map(row => [row.reference, row.reviewTiming]), [['META-3', 'OVER_TARGET']]);
  assert.equal(within.filters.reviewTargetHours, 24);
  assert.equal(late.filters.reviewTiming, 'OVER_TARGET');
  assert.equal(late.filteredTotal, 1);
  assert.equal(late.categorySummary[0].submitted, '1');
  const afterLate = await listPayrollReadiness(db, officer, { ...readinessTarget, reviewTiming: 'OVER_TARGET', cursor: late.inputs[0].id });
  assert.deepEqual(afterLate.inputs, []);
  assert.deepEqual(afterLate.categorySummary, late.categorySummary);
  assert.deepEqual(afterLate.blockers, targetPreview.readiness.blockers);
  const classified = await listPayrollReadiness(db, officer, readinessTarget);
  assert.equal(classified.inputs.find(row => row.reference === 'META-2').reviewTiming, null);
  const targetExport = await exportPayrollMonthSummary(db, officer, targetSelection);
  assert.equal(targetExport.reviewTargetHours, 24);
  assert.deepEqual(targetExport.reviewFlow, targetPreview.reviewFlow);
  assert.deepEqual((await previewPayrollMonth(db, { ...officer, branchId: 'mg' }, targetSelection)).reviewFlow, []);
  for (const invalid of ['0', '1.5', '01', '87601', ['24']]) {
    await assert.rejects(previewPayrollMonth(null, officer, { ...targetSelection, reviewTargetHours: invalid }),
      { code: 'INVALID_PAYROLL_REVIEW_TARGET' });
  }

  await t.test('reconstitui a fila de pendências e a espera até o fim do dia UTC', async () => {
    const historicalCategory = { code: 'CORTE-PILOTO', unit: 'hours', name: 'Corte da revisão interna' };
    await transaction(db, client => createPayrollCategory(client, officer, historicalCategory));
    const inputId = randomUUID();
    await db.query(`INSERT INTO erp_payroll_input
      (id, company_id, branch_id, period, collaborator_id, assignment_id, category_code, reference, owner_id)
      VALUES ($1, 'a', 'sp', '2026-04-01', $2, $3, $4, 'CORTE-UTC', 'prep')`, [inputId, worker, assignment, historicalCategory.code]);
    await db.query(`INSERT INTO erp_payroll_revision
      (input_id, period, version, event_date, quantity, status, action, acted_by, acted_at, review_reason)
      VALUES ($1, '2026-04-01', 1, '2026-04-14', 1, 'DRAFT', 'create', 'prep', '2026-04-12T23:59:59.999999Z', NULL),
             ($1, '2026-04-01', 2, '2026-04-14', 1, 'SUBMITTED', 'submit', 'prep', '2026-04-13T23:59:59.999999Z', NULL),
             ($1, '2026-04-01', 3, '2026-04-14', 1, 'APPROVED', 'review', 'officer', '2026-04-15T00:00:00Z', 'Parecer')`, [inputId]);
    const selection = { period, categoryCode: historicalCategory.code, asOf: '2026-04-14', minRevisionDays: '1',
      reviewTargetHours: '24', reviewTiming: 'WITHIN_TARGET', categorySummary: '1' };
    const report = await listPayrollReadiness(db, officer, selection);
    assert.equal(report.filters.asOf, selection.asOf);
    assert.equal(report.assignmentBasis, 'CURRENT_ASSIGNMENT');
    assert.equal(report.filteredTotal, 1);
    assert.deepEqual(report.inputs.map(row => [row.id, row.status, row.version, row.revisionAgeDays, row.reviewTiming]),
      [[inputId, 'SUBMITTED', 2, 1, 'WITHIN_TARGET']]);
    assert.equal(report.categorySummary[0].submitted, '1');
    assert.equal((await getPayrollInput(db, officer, inputId, { asOf: selection.asOf })).version, 2);
    const next = await listPayrollReadiness(db, officer, { ...selection, cursor: inputId });
    assert.equal(next.filteredTotal, report.filteredTotal);
    assert.deepEqual(next.categorySummary, report.categorySummary);
    assert.deepEqual(next.inputs, []);
    assert.equal((await listPayrollReadiness(db, officer, { ...selection, asOf: '2026-04-15' })).filteredTotal, 0);
    assert.equal((await listPayrollReadiness(db, { ...officer, branchId: 'mg' }, selection)).filteredTotal, 0);
    await assert.rejects(listPayrollReadiness(null, officer, { ...selection, asOf: '2026-02-30' }),
      { code: 'INVALID_PAYROLL_READINESS_CUTOFF' });
  });
});
