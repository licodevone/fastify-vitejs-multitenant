import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnAsset, createAsset, exportAssetDossier, exportAssetRegistry, exportAssetSchedule, getAsset, getAssetSchedule,
  listAssetRegistry, listAssets, projectDepreciation } from './index.mjs';

const pureAsset = {
  id: 'fixture', currency: 'BRL', acquisitionAmountMinor: 130, residualAmountMinor: 30,
  usefulLifeMonths: 3, activationDate: '2026-12-17',
};

test('depreciação mensal conserva unidades menores, atravessa ano e atinge o residual', () => {
  const schedule = projectDepreciation(pureAsset);
  assert.equal(schedule.method, 'STRAIGHT_LINE_MONTHLY');
  assert.deepEqual(schedule.periods.map(({ period, depreciationMinor }) => [period, depreciationMinor]),
    [['2026-12', 34], ['2027-01', 33], ['2027-02', 33]]);
  assert.equal(schedule.projectedDepreciationMinor, 100);
  assert.equal(schedule.projectedBookValueMinor, 30);
  const max = projectDepreciation({ ...pureAsset, acquisitionAmountMinor: Number.MAX_SAFE_INTEGER, residualAmountMinor: 1 });
  assert.equal(max.projectedDepreciationMinor, Number.MAX_SAFE_INTEGER - 1);
  assert.equal(max.projectedBookValueMinor, 1);
});

test('baixa exclui o seu mês e cadastro em rascunho não projeta depreciação', () => {
  const disposed = projectDepreciation({ ...pureAsset, disposalDate: '2027-02-01' });
  assert.equal(disposed.periods.length, 2);
  assert.equal(disposed.projectedDepreciationMinor, 67);
  assert.equal(disposed.projectedBookValueMinor, 63);
  assert.deepEqual(projectDepreciation({ ...pureAsset, disposalDate: '2026-12-18' }).periods, []);
  assert.deepEqual(projectDepreciation({ ...pureAsset, activationDate: null }).periods, []);
  assert.throws(() => projectDepreciation({ ...pureAsset, residualAmountMinor: 131 }), { code: 'INVALID_ASSET_AMOUNT' });
  assert.throws(() => projectDepreciation({ ...pureAsset, disposalDate: '2026-12-16' }), { code: 'ASSET_DATE_ORDER' });
});

const url = process.env.ERP_TEST_DATABASE_URL;
test('cadastro patrimonial preserva escopo, unicidade, separação de papéis e histórico', { skip: !url }, async t => {
  const schema = `erp_assets_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './021-fixed-assets.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const registrar = { id: 'registrar', role: 'asset_registrar', companyId: 'co', branchId: 'main' };
  const manager = { ...registrar, id: 'manager', role: 'asset_manager' };
  const other = { ...registrar, branchId: 'other' };
  const external = { ...registrar, companyId: 'external' };
  const draft = { ...pureAsset, assetTag: 'maquina-01', name: 'Máquina piloto', acquisitionDate: '2026-12-10' };
  const create = (actor, fields = draft) => transaction(db, client => createAsset(client, actor, fields));
  await assert.rejects(create(manager), { code: 'ASSET_ACCESS_DENIED' });
  await assert.rejects(create(registrar, { ...draft, acquisitionDate: '2026-02-30' }), { code: 'INVALID_ASSET_DATE' });
  await assert.rejects(create(registrar, { ...draft, usefulLifeMonths: 0 }), { code: 'INVALID_ASSET_LIFE' });

  const race = await Promise.allSettled([create(registrar), create(other, { ...draft, assetTag: 'MAQUINA-01' })]);
  const asset = race.find(result => result.status === 'fulfilled').value;
  const stateManager = { ...manager, branchId: asset.branchId };
  const outside = asset.branchId === 'main' ? other : registrar;
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'ASSET_TAG_DUPLICATE');
  assert.equal(asset.assetTag, 'MAQUINA-01');
  assert.equal(asset.status, 'DRAFT');
  assert.deepEqual((await getAssetSchedule(db, stateManager, asset.id)).periods, []);
  assert.deepEqual((await exportAssetSchedule(db, stateManager, asset.id)).asset, {
    id: asset.id, assetTag: 'MAQUINA-01', name: draft.name, status: 'DRAFT', activationDate: null, disposalDate: null,
  });
  await assert.rejects(exportAssetSchedule(db, { ...stateManager, role: 'requester' }, asset.id), { code: 'ASSET_ACCESS_DENIED' });
  await assert.rejects(exportAssetSchedule(db, stateManager, 'inválido'), { code: 'INVALID_ASSET_IDENTIFIER' });
  await assert.rejects(exportAssetSchedule(db, outside, asset.id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetSchedule(db, external, asset.id), { code: 'ASSET_NOT_FOUND' });
  assert.deepEqual(await listAssets(db, outside), []);
  await assert.rejects(getAsset(db, outside, asset.id), { code: 'ASSET_NOT_FOUND' });
  assert.equal((await create(external)).assetTag, 'MAQUINA-01');

  const act = (actor, action, effectiveDate) => transaction(db, client =>
    actOnAsset(client, actor, asset.id, action, { effectiveDate, reason: 'Evidência patrimonial do piloto' }));
  await assert.rejects(act(stateManager, 'dispose', '2026-12-10'), { code: 'ASSET_STATE_CONFLICT' });
  await assert.rejects(act({ ...stateManager, id: registrar.id }, 'activate', '2026-12-10'), { code: 'ASSET_SEGREGATION_REQUIRED' });
  await assert.rejects(act(stateManager, 'activate', '2026-12-09'), { code: 'ASSET_DATE_ORDER' });
  await assert.rejects(act(stateManager, 'activate', '9999-12-01'), { code: 'INVALID_ASSET_DATE' });
  const activation = await act(stateManager, 'activate', '2026-12-17');
  assert.equal(activation.status, 'ACTIVE');
  assert.deepEqual((await listAssets(db, stateManager, { status: 'ACTIVE' })).map(row => row.id), [asset.id]);
  assert.deepEqual(await listAssets(db, stateManager, { status: 'DRAFT' }), []);
  assert.equal(activation.activationDate, '2026-12-17');
  assert.equal((await getAssetSchedule(db, stateManager, asset.id)).projectedBookValueMinor, 30);
  await assert.rejects(act(stateManager, 'dispose', '2026-12-16'), { code: 'ASSET_DATE_ORDER' });
  const disposed = await act(stateManager, 'dispose', '2027-02-01');
  assert.equal(disposed.status, 'DISPOSED');
  assert.deepEqual(disposed.history.map(({ action }) => action), ['create', 'activate', 'dispose']);
  assert.equal(disposed.history[2].effectiveDate, '2027-02-01');
  assert.deepEqual(await exportAssetDossier(db, stateManager, asset.id), { schemaVersion: 1, asset: disposed });
  await assert.rejects(exportAssetDossier(db, { ...stateManager, role: 'requester' }, asset.id), { code: 'ASSET_ACCESS_DENIED' });
  await assert.rejects(exportAssetDossier(db, outside, asset.id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetDossier(db, external, asset.id), { code: 'ASSET_NOT_FOUND' });
  assert.equal((await getAssetSchedule(db, stateManager, asset.id)).projectedBookValueMinor, 63);
  const exported = JSON.parse(JSON.stringify(await exportAssetSchedule(db, stateManager, asset.id)));
  assert.deepEqual(exported, {
    schemaVersion: 1,
    asset: { id: asset.id, assetTag: 'MAQUINA-01', name: draft.name, status: 'DISPOSED', activationDate: '2026-12-17', disposalDate: '2027-02-01' },
    schedule: await getAssetSchedule(db, stateManager, asset.id),
  });
  await assert.rejects(act(stateManager, 'dispose', '2027-02-01'), { code: 'ASSET_STATE_CONFLICT' });

  await db.query("UPDATE erp_fixed_asset SET created_at = '2026-12-11T10:00:00Z' WHERE id = $1", [asset.id]);
  await db.query(`UPDATE erp_fixed_asset_event
    SET occurred_at = CASE action WHEN 'create' THEN '2026-12-11T10:00:01Z'::timestamptz
      WHEN 'activate' THEN '2026-12-18T23:59:59.999999Z'::timestamptz ELSE '2027-02-02T00:00:00Z'::timestamptz END
    WHERE asset_id = $1`, [asset.id]);
  await assert.rejects(getAsset(db, stateManager, asset.id, { asOf: '2026-12-10' }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(getAsset(db, stateManager, asset.id, { asOf: '2026-02-30' }), { code: 'INVALID_ASSET_CUTOFF' });
  await assert.rejects(getAsset(db, outside, asset.id, { asOf: '2027-02-02' }), { code: 'ASSET_NOT_FOUND' });
  const historicalDraft = await getAsset(db, stateManager, asset.id, { asOf: '2026-12-17' });
  assert.deepEqual([historicalDraft.status, historicalDraft.activatedBy, historicalDraft.activationDate,
    historicalDraft.disposedBy, historicalDraft.disposalDate], ['DRAFT', null, null, null, null]);
  assert.deepEqual(historicalDraft.history.map(event => event.action), ['create']);
  assert.deepEqual((await getAssetSchedule(db, stateManager, asset.id, { asOf: historicalDraft.asOf })).periods, []);
  const historicalActive = await getAsset(db, stateManager, asset.id, { asOf: '2026-12-18' });
  assert.deepEqual([historicalActive.status, historicalActive.activatedBy, historicalActive.activationDate,
    historicalActive.disposedBy, historicalActive.disposalDate], ['ACTIVE', stateManager.id, '2026-12-17', null, null]);
  assert.deepEqual(historicalActive.history.map(event => event.action), ['create', 'activate']);
  assert.deepEqual(await exportAssetDossier(db, stateManager, asset.id, { asOf: historicalActive.asOf }),
    { schemaVersion: 1, asset: historicalActive });
  const historicalSchedule = await getAssetSchedule(db, stateManager, asset.id, { asOf: historicalActive.asOf });
  assert.deepEqual(historicalSchedule.periods.map(row => row.period), ['2026-12', '2027-01', '2027-02']);
  assert.equal(historicalSchedule.asOf, historicalActive.asOf);
  const pastScheduleExport = await exportAssetSchedule(db, stateManager, asset.id, { asOf: historicalActive.asOf });
  assert.deepEqual(pastScheduleExport.schedule, historicalSchedule);
  assert.equal(pastScheduleExport.asset.status, historicalActive.status);
  const historicalDisposal = await getAssetSchedule(db, stateManager, asset.id, { asOf: '2027-02-02' });
  assert.deepEqual(historicalDisposal, { ...exported.schedule, asOf: '2027-02-02' });

  const historicalDisposed = await getAsset(db, stateManager, asset.id, { asOf: '2027-02-02' });
  for (const { history, asOf, ...snapshot } of [historicalDraft, historicalActive, historicalDisposed]) {
    const filters = { asOf, q: asset.assetTag, status: snapshot.status, limit: 1 };
    const registry = await listAssetRegistry(db, stateManager, filters);
    assert.deepEqual(registry, { asOf, assets: [snapshot], total: '1', truncated: false, nextCursor: null });
    const { asOf: cutoff, ...page } = registry;
    assert.deepEqual(await exportAssetRegistry(db, stateManager, filters), { schemaVersion: 1, filters, ...page });
  }
  assert.deepEqual((await listAssetRegistry(db, stateManager, { asOf: '2026-12-10', q: asset.assetTag })).assets, []);
  await assert.rejects(listAssetRegistry(db, stateManager, { asOf: '2026-12-17', status: 'ACTIVE', cursor: asset.id }),
    { code: 'INVALID_ASSET_REGISTRY_CURSOR' });

  const largest = await create(registrar, { ...draft, assetTag: 'MAQUINA-02', acquisitionAmountMinor: Number.MAX_SAFE_INTEGER, residualAmountMinor: 1 });
  await transaction(db, client => actOnAsset(client, manager, largest.id, 'activate',
    { effectiveDate: '2026-12-17', reason: 'Ativação para conferência de precisão' }));
  const largestExport = JSON.parse(JSON.stringify(await exportAssetSchedule(db, registrar, largest.id)));
  assert.equal(largestExport.asset.status, 'ACTIVE');
  assert.equal(largestExport.schedule.projectedDepreciationMinor, Number.MAX_SAFE_INTEGER - 1);
  assert.equal(largestExport.schedule.projectedBookValueMinor, 1);

  await db.query(`INSERT INTO erp_fixed_asset (id, company_id, branch_id, asset_tag, name, currency, acquisition_date,
    acquisition_amount_minor, residual_amount_minor, useful_life_months, status, created_by, created_at)
    SELECT asset_id, $1, $2, 'MASSA-' || position, 'Ativo de teste', 'BRL', '2026-12-17', 100, 0, 12, 'DRAFT', $3, '9998-01-01'
    FROM unnest($4::uuid[]) WITH ORDINALITY AS fixtures(asset_id, position)`,
  [stateManager.companyId, stateManager.branchId, registrar.id, Array.from({ length: 101 }, () => randomUUID())]);
  const unfiltered = await listAssets(db, stateManager);
  assert.equal(unfiltered.length, 100);
  assert.ok(unfiltered.every(row => row.status === 'DRAFT'));
  assert.deepEqual((await listAssets(db, stateManager, { status: 'DISPOSED' })).map(row => row.id), [asset.id]);
  assert.deepEqual(await listAssets(db, outside, { status: 'DISPOSED' }), []);
  assert.deepEqual(await listAssets(db, external, { status: 'DISPOSED' }), []);
  await assert.rejects(listAssets(db, stateManager, { status: '' }), { code: 'INVALID_ASSET_STATUS' });
  await assert.rejects(listAssets(db, { ...stateManager, role: 'requester' }, { status: 'DISPOSED' }), { code: 'ASSET_ACCESS_DENIED' });
  assert.deepEqual(await exportAssetRegistry(db, stateManager), {
    schemaVersion: 1, filters: { status: null }, assets: unfiltered, truncated: true,
  });
  const active = await listAssets(db, stateManager, { status: 'ACTIVE' });
  assert.equal(active[0].acquisitionAmountMinor, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await exportAssetRegistry(db, stateManager, { status: 'ACTIVE' }), {
    schemaVersion: 1, filters: { status: 'ACTIVE' }, assets: active, truncated: false,
  });
  for (const outsider of [outside, external]) {
    assert.deepEqual(await exportAssetRegistry(db, outsider, { status: 'ACTIVE' }), {
      schemaVersion: 1, filters: { status: 'ACTIVE' }, assets: [], truncated: false,
    });
  }
  await assert.rejects(exportAssetRegistry(db, stateManager, { status: '' }), { code: 'INVALID_ASSET_STATUS' });
  await assert.rejects(exportAssetRegistry(db, { ...stateManager, role: 'requester' }), { code: 'ASSET_ACCESS_DENIED' });
  assert.deepEqual(new Set((await listAssets(db, stateManager, { q: 'MáQUINA PIL' })).map(row => row.id)), new Set([asset.id, largest.id]));
  const selection = { status: 'DISPOSED', q: '  maquina-0  ' };
  const matched = await listAssets(db, stateManager, selection);
  assert.deepEqual(matched.map(row => row.id), [asset.id]);
  assert.deepEqual(await listAssets(db, stateManager, { q: '%' }), []);
  assert.deepEqual(await exportAssetRegistry(db, stateManager, selection),
    { schemaVersion: 1, filters: { status: 'DISPOSED', q: 'maquina-0' }, assets: matched, truncated: false });
  for (const outsider of [outside, external]) assert.deepEqual(await listAssets(db, outsider, selection), []);
  assert.deepEqual(await exportAssetRegistry(db, stateManager, { q: '  ' }), await exportAssetRegistry(db, stateManager));
  await assert.rejects(listAssets(db, stateManager, { q: '\0' }), { code: 'INVALID_ASSET_SEARCH' });
  await assert.rejects(exportAssetRegistry(db, stateManager, { q: 'x'.repeat(161) }), { code: 'INVALID_ASSET_SEARCH' });

  const pageFilters = { status: 'DRAFT', q: 'MASSA-', currency: 'BRL', limit: '2' };
  const page = await listAssetRegistry(db, stateManager, pageFilters);
  assert.deepEqual(page, { assets: unfiltered.slice(0, 2), total: '101', nextCursor: unfiltered[1].id, truncated: true });
  const following = { ...pageFilters, cursor: page.nextCursor.toUpperCase() };
  const next = await listAssetRegistry(db, stateManager, following);
  assert.deepEqual(next, { assets: unfiltered.slice(2, 4), total: page.total, nextCursor: unfiltered[3].id, truncated: true });
  assert.deepEqual(await exportAssetRegistry(db, stateManager, following), {
    schemaVersion: 1, filters: { ...pageFilters, limit: 2, cursor: page.nextCursor }, ...next,
  });
  assert.deepEqual(await listAssetRegistry(db, stateManager, { ...pageFilters, currency: 'USD' }),
    { assets: [], total: '0', nextCursor: null, truncated: false });
  await assert.rejects(listAssetRegistry(db, outside, following), { code: 'INVALID_ASSET_REGISTRY_CURSOR' });
  await assert.rejects(listAssetRegistry(db, stateManager, { currency: 'BRL\n' }), { code: 'INVALID_ASSET_CURRENCY' });
  await assert.rejects(listAssetRegistry(db, stateManager, { limit: 101 }), { code: 'INVALID_ASSET_REGISTRY_LIMIT' });

  const cohort = { acquiredFrom: '2026-12-10', acquiredTo: '2026-12-17', limit: 2 };
  await create({ ...registrar, branchId: stateManager.branchId }, { ...draft, assetTag: 'USD-01', currency: 'USD' });
  const acquisitionPage = await listAssetRegistry(db, stateManager, cohort);
  assert.equal(acquisitionPage.total, '104');
  assert.deepEqual(acquisitionPage.acquisitionSummary, [
    { currency: 'BRL', assetCount: '103', acquisitionAmountMinor: String(BigInt(Number.MAX_SAFE_INTEGER) + 10230n), residualAmountMinor: '31' },
    { currency: 'USD', assetCount: '1', acquisitionAmountMinor: '130', residualAmountMinor: '30' },
  ]);
  const cohortNext = { ...cohort, cursor: acquisitionPage.nextCursor };
  const acquisitionNext = await listAssetRegistry(db, stateManager, cohortNext);
  assert.deepEqual(acquisitionNext.acquisitionSummary, acquisitionPage.acquisitionSummary);
  assert.deepEqual(await exportAssetRegistry(db, stateManager, cohortNext), {
    schemaVersion: 1, filters: { status: null, ...cohortNext }, ...acquisitionNext,
  });
  const acquiredByDate = await listAssetRegistry(db, stateManager, { acquiredFrom: '2026-12-17', acquiredTo: '2026-12-17', currency: 'BRL', status: 'DRAFT' });
  assert.deepEqual(acquiredByDate.acquisitionSummary, [
    { currency: 'BRL', assetCount: '101', acquisitionAmountMinor: '10100', residualAmountMinor: '0' },
  ]);
  const earlierAssets = await listAssetRegistry(db, stateManager, { acquiredTo: '2026-12-10', q: 'MAQUINA-' });
  assert.deepEqual(new Set(earlierAssets.assets.map(row => row.id)), new Set([asset.id, largest.id]));
  assert.deepEqual((await listAssetRegistry(db, outside, cohort)).acquisitionSummary, []);
  await assert.rejects(listAssetRegistry(db, stateManager, { acquiredFrom: '2026-02-30' }), { code: 'INVALID_ASSET_ACQUISITION_RANGE' });
  await assert.rejects(listAssetRegistry(db, stateManager, { acquiredFrom: '2026-12-17', acquiredTo: '2026-12-10' }),
    { code: 'INVALID_ASSET_ACQUISITION_RANGE' });
});
