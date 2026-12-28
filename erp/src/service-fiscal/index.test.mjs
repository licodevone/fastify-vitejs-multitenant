import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnServiceFiscalDraft, createServiceFiscalDraft, createServiceFiscalProfile, exportServiceFiscalDrafts,
  exportServiceFiscalProfiles, getServiceFiscalDraftDossier, inspectServiceFiscalDraft, listServiceFiscalRegistry } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('simulação de serviços fixa versão municipal, cliente de cadastro e trilha de revisão', { skip: !url }, async t => {
  const schema = `erp_service_fiscal_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', './028-service-fiscal-drafts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const [customerId, externalId] = [randomUUID(), randomUUID()];
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1, 'co', 'Cliente de teste', '04252011000110', 'customer'), ($2, 'other', 'Externo', '04252011000110', 'customer')`,
  [customerId, externalId]);
  const biller = { companyId: 'co', branchId: 'main', id: 'billing', role: 'billing' };
  const reviewer = { ...biller, id: 'reviewer', role: 'fiscal_reviewer' };
  const external = { ...reviewer, companyId: 'other' };
  const remote = { ...reviewer, branchId: 'other' };
  const profileInput = { municipalityCode: '3550308', municipalityName: 'São Paulo', authorityLabel: 'Referência de teste',
    integrationModel: 'NATIONAL_SANDBOX' };
  const register = (actor, profile) => transaction(db, client => createServiceFiscalProfile(client, actor, profile));
  const create = (actor, payload) => transaction(db, client => createServiceFiscalDraft(client, actor, payload));
  const act = (actor, id, action) => transaction(db, client =>
    actOnServiceFiscalDraft(client, actor, id, action, { reason: 'Revisão interna da simulação' }));

  await assert.rejects(register(biller, profileInput), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  await assert.rejects(register(reviewer, { ...profileInput, municipalityCode: '123' }), { code: 'INVALID_SERVICE_FISCAL_PROFILE' });
  await assert.rejects(register(reviewer, { ...profileInput, integrationModel: 'PRODUCTION' }), { code: 'INVALID_SERVICE_FISCAL_PROFILE' });
  const [first, second] = (await Promise.all([register(reviewer, profileInput), register(reviewer, profileInput)]))
    .sort((left, right) => left.version - right.version);
  assert.deepEqual([first.version, second.version], [1, 2]);
  const input = { profileId: second.id, customerId, reference: 'SERV-01', description: 'Serviço fictício',
    performedOn: '2026-12-20', amountMinor: Number.MAX_SAFE_INTEGER };
  await assert.rejects(create(biller, { ...input, profileId: first.id }), { code: 'SERVICE_FISCAL_PROFILE_STALE' });
  await assert.rejects(create({ ...biller, branchId: 'other' }, input), { code: 'SERVICE_FISCAL_PROFILE_NOT_FOUND' });
  await assert.rejects(create(biller, { ...input, customerId: externalId }), { code: 'SERVICE_FISCAL_CUSTOMER_UNAVAILABLE' });
  await assert.rejects(create(biller, { ...input, environment: 'production' }), { code: 'INVALID_SERVICE_FISCAL_FIELDS' });

  const attempts = await Promise.allSettled([create(biller, input), create(biller, { ...input, reference: 'serv-01' })]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'SERVICE_FISCAL_DUPLICATE_REFERENCE');
  const draft = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(draft.customer.taxId, '04252011000110');
  assert.equal(draft.amountMinor, Number.MAX_SAFE_INTEGER);
  assert.equal(draft.environment, 'sandbox');
  assert.equal(draft.verification, 'unverified');
  assert.equal(draft.profile.version, 2);
  const preflight = await inspectServiceFiscalDraft(db, reviewer, draft.id);
  const preparedEvent = { action: 'PREPARED', actorId: biller.id, occurredAt: draft.createdAt.toISOString() };
  const dossier = await getServiceFiscalDraftDossier(db, biller, draft.id.toUpperCase());
  assert.deepEqual(dossier, { schemaVersion: 1, draft: {
    id: draft.id, status: 'DRAFT', performedOn: draft.performedOn, municipalityCode: '3550308', profileVersion: 2,
    integrationModel: draft.profile.integrationModel, environment: 'sandbox', verification: 'unverified', profileId: draft.profile.id,
  }, events: [preparedEvent] });
  assert.deepEqual(preflight, {
    schemaVersion: 1, draftId: draft.id, status: 'DRAFT', environment: 'sandbox', verification: 'unverified',
    municipalProfile: { municipalityCode: '3550308', recordedVersion: 2, currentVersion: 2, status: 'CURRENT' },
    customer: { recordedVersion: 1, currentVersion: 1, status: 'CURRENT' }, canReview: true,
  });
  assert.deepEqual(await inspectServiceFiscalDraft(db, biller, draft.id), { ...preflight, canReview: false });
  assert.deepEqual(await inspectServiceFiscalDraft(db, { ...reviewer, id: biller.id }, draft.id), { ...preflight, canReview: false });
  for (const actor of [remote, external]) {
    await assert.rejects(inspectServiceFiscalDraft(db, actor, draft.id), { code: 'SERVICE_FISCAL_DRAFT_NOT_FOUND' });
    await assert.rejects(getServiceFiscalDraftDossier(db, actor, draft.id), { code: 'SERVICE_FISCAL_DRAFT_NOT_FOUND' });
  }
  await assert.rejects(inspectServiceFiscalDraft(db, { ...biller, role: 'requester' }, draft.id), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  await assert.rejects(getServiceFiscalDraftDossier(db, { ...biller, role: 'requester' }, draft.id), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  await assert.rejects(getServiceFiscalDraftDossier(db, reviewer, 'invalido'), { code: 'SERVICE_FISCAL_DRAFT_NOT_FOUND' });
  assert.deepEqual(await listServiceFiscalRegistry(db, external), { profiles: [], drafts: [] });
  assert.deepEqual(await listServiceFiscalRegistry(db, remote), { profiles: [], drafts: [] });
  await assert.rejects(act({ ...reviewer, id: biller.id }, draft.id, 'ready'), { code: 'SERVICE_FISCAL_SEGREGATION' });
  const ready = await act(reviewer, draft.id, 'ready');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.verification, 'unverified');
  assert.deepEqual(ready.profile, draft.profile);
  assert.deepEqual(await inspectServiceFiscalDraft(db, reviewer, draft.id), { ...preflight, status: 'READY', canReview: false });
  const archived = await act(reviewer, draft.id, 'cancel');
  assert.equal(archived.reviewedBy, reviewer.id);
  assert.deepEqual(await getServiceFiscalDraftDossier(db, reviewer, draft.id), {
    ...dossier, draft: { ...dossier.draft, status: 'CANCELLED' },
    events: [preparedEvent, { action: 'REVIEWED', actorId: reviewer.id, occurredAt: ready.reviewedAt.toISOString() },
      { action: 'CANCELLED', actorId: reviewer.id, occurredAt: archived.cancelledAt.toISOString() }],
  });

  const staleProfile = await create(biller, { ...input, reference: 'SERV-02', performedOn: '2026-12-19' });
  const third = await register(reviewer, { ...profileInput, integrationModel: 'MUNICIPAL_SANDBOX' });
  const staleProfileReport = await inspectServiceFiscalDraft(db, reviewer, staleProfile.id);
  assert.deepEqual(staleProfileReport.municipalProfile, { ...preflight.municipalProfile, currentVersion: 3, status: 'STALE' });
  assert.equal(staleProfileReport.canReview, false);
  await assert.rejects(act(reviewer, staleProfile.id, 'ready'), { code: 'SERVICE_FISCAL_PROFILE_STALE' });
  assert.equal((await act(reviewer, staleProfile.id, 'cancel')).status, 'CANCELLED');
  const obsoleteDossier = await getServiceFiscalDraftDossier(db, biller, staleProfile.id);
  assert.equal(obsoleteDossier.draft.profileId, staleProfile.profile.id);
  assert.equal(obsoleteDossier.draft.profileVersion, 2);
  assert.deepEqual(obsoleteDossier.events.map(event => event.action), ['PREPARED', 'CANCELLED']);
  const staleCustomer = await create(biller, { ...input, profileId: third.id, reference: 'SERV-03' });
  await db.query('UPDATE erp_partner SET version = 2 WHERE id = $1', [customerId]);
  const changedCustomerReport = await inspectServiceFiscalDraft(db, reviewer, staleCustomer.id);
  assert.deepEqual(changedCustomerReport.customer, { recordedVersion: 1, currentVersion: 2, status: 'CHANGED' });
  assert.equal(changedCustomerReport.canReview, false);
  await assert.rejects(act(reviewer, staleCustomer.id, 'ready'), { code: 'SERVICE_FISCAL_CUSTOMER_STALE' });
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [customerId]);
  const unavailableCustomerReport = await inspectServiceFiscalDraft(db, reviewer, staleCustomer.id);
  assert.deepEqual(unavailableCustomerReport.customer, { recordedVersion: 1, currentVersion: null, status: 'UNAVAILABLE' });
  assert.equal(unavailableCustomerReport.canReview, false);

  await db.query(`INSERT INTO erp_service_fiscal_draft
    (id, company_id, branch_id, profile_id, customer_snapshot, reference, description, performed_on,
     amount_minor, currency, environment, verification, status, created_by, created_at)
    SELECT gen_random_uuid(), source.company_id, source.branch_id, source.profile_id, source.customer_snapshot,
      'FILA-' || entry, source.description, source.performed_on, source.amount_minor, source.currency,
      source.environment, source.verification, 'DRAFT', source.created_by, source.created_at + interval '1 day'
    FROM erp_service_fiscal_draft source CROSS JOIN generate_series(1, 100) entry WHERE source.id = $1`, [staleCustomer.id]);
  const unfiltered = await listServiceFiscalRegistry(db, biller);
  assert.equal(unfiltered.drafts.length, 100);
  assert.ok(unfiltered.drafts.every(row => row.status === 'DRAFT'));
  const cancelled = await listServiceFiscalRegistry(db, reviewer, { status: 'CANCELLED' });
  assert.deepEqual(cancelled.drafts.map(row => row.id).sort(), [draft.id, staleProfile.id].sort());
  assert.deepEqual(cancelled.profiles, unfiltered.profiles);
  const supersededSelection = { status: 'CANCELLED', profileState: 'SUPERSEDED', limit: '1' };
  const superseded = await listServiceFiscalRegistry(db, reviewer, supersededSelection);
  assert.equal(superseded.filteredCount, '2');
  assert.equal(superseded.drafts[0].profileState, 'SUPERSEDED');
  const supersededNextSelection = { ...supersededSelection, cursor: superseded.nextCursor };
  const supersededNext = await listServiceFiscalRegistry(db, reviewer, supersededNextSelection);
  assert.equal(supersededNext.filteredCount, '2');
  assert.equal(supersededNext.nextCursor, null);
  assert.deepEqual([superseded.drafts[0].id, supersededNext.drafts[0].id].sort(), [draft.id, staleProfile.id].sort());
  const supersededExport = await exportServiceFiscalDrafts(db, reviewer, supersededNextSelection);
  assert.equal(supersededExport.filters.profileState, 'SUPERSEDED');
  assert.equal(supersededExport.drafts[0].id, supersededNext.drafts[0].id);
  assert.equal(supersededExport.drafts[0].profileState, 'SUPERSEDED');
  assert.equal(supersededExport.drafts[0].customer, undefined);
  const current = await listServiceFiscalRegistry(db, reviewer, { profileState: 'CURRENT', limit: '1' });
  assert.equal(current.filteredCount, '101');
  assert.equal(current.drafts[0].profileState, 'CURRENT');
  assert.equal(current.drafts[0].profile.id, third.id);
  assert.equal((await listServiceFiscalRegistry(db, remote, supersededSelection)).filteredCount, '0');
  const summarySelection = { limit: '1', summary: '1' };
  const firstSummary = await listServiceFiscalRegistry(db, reviewer, summarySelection);
  assert.deepEqual(firstSummary.summary, [
    { status: 'CANCELLED', integrationModel: 'NATIONAL_SANDBOX', profileState: 'SUPERSEDED', count: '2' },
    { status: 'DRAFT', integrationModel: 'MUNICIPAL_SANDBOX', profileState: 'CURRENT', count: '101' },
  ]);
  assert.equal(firstSummary.drafts.length, 1);
  const nextSummary = await exportServiceFiscalDrafts(db, reviewer, { ...summarySelection, cursor: firstSummary.nextCursor });
  assert.deepEqual(nextSummary.summary, firstSummary.summary);
  assert.deepEqual((await listServiceFiscalRegistry(db, remote, summarySelection)).summary, []);
  assert.deepEqual((await listServiceFiscalRegistry(db, external, summarySelection)).summary, []);
  await assert.rejects(listServiceFiscalRegistry(null, reviewer, { summary: '0' }), { code: 'INVALID_SERVICE_FISCAL_DRAFT_SUMMARY' });
  await assert.rejects(listServiceFiscalRegistry(null, reviewer, { profileState: 'UNKNOWN' }),
    { code: 'INVALID_SERVICE_FISCAL_DRAFT_PROFILE_STATE' });
  const exported = await exportServiceFiscalProfiles(db, biller);
  assert.deepEqual(exported, { schemaVersion: 1, profiles: unfiltered.profiles.map(({ createdBy, createdAt, ...profile }) => profile) });
  assert.deepEqual(exported.profiles.map(({ version, current }) => [version, current]), [[3, true], [2, false], [1, false]]);
  assert.deepEqual(await exportServiceFiscalProfiles(db, reviewer), exported);
  assert.deepEqual(await exportServiceFiscalProfiles(db, remote), { schemaVersion: 1, profiles: [] });
  assert.deepEqual(await exportServiceFiscalProfiles(db, external), { schemaVersion: 1, profiles: [] });
  await assert.rejects(exportServiceFiscalProfiles(db, { ...biller, role: 'requester' }), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  assert.deepEqual(await listServiceFiscalRegistry(db, remote, { status: 'CANCELLED' }), { profiles: [], drafts: [] });
  assert.deepEqual(await listServiceFiscalRegistry(db, external, { status: 'CANCELLED' }), { profiles: [], drafts: [] });
  await assert.rejects(listServiceFiscalRegistry(db, biller, { status: '' }), { code: 'INVALID_SERVICE_FISCAL_STATUS' });

  const metadata = ({ id, status, performedOn, profile, environment, verification, createdAt, reviewedAt, cancelledAt }) => ({
    id, status, performedOn, municipalityCode: profile.municipalityCode, profileVersion: profile.version,
    integrationModel: profile.integrationModel, environment, verification, createdAt, reviewedAt, cancelledAt,
  });
  assert.deepEqual(await exportServiceFiscalDrafts(db, biller), {
    schemaVersion: 1, filters: { status: null }, drafts: unfiltered.drafts.map(metadata), truncated: true,
  });
  const firstPage = await listServiceFiscalRegistry(db, biller, { limit: '99' });
  assert.equal(firstPage.filteredCount, '103');
  assert.deepEqual(firstPage.drafts, unfiltered.drafts.slice(0, 99));
  assert.equal(firstPage.nextCursor, firstPage.drafts.at(-1).id);
  const pageSelection = { limit: '99', cursor: firstPage.nextCursor.toUpperCase() };
  const lastPage = await listServiceFiscalRegistry(db, biller, pageSelection);
  assert.equal(lastPage.filteredCount, firstPage.filteredCount);
  assert.equal(lastPage.nextCursor, null);
  assert.equal(lastPage.drafts.length, 4);
  assert.equal(lastPage.drafts[0].id, unfiltered.drafts.at(-1).id);
  assert.equal(new Set([...firstPage.drafts, ...lastPage.drafts].map(row => row.id)).size, 103);
  assert.deepEqual(await exportServiceFiscalDrafts(db, biller, pageSelection), {
    schemaVersion: 1, filters: { status: null, limit: 99, cursor: firstPage.nextCursor },
    drafts: lastPage.drafts.map(metadata), truncated: false, filteredCount: '103', nextCursor: null,
  });
  assert.deepEqual((await listServiceFiscalRegistry(db, biller, { ...pageSelection, status: 'CANCELLED' })).drafts, cancelled.drafts);
  await assert.rejects(listServiceFiscalRegistry(db, remote, pageSelection), { code: 'INVALID_SERVICE_FISCAL_DRAFT_CURSOR' });
  await assert.rejects(listServiceFiscalRegistry(null, biller, { limit: '101' }), { code: 'INVALID_SERVICE_FISCAL_DRAFT_LIMIT' });
  const filters = { status: 'CANCELLED' };
  assert.deepEqual(await exportServiceFiscalDrafts(db, reviewer, filters), {
    schemaVersion: 1, filters, drafts: cancelled.drafts.map(metadata), truncated: false,
  });
  const selected = { municipalityCode: '3550308', integrationModel: 'NATIONAL_SANDBOX',
    performedFrom: '2026-12-19', performedTo: '2026-12-20' };
  assert.deepEqual(await listServiceFiscalRegistry(db, reviewer, selected), cancelled);
  assert.deepEqual(await exportServiceFiscalDrafts(db, reviewer, selected), {
    schemaVersion: 1, filters: { status: null, ...selected }, drafts: cancelled.drafts.map(metadata), truncated: false,
  });
  const sameDay = await listServiceFiscalRegistry(db, reviewer, { ...selected, performedFrom: '2026-12-20' });
  assert.deepEqual(sameDay.drafts.map(row => row.id), [draft.id]);
  assert.deepEqual((await listServiceFiscalRegistry(db, reviewer, { ...selected, municipalityCode: '3304557' })).drafts, []);
  assert.deepEqual(await listServiceFiscalRegistry(db, remote, selected), { profiles: [], drafts: [] });
  await assert.rejects(listServiceFiscalRegistry(db, biller, { municipalityCode: '3550308\n' }),
    { code: 'INVALID_SERVICE_FISCAL_DRAFT_PROFILE_FILTER' });
  await assert.rejects(exportServiceFiscalDrafts(db, reviewer, { performedFrom: '2026-12-21', performedTo: '2026-12-20' }),
    { code: 'INVALID_SERVICE_FISCAL_DRAFT_DATE_RANGE' });
  for (const actor of [remote, external]) {
    assert.deepEqual(await exportServiceFiscalDrafts(db, actor, filters), { schemaVersion: 1, filters, drafts: [], truncated: false });
  }
  await assert.rejects(exportServiceFiscalDrafts(db, { ...biller, role: 'requester' }), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  await assert.rejects(exportServiceFiscalDrafts(db, reviewer, { status: '' }), { code: 'INVALID_SERVICE_FISCAL_STATUS' });
  await db.query(`UPDATE erp_service_fiscal_profile SET created_at = CASE WHEN id = $1 THEN
    '2002-01-01T00:00:00Z'::timestamptz ELSE '2002-01-03T00:00:00Z'::timestamptz END WHERE id IN ($1, $2)`,
  [draft.profile.id, third.id]);
  await db.query(`UPDATE erp_service_fiscal_draft SET created_at = '2002-01-01T23:59:59.999999Z',
    reviewed_at = '2002-01-02T00:00:00Z', cancelled_at = '2002-01-03T00:00:00Z' WHERE id = $1`, [draft.id]);
  const beforeReviewSelection = { asOf: '2002-01-01', status: 'DRAFT', profileState: 'CURRENT', limit: '1' };
  const beforeReview = await listServiceFiscalRegistry(db, reviewer, beforeReviewSelection);
  assert.equal(beforeReview.filteredCount, '1');
  assert.equal(beforeReview.asOf, beforeReviewSelection.asOf);
  assert.deepEqual(beforeReview.drafts.map(row => [row.id, row.status, row.reviewedAt, row.reviewReason, row.cancelledAt, row.cancelledBy]),
    [[draft.id, 'DRAFT', null, null, null, null]]);
  const readyHistorically = await exportServiceFiscalDrafts(db, reviewer, { asOf: '2002-01-02', status: 'READY', profileState: 'CURRENT' });
  assert.deepEqual(readyHistorically.drafts.map(row => [row.id, row.status, row.reviewedAt.toISOString(), row.cancelledAt]),
    [[draft.id, 'READY', '2002-01-02T00:00:00.000Z', null]]);
  assert.doesNotMatch(JSON.stringify(readyHistorically), /customer|reviewReason|cancelledBy/);
  const cancelledHistorically = await exportServiceFiscalDrafts(db, reviewer, { asOf: '2002-01-03', status: 'CANCELLED', profileState: 'SUPERSEDED' });
  assert.deepEqual(cancelledHistorically.drafts.map(row => row.id), [draft.id]);
  const historicalSummary = await listServiceFiscalRegistry(db, reviewer, { asOf: '2002-01-02', summary: '1' });
  assert.deepEqual(historicalSummary.summary, [
    { status: 'READY', integrationModel: 'NATIONAL_SANDBOX', profileState: 'CURRENT', count: '1' },
  ]);
  assert.equal((await listServiceFiscalRegistry(db, remote, beforeReviewSelection)).filteredCount, '0');
  await assert.rejects(listServiceFiscalRegistry(db, reviewer, { ...beforeReviewSelection, cursor: staleCustomer.id }),
    { code: 'INVALID_SERVICE_FISCAL_DRAFT_CURSOR' });
  await assert.rejects(listServiceFiscalRegistry(null, reviewer, { asOf: '2002-02-29' }), { code: 'INVALID_SERVICE_FISCAL_DRAFT_CUTOFF' });
});
