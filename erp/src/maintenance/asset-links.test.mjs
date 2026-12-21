import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createAsset as createFixedAsset, actOnAsset, getAssetSchedule } from '../assets/index.mjs';
import { transaction } from '../platform/store.mjs';
import { createAsset } from './index.mjs';
import { exportMaintenanceAssetLinks, listEligibleFixedAssets, listMaintenanceAssetLinks, requestMaintenanceAssetLink,
  reviewMaintenanceAssetLink } from './asset-links.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const planner = { id: 'planner', companyId: 'a', branchId: 'sp', role: 'maintenance_planner' };
const technician = { ...planner, id: 'technician', role: 'maintenance_technician' };
const manager = { ...planner, id: 'asset-manager', role: 'asset_manager' };
const registrar = { ...planner, id: 'registrar', role: 'asset_registrar' };

test('exige perfis separados e valida os identificadores antes de consultar o banco', async () => {
  await assert.rejects(requestMaintenanceAssetLink(null, manager), { code: 'MAINTENANCE_ASSET_LINK_ACCESS_DENIED' });
  await assert.rejects(reviewMaintenanceAssetLink(null, planner, randomUUID()), { code: 'MAINTENANCE_ASSET_LINK_ACCESS_DENIED' });
  await assert.rejects(requestMaintenanceAssetLink(null, planner, { assetCode: '../../x' }), { code: 'INVALID_MAINTENANCE_ASSET_LINK' });
  await assert.rejects(exportMaintenanceAssetLinks(null, registrar), { code: 'MAINTENANCE_ASSET_LINK_ACCESS_DENIED' });
  await assert.rejects(exportMaintenanceAssetLinks(null, technician, { assetCode: '../../x' }), { code: 'INVALID_MAINTENANCE_ASSET_LINK' });
  await assert.rejects(exportMaintenanceAssetLinks(null, technician, { status: 'INVALID' }), { code: 'INVALID_MAINTENANCE_ASSET_LINK_STATUS' });
});

test('vínculo patrimonial por filial exige decisão, evita duplicidade e preserva histórico e depreciação', { skip: !testUrl }, async t => {
  const schema = `erp_maintenance_link_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const transact = fn => transaction(db, fn);
  await transact(async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      './013-maintenance.sql', '../assets/021-fixed-assets.sql', './045-maintenance-asset-links.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','Matriz','BR-SP'), ('a','mg','Filial','BR-MG')");
  });
  for (const code of ['M-01', 'M-02']) await transact(client => createAsset(client, planner, { code, name: 'Equipamento' }));
  const fixed = await transact(client => createFixedAsset(client, registrar, {
    assetTag: 'PAT-1', name: 'Bem de teste', currency: 'BRL', acquisitionDate: '2026-01-01',
    acquisitionAmountMinor: 10000, residualAmountMinor: 1000, usefulLifeMonths: 12,
  }));
  const link = { assetCode: 'M-01', fixedAssetId: fixed.id, action: 'link', reason: 'Mesmo equipamento físico' };
  await assert.rejects(transact(client => requestMaintenanceAssetLink(client, planner, link)), { code: 'FIXED_ASSET_NOT_ACTIVE' });
  await transact(client => actOnAsset(client, manager, fixed.id, 'activate', { effectiveDate: '2026-01-01', reason: 'Ativação patrimonial' }));
  assert.equal((await listEligibleFixedAssets(db, planner)).assets[0].id, fixed.id);
  const scheduleBefore = await getAssetSchedule(db, manager, fixed.id);
  const requested = await transact(client => requestMaintenanceAssetLink(client, planner, { ...link, fixedAssetId: fixed.id.toUpperCase() }));
  assert.equal(requested.status, 'PENDING');
  assert.deepEqual((await listMaintenanceAssetLinks(db, technician)).links, []);
  await assert.rejects(transact(client => requestMaintenanceAssetLink(client, planner, link)), { code: 'MAINTENANCE_ASSET_LINK_PENDING' });
  const concurrent = await transact(client => requestMaintenanceAssetLink(client, planner, { ...link, assetCode: 'M-02' }));
  const decide = (id, actor = manager, decision = 'approve') =>
    transact(client => reviewMaintenanceAssetLink(client, actor, id, { decision, reason: 'Cadastro conferido' }));
  await assert.rejects(decide(requested.id, { ...manager, branchId: 'mg' }), { code: 'MAINTENANCE_ASSET_LINK_NOT_FOUND' });
  await assert.rejects(decide(requested.id, { ...manager, id: planner.id }), { code: 'MAINTENANCE_ASSET_LINK_SEGREGATION' });
  const results = await Promise.allSettled([decide(requested.id), decide(concurrent.id)]);
  const approved = results.find(result => result.status === 'fulfilled').value;
  const refused = results.find(result => result.status === 'rejected');
  assert.equal(refused.reason.code, 'MAINTENANCE_ASSET_LINK_CONFLICT');
  assert.equal(approved.status, 'APPROVED');
  const current = await listMaintenanceAssetLinks(db, technician, { assetCode: approved.assetCode });
  assert.equal(current.links[0].fixedAssetId, fixed.id);
  const filteredExport = await transaction(db, client => exportMaintenanceAssetLinks(client, technician, { assetCode: approved.assetCode }),
    { consistentSnapshot: true });
  assert.deepEqual(JSON.parse(JSON.stringify(filteredExport)), {
    schemaVersion: 1, ...JSON.parse(JSON.stringify(current)), filters: { assetCode: approved.assetCode, limit: 100 },
  });
  assert.equal(filteredExport.requests[0].reviewReason, 'Cadastro conferido');
  const pendingForApprovedAsset = await listMaintenanceAssetLinks(db, technician, { assetCode: approved.assetCode, status: 'PENDING' });
  assert.deepEqual(pendingForApprovedAsset, { links: current.links, requests: [], truncated: false });
  for (const outside of [{ ...technician, branchId: 'mg' }, { ...technician, companyId: 'b' }]) {
    assert.deepEqual(await exportMaintenanceAssetLinks(db, outside, { assetCode: approved.assetCode }), {
      schemaVersion: 1, links: [], requests: [], truncated: false, filters: { assetCode: approved.assetCode, limit: 100 },
    });
  }
  assert.deepEqual((await listEligibleFixedAssets(db, planner)).assets, []);
  assert.deepEqual(await getAssetSchedule(db, manager, fixed.id), scheduleBefore);
  await transact(client => actOnAsset(client, manager, fixed.id, 'dispose', { effectiveDate: '2026-03-01', reason: 'Baixa patrimonial' }));
  assert.equal((await listMaintenanceAssetLinks(db, technician)).links[0].fixedAssetStatus, 'DISPOSED');
  const detach = await transact(client => requestMaintenanceAssetLink(client, planner, { ...link, assetCode: approved.assetCode, action: 'detach' }));
  await decide(detach.id);
  const history = await listMaintenanceAssetLinks(db, technician);
  assert.deepEqual(history.links, []);
  assert.equal(history.requests.find(row => row.id === approved.id).status, 'APPROVED');
  assert.equal(history.requests.find(row => row.id === detach.id).status, 'APPROVED');
  await assert.rejects(db.query("UPDATE erp_maintenance_asset_link_request SET reason = 'Alteração' WHERE id = $1", [approved.id]), { code: '23514' });
  await db.query(`INSERT INTO erp_maintenance_asset_link_request
    (id, company_id, branch_id, asset_code, fixed_asset_id, asset_tag, asset_name, action, status,
      reason, requested_by, reviewed_by, reviewed_at, review_reason)
    SELECT gen_random_uuid(), 'a', 'sp', $1, $2, 'PAT-1', 'Bem de teste', 'link', 'REJECTED',
      'Solicitação de teste', 'planner', 'asset-manager', now(), 'Parecer de teste'
    FROM generate_series(1, 100)`, [approved.assetCode, fixed.id]);
  const truncatedExport = await exportMaintenanceAssetLinks(db, manager);
  assert.equal(truncatedExport.requests.length, 100);
  assert.equal(truncatedExport.truncated, true);
  assert.deepEqual(truncatedExport.filters, { assetCode: null, limit: 100 });
  const filters = { assetCode: approved.assetCode, status: 'APPROVED' };
  const approvedHistory = await listMaintenanceAssetLinks(db, manager, filters);
  assert.deepEqual(approvedHistory.requests.map(row => row.id).sort(), [approved.id, detach.id].sort());
  assert.equal(approvedHistory.truncated, false);
  assert.deepEqual(await exportMaintenanceAssetLinks(db, manager, filters), {
    schemaVersion: 1, ...approvedHistory, filters: { ...filters, limit: 100 },
  });
  assert.deepEqual((await listMaintenanceAssetLinks(db, { ...technician, branchId: 'mg' }, filters)).requests, []);
});
