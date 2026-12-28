import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnPrivacyRequest, createPrivacyRequest, exportPrivacyRequestDossier, exportPrivacyRequestRegistry, getPrivacyRequest,
  listPrivacyRequestPage, listPrivacyRequests } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('registro exige etapas independentes e conserva somente referências opacas e datas declaradas', { skip: !url }, async t => {
  const schema = `erp_privacy_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql', './027-privacy-requests.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const intake = { id: 'intake', role: 'privacy_intake', companyId: 'co', branchId: 'main' };
  const officer = { ...intake, id: 'officer', role: 'privacy_officer' };
  const decide = { ...intake, id: 'decide', role: 'privacy_decider' };
  const closer = { ...intake, id: 'closer', role: 'privacy_closer' };
  const other = { ...intake, branchId: 'other' };
  const external = { ...intake, companyId: 'external' };
  const input = { externalReference: randomUUID(), requestType: 'ERASURE', receivedDate: '2027-02-01' };
  const create = (actor, payload = input) => transaction(db, client => createPrivacyRequest(client, actor, payload));
  await assert.rejects(create(officer), { code: 'PRIVACY_ACCESS_DENIED' });
  await assert.rejects(create(intake, { ...input, externalReference: 'email@example.invalid' }), { code: 'INVALID_PRIVACY_REFERENCE' });
  await assert.rejects(create(intake, { ...input, targetDate: '2027-01-31' }), { code: 'PRIVACY_DATE_ORDER' });
  await assert.rejects(create(intake, { ...input, receivedDate: '2027-02-30' }), { code: 'INVALID_PRIVACY_DATE' });
  const received = await create(intake, { ...input, contact: 'email@example.invalid' });
  assert.equal(received.status, 'RECEIVED');
  assert.equal(received.targetDate, null);
  const openDossier = await exportPrivacyRequestDossier(db, intake, received.id);
  assert.deepEqual(openDossier.stages, [
    { action: 'create', previousStatus: null, nextStatus: 'RECEIVED', effectiveDate: input.receivedDate, daysSincePrevious: null },
  ]);
  assert.equal(openDossier.elapsedToClosureDays, null);
  assert.equal(openDossier.closureDaysFromTarget, null);
  assert.doesNotMatch(JSON.stringify(received), /email@example.invalid/);
  await assert.rejects(create(other), { code: 'PRIVACY_REFERENCE_DUPLICATE' });
  assert.equal((await create(external)).externalReference, input.externalReference);
  assert.deepEqual(await listPrivacyRequests(db, other), []);
  await assert.rejects(getPrivacyRequest(db, other, received.id), { code: 'PRIVACY_REQUEST_NOT_FOUND' });

  const act = (actor, action, payload, id = received.id) => transaction(db, client =>
    actOnPrivacyRequest(client, actor, id, action, { effectiveDate: '2027-02-03', evidenceReference: randomUUID(), ...payload }));
  await assert.rejects(act(decide, 'decide', { decision: 'APPROVED' }), { code: 'PRIVACY_STATE_CONFLICT' });
  await assert.rejects(act({ ...officer, id: intake.id }, 'verify', { verificationOutcome: 'VERIFIED' }), { code: 'PRIVACY_SEGREGATION_REQUIRED' });
  await assert.rejects(act(officer, 'verify', { verificationOutcome: 'VERIFIED', effectiveDate: '2027-01-31' }), { code: 'PRIVACY_DATE_ORDER' });
  const race = await Promise.allSettled([1, 2].map(() => act(officer, 'verify', { verificationOutcome: 'VERIFICATION_FAILED' })));
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'PRIVACY_STATE_CONFLICT');
  await assert.rejects(act(decide, 'decide', { decision: 'APPROVED' }), { code: 'PRIVACY_VERIFICATION_REQUIRED' });
  assert.equal((await act(decide, 'decide', { decision: 'DENIED' })).status, 'DECIDED');
  await assert.rejects(act({ ...closer, id: decide.id }, 'close'), { code: 'PRIVACY_SEGREGATION_REQUIRED' });
  await assert.rejects(act(closer, 'close', { effectiveDate: '2027-02-02' }), { code: 'PRIVACY_DATE_ORDER' });
  const closed = await act(closer, 'close', { effectiveDate: '2027-02-05' });
  assert.deepEqual(closed.history.map(item => [item.action, item.effectiveDate]), [
    ['create', '2027-02-01'], ['verify', '2027-02-03'], ['decide', '2027-02-03'], ['close', '2027-02-05'],
  ]);
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.decision, 'DENIED');
  assert.equal(closed.verificationOutcome, 'VERIFICATION_FAILED');
  assert.equal(closed.closureDate, '2027-02-05');
  assert.equal(new Set(closed.history.map(item => item.actorId)).size, 4);

  const verified = await create(intake, { ...input, externalReference: randomUUID(), requestType: 'ACCESS', targetDate: '2027-02-15' });
  await act(officer, 'verify', { verificationOutcome: 'VERIFIED' }, verified.id);
  await act(decide, 'decide', { decision: 'PARTIALLY_APPROVED' }, verified.id);
  const finished = await act(closer, 'close', { effectiveDate: '2027-02-16' }, verified.id);
  assert.equal(finished.targetDate, '2027-02-15');
  assert.equal(finished.closureDate, '2027-02-16');
  assert.equal(finished.status, 'CLOSED');
  const dossier = await exportPrivacyRequestDossier(db, closer, finished.id);
  assert.deepEqual(dossier, {
    schemaVersion: 1, companyId: 'co', branchId: 'main', requestId: finished.id, requestType: 'ACCESS', status: 'CLOSED',
    receivedDate: '2027-02-01', targetDate: '2027-02-15', closureDate: '2027-02-16',
    verificationOutcome: 'VERIFIED', decision: 'PARTIALLY_APPROVED', elapsedToClosureDays: 15, closureDaysFromTarget: 1,
    stages: [
      { action: 'create', previousStatus: null, nextStatus: 'RECEIVED', effectiveDate: '2027-02-01', daysSincePrevious: null },
      { action: 'verify', previousStatus: 'RECEIVED', nextStatus: 'VERIFIED', effectiveDate: '2027-02-03', daysSincePrevious: 2 },
      { action: 'decide', previousStatus: 'VERIFIED', nextStatus: 'DECIDED', effectiveDate: '2027-02-03', daysSincePrevious: 0 },
      { action: 'close', previousStatus: 'DECIDED', nextStatus: 'CLOSED', effectiveDate: '2027-02-16', daysSincePrevious: 13 },
    ],
  });
  await assert.rejects(exportPrivacyRequestDossier(db, other, finished.id), { code: 'PRIVACY_REQUEST_NOT_FOUND' });
  await assert.rejects(exportPrivacyRequestDossier(db, external, finished.id), { code: 'PRIVACY_REQUEST_NOT_FOUND' });

  await db.query(`INSERT INTO erp_privacy_request (id, company_id, branch_id, external_reference, request_type,
    status, received_date, created_by, updated_at)
    SELECT id, 'co', 'main', id, 'ACCESS', 'RECEIVED', '2027-02-07', 'intake', now() + interval '1 day'
    FROM unnest($1::uuid[]) AS inserted(id)`, [Array.from({ length: 101 }, () => randomUUID())]);
  const unfiltered = await listPrivacyRequests(db, closer);
  assert.equal(unfiltered.length, 100);
  assert.ok(unfiltered.every(row => row.status === 'RECEIVED'));
  const pageSelection = { status: 'RECEIVED', limit: '50' };
  const first = await listPrivacyRequestPage(db, closer, pageSelection);
  const second = await listPrivacyRequestPage(db, closer, { ...pageSelection, cursor: first.nextCursor });
  const third = await listPrivacyRequestPage(db, closer, { ...pageSelection, cursor: second.nextCursor });
  assert.deepEqual([first, second, third].map(page => [page.total, page.requests.length]), [['101', 50], ['101', 50], ['101', 1]]);
  assert.equal(third.nextCursor, null);
  assert.equal(new Set([first, second, third].flatMap(page => page.requests.map(row => row.id))).size, 101);
  const exportedPage = await exportPrivacyRequestRegistry(db, closer, { ...pageSelection, cursor: first.nextCursor });
  assert.deepEqual(exportedPage.requests.map(row => row.id), second.requests.map(row => row.id));
  assert.equal(exportedPage.total, '101');
  assert.equal(exportedPage.nextCursor, second.nextCursor);
  assert.doesNotMatch(JSON.stringify(exportedPage), /externalReference|createdBy/);
  await assert.rejects(listPrivacyRequestPage(db, other, { ...pageSelection, cursor: first.nextCursor }), { code: 'INVALID_PRIVACY_PAGE_CURSOR' });
  await assert.rejects(listPrivacyRequestPage(null, closer, { limit: '101' }), { code: 'INVALID_PRIVACY_PAGE_LIMIT' });
  const closedRequests = await listPrivacyRequests(db, closer, { status: 'CLOSED' });
  assert.deepEqual(closedRequests.map(row => row.id).sort(), [closed.id, finished.id].sort());
  const closureSelection = { closedFrom: '2027-02-16', closedTo: '2027-02-16', limit: '1', summary: '1' };
  const closurePage = await listPrivacyRequestPage(db, closer, closureSelection);
  assert.deepEqual(closurePage.requests.map(row => row.id), [finished.id]);
  assert.equal(closurePage.total, '1');
  assert.deepEqual(closurePage.summary, [{ status: 'CLOSED', targetStatus: 'CLOSED_AFTER_TARGET', count: '1' }]);
  const closureFile = await exportPrivacyRequestRegistry(db, closer, closureSelection);
  assert.deepEqual(closureFile.filters, { status: null, requestType: null, ...closureSelection, limit: 1 });
  assert.deepEqual(closureFile.summary, closurePage.summary);
  const resolutionSelection = { ...closureSelection, minResolutionDays: '15' };
  const resolutionPage = await listPrivacyRequestPage(db, closer, resolutionSelection);
  assert.equal(resolutionPage.requests[0].resolutionDays, 15);
  assert.deepEqual(resolutionPage.resolutionSummary, [{ requestType: finished.requestType, count: '1',
    minimumDays: '15', averageDays: '15', maximumDays: '15', withinTarget: '0', afterTarget: '1', withoutTarget: '0' }]);
  const resolutionFile = await exportPrivacyRequestRegistry(db, closer, resolutionSelection);
  assert.equal(resolutionFile.filters.minResolutionDays, 15);
  assert.equal(resolutionFile.requests[0].resolutionDays, 15);
  assert.deepEqual(resolutionFile.resolutionSummary, resolutionPage.resolutionSummary);
  assert.doesNotMatch(JSON.stringify(resolutionFile), /externalReference|createdBy|evidenceReference/);
  assert.deepEqual((await listPrivacyRequestPage(db, other, resolutionSelection)).resolutionSummary, []);
  assert.deepEqual((await listPrivacyRequestPage(db, closer, { ...closureSelection, minResolutionDays: '16' })).requests, []);
  const allResolutions = await listPrivacyRequestPage(db, closer, { status: 'CLOSED', resolution: '1', limit: '1' });
  const nextResolution = await listPrivacyRequestPage(db, closer, { status: 'CLOSED', resolution: '1', limit: '1', cursor: allResolutions.nextCursor });
  assert.deepEqual(allResolutions.resolutionSummary, nextResolution.resolutionSummary);
  await assert.rejects(listPrivacyRequestPage(null, closer, { minResolutionDays: '-1' }), { code: 'INVALID_PRIVACY_MIN_RESOLUTION_DAYS' });
  const receiptSelection = { receivedFrom: finished.receivedDate, receivedTo: finished.receivedDate, summary: '1', limit: '1', requestId: finished.id };
  const receiptPage = await listPrivacyRequestPage(db, closer, receiptSelection);
  assert.deepEqual(receiptPage.requests.map(row => row.id), [finished.id]);
  assert.equal(receiptPage.total, '1');
  const receiptFile = await exportPrivacyRequestRegistry(db, closer, receiptSelection);
  assert.deepEqual(receiptFile.summary, receiptPage.summary);
  assert.deepEqual(receiptFile.filters, { status: null, requestType: null, ...receiptSelection, limit: 1 });
  assert.doesNotMatch(JSON.stringify(receiptFile), /externalReference|createdBy/);
  assert.deepEqual((await listPrivacyRequestPage(db, other, receiptSelection)).requests, []);
  await assert.rejects(listPrivacyRequestPage(null, closer, { receivedFrom: '2027-03-01', receivedTo: '2027-02-28' }),
    { code: 'INVALID_PRIVACY_RECEIPT_WINDOW' });
  assert.deepEqual((await listPrivacyRequestPage(db, other, closureSelection)).requests, []);
  assert.deepEqual((await listPrivacyRequestPage(db, closer, { ...closureSelection, status: 'RECEIVED' })).requests, []);
  await assert.rejects(listPrivacyRequests(null, closer, { closedFrom: '2027-02-17', closedTo: '2027-02-16' }),
    { code: 'INVALID_PRIVACY_CLOSURE_WINDOW' });
  const { id: branchRequestId } = await create(other, { ...input, externalReference: randomUUID() });
  assert.deepEqual((await listPrivacyRequests(db, other, { requestType: 'ERASURE' })).map(row => row.id), [branchRequestId]);
  assert.deepEqual((await listPrivacyRequests(db, closer, { requestType: 'ERASURE' })).map(row => row.id), [closed.id]);
  assert.deepEqual((await listPrivacyRequests(db, closer, { status: 'CLOSED', requestType: 'ACCESS' })).map(row => row.id), [finished.id]);
  assert.deepEqual(await listPrivacyRequests(db, closer, { status: 'RECEIVED', requestType: 'ERASURE' }), []);
  await assert.rejects(listPrivacyRequests(db, closer, { requestType: 'INVALID' }), { code: 'INVALID_PRIVACY_TYPE' });
  assert.deepEqual(await listPrivacyRequests(db, other, { status: 'CLOSED' }), []);
  assert.deepEqual(await listPrivacyRequests(db, external, { status: 'CLOSED' }), []);
  await assert.rejects(listPrivacyRequests(db, closer, { status: 'INVALID' }), { code: 'INVALID_PRIVACY_STATUS' });
  await assert.rejects(listPrivacyRequests(db, { ...closer, role: 'controller' }, { status: 'CLOSED' }), { code: 'PRIVACY_ACCESS_DENIED' });

  const filters = { status: 'CLOSED', requestType: 'ACCESS' };
  assert.deepEqual(await exportPrivacyRequestRegistry(db, closer, filters), {
    schemaVersion: 1, filters, truncated: false,
    requests: [{ id: finished.id, requestType: 'ACCESS', status: 'CLOSED', receivedDate: '2027-02-01',
      targetDate: '2027-02-15', verificationDate: '2027-02-03', decisionDate: '2027-02-03', closureDate: '2027-02-16',
      targetStatus: 'CLOSED_AFTER_TARGET' }],
  });
  const fullExport = await exportPrivacyRequestRegistry(db, closer);
  const targetFilters = { requestId: finished.id.toUpperCase(), targetFrom: '2027-02-15', targetTo: '2027-02-15' };
  const datedRequests = await listPrivacyRequests(db, closer, targetFilters);
  assert.deepEqual(datedRequests.map(row => row.id), [finished.id]);
  const dueOnTarget = await listPrivacyRequests(db, closer, { targetFrom: '2027-02-15', targetTo: '2027-02-15' });
  assert.ok(dueOnTarget.some(row => row.id === finished.id));
  assert.ok(dueOnTarget.every(row => row.targetDate === '2027-02-15'));
  const datedExport = await exportPrivacyRequestRegistry(db, closer, targetFilters);
  assert.deepEqual(datedExport.filters, { status: null, requestType: null, ...targetFilters, requestId: finished.id });
  assert.deepEqual(datedExport.requests, (await exportPrivacyRequestRegistry(db, closer, filters)).requests);
  const lateClosure = { ...filters, targetStatus: 'CLOSED_AFTER_TARGET' };
  assert.deepEqual((await listPrivacyRequests(db, closer, lateClosure)).map(row => row.id), [finished.id]);
  assert.deepEqual(await exportPrivacyRequestRegistry(db, closer, lateClosure), {
    ...await exportPrivacyRequestRegistry(db, closer, filters), filters: lateClosure,
  });
  assert.deepEqual((await listPrivacyRequests(db, closer, { status: 'CLOSED', targetStatus: 'NO_TARGET' })).map(row => row.id), [closed.id]);
  assert.deepEqual(await listPrivacyRequests(db, other, lateClosure), []);
  assert.deepEqual(await listPrivacyRequests(db, other, targetFilters), []);
  assert.deepEqual(await listPrivacyRequests(db, closer, { ...targetFilters, targetTo: '2027-02-28', targetFrom: '2027-02-16' }), []);
  await assert.rejects(listPrivacyRequests(db, closer, { targetFrom: '2027-03-01', targetTo: '2027-02-28' }), { code: 'INVALID_PRIVACY_TARGET_WINDOW' });
  await assert.rejects(listPrivacyRequests(db, closer, { requestId: `${finished.id}\n` }), { code: 'INVALID_PRIVACY_REFERENCE' });
  assert.deepEqual(fullExport.filters, { status: null, requestType: null });
  assert.equal(fullExport.truncated, true);
  assert.deepEqual(fullExport.requests.map(row => row.id), unfiltered.map(row => row.id));
  assert.deepEqual((await exportPrivacyRequestRegistry(db, other, filters)).requests, []);
  assert.deepEqual((await exportPrivacyRequestRegistry(db, external, filters)).requests, []);
  await assert.rejects(exportPrivacyRequestRegistry(db, { ...closer, role: 'controller' }), { code: 'PRIVACY_ACCESS_DENIED' });
  await assert.rejects(exportPrivacyRequestRegistry(db, closer, { status: 'INVALID' }), { code: 'INVALID_PRIVACY_STATUS' });
  await assert.rejects(exportPrivacyRequestRegistry(db, closer, { requestType: 'INVALID' }), { code: 'INVALID_PRIVACY_TYPE' });
  await assert.rejects(listPrivacyRequests(null, closer, { targetStatus: 'INVALID' }), { code: 'INVALID_PRIVACY_TARGET_STATUS' });
  const { rows: [{ today }] } = await db.query("SELECT to_char(now() AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS today");
  for (const [targetDate, targetStatus] of [['2000-01-02', 'OVERDUE'], [today, 'DUE_TODAY'], ['9999-12-31', 'UPCOMING']]) {
    const pending = await create(intake, { ...input, externalReference: randomUUID(), receivedDate: '2000-01-01', targetDate });
    const selected = await listPrivacyRequests(db, closer, { targetStatus, status: 'RECEIVED', requestId: pending.id });
    assert.deepEqual(selected.map(row => [row.id, row.targetStatus]), [[pending.id, targetStatus]]);
  }

  const baseline = new Date(`${today}T00:00:00Z`).getTime();
  const age = from => (baseline - Date.parse(from)) / 86_400_000;
  const older = await create(intake, { ...input, externalReference: randomUUID(), receivedDate: '1990-01-01' });
  const staged = await create(intake, { ...input, externalReference: randomUUID(), receivedDate: '1990-04-01' });
  await act(officer, 'verify', { effectiveDate: '1990-11-01', verificationOutcome: 'VERIFIED' }, staged.id);
  const verification = await listPrivacyRequests(db, officer, { requestId: staged.id, stageAge: '1' });
  assert.equal(verification[0].stageAgeDays, age('1990-11-01'));
  await act(decide, 'decide', { effectiveDate: '1991-01-01', decision: 'APPROVED' }, staged.id);
  const agedSelection = { minStageDays: String(age('1991-01-01')), limit: '1' };
  const agedPage = await listPrivacyRequestPage(db, closer, agedSelection);
  assert.equal(agedPage.total, '2');
  assert.equal(agedPage.requests[0].id, staged.id);
  assert.equal(agedPage.requests[0].stageAgeDays, age('1991-01-01'));
  const agedNext = await exportPrivacyRequestRegistry(db, closer, { ...agedSelection, cursor: agedPage.nextCursor });
  assert.equal(agedNext.total, '2');
  assert.equal(agedNext.nextCursor, null);
  assert.equal(agedNext.requests[0].id, older.id);
  assert.equal(agedNext.requests[0].stageAgeDays, age('1990-01-01'));
  assert.equal(agedNext.filters.minStageDays, age('1991-01-01'));
  assert.doesNotMatch(JSON.stringify(agedNext), /externalReference|createdBy|evidenceReference/);
  assert.deepEqual((await listPrivacyRequestPage(db, other, agedSelection)).requests, []);
  const summarySelection = { ...agedSelection, summary: '1' };
  const summarized = await listPrivacyRequestPage(db, closer, summarySelection);
  assert.equal(summarized.requests.length, 1);
  assert.deepEqual(summarized.summary.map(row => [row.status, row.count]), [['DECIDED', '1'], ['RECEIVED', '1']]);
  const summarizedExport = await exportPrivacyRequestRegistry(db, closer, { ...summarySelection, cursor: summarized.nextCursor });
  assert.deepEqual(summarizedExport.summary, summarized.summary);
  assert.equal(summarizedExport.filters.summary, '1');
  assert.doesNotMatch(JSON.stringify(summarizedExport), /externalReference|createdBy|evidenceReference/);
  assert.deepEqual((await listPrivacyRequestPage(db, other, summarySelection)).summary, []);
  await assert.rejects(listPrivacyRequestPage(null, closer, { summary: '0' }), { code: 'INVALID_PRIVACY_SUMMARY' });
  assert.equal((await listPrivacyRequests(db, closer, { requestId: closed.id, stageAge: '1' }))[0].stageAgeDays, null);
  const future = await create(intake, { ...input, externalReference: randomUUID(), receivedDate: '9999-12-31' });
  const stageSelection = { ...agedSelection, stageSummary: '1' };
  const stagePage = await listPrivacyRequestPage(db, closer, stageSelection);
  assert.deepEqual(stagePage.stageSummary.map(row => [row.status, row.count, row.measuredCount, row.averageDays, row.maximumDays]), [
    ['DECIDED', '1', '1', String(age('1991-01-01')), String(age('1991-01-01'))],
    ['RECEIVED', '1', '1', String(age('1990-01-01')), String(age('1990-01-01'))],
  ]);
  const stageExport = await exportPrivacyRequestRegistry(db, closer, { ...stageSelection, cursor: stagePage.nextCursor });
  assert.deepEqual(stageExport.stageSummary, stagePage.stageSummary);
  assert.equal(stageExport.filters.stageSummary, '1');
  assert.deepEqual((await listPrivacyRequestPage(db, other, stageSelection)).stageSummary, []);
  const futureStage = await listPrivacyRequestPage(db, closer, { requestId: future.id, stageSummary: '1' });
  assert.deepEqual(futureStage.stageSummary, [{ status: 'RECEIVED', count: '1', measuredCount: '0', overdueCount: '0',
    minimumDays: null, averageDays: null, maximumDays: null }]);
  assert.equal(futureStage.requests[0].stageAgeDays, null);
  assert.deepEqual((await listPrivacyRequestPage(db, closer, { requestId: closed.id, stageSummary: '1' })).stageSummary, []);
  await assert.rejects(listPrivacyRequestPage(null, closer, { stageSummary: '0' }), { code: 'INVALID_PRIVACY_STAGE_SUMMARY' });
  assert.equal((await listPrivacyRequests(db, closer, { requestId: future.id, stageAge: '1' }))[0].stageAgeDays, null);
  assert.deepEqual(await listPrivacyRequests(db, closer, { requestId: future.id, minStageDays: '0' }), []);
  assert.equal((await listPrivacyRequests(db, closer, { requestId: older.id }))[0].stageAgeDays, undefined);
  await assert.rejects(listPrivacyRequests(null, closer, { stageAge: '0' }), { code: 'INVALID_PRIVACY_STAGE_AGE' });
  await assert.rejects(listPrivacyRequests(null, closer, { minStageDays: '-1' }), { code: 'INVALID_PRIVACY_MIN_STAGE_DAYS' });
});
