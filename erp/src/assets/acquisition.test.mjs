import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAssetAcquisition, listAssetAcquisition, reviewAssetAcquisition } from './acquisition.mjs';
import { actOnAsset, createAsset } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('apropriação de aporte em bens conserva valor exato, origem única e revisão independente', { skip: !testUrl }, async t => {
  const schema = `erp_acq_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const actor = (role, branchId = 'horizonte-sp') => ({ id: `${branchId}-${role}`, role, companyId: 'horizonte', branchId });
  const manager = actor('asset_manager');
  const reviewer = actor('accounting_manager');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
    ('horizonte','ASSET_CONTRIBUTED','Imobilizado recebido','ASSET',true),
    ('horizonte','EQUITY_CONTRIBUTION','Aporte em bens','EQUITY',true)`);
  async function activate(tag, branchId) {
    const asset = await transaction(db, client => createAsset(client, actor('asset_registrar', branchId), {
      assetTag: tag, name: 'Ativo incorporado', acquisitionDate: '2026-01-05', acquisitionAmountMinor: 9007199254740991, usefulLifeMonths: 12,
    }));
    await transaction(db, client => actOnAsset(client, actor('asset_manager', branchId), asset.id, 'activate', {
      effectiveDate: '2026-01-20', reason: 'Entrada em uso',
    }));
    return asset;
  }
  const asset = await activate('APORTE-SP');
  const other = await activate('APORTE-MG', 'horizonte-mg');
  const data = { sourceType: 'CAPITAL_CONTRIBUTION', sourceReference: 'APORTE-01', debitAccount: 'ASSET_CONTRIBUTED',
    creditAccount: 'EQUITY_CONTRIBUTION', reason: 'Bem integralizado conforme documento' };
  const create = (payload = data, who = manager, id = asset.id) => transaction(db, client => createAssetAcquisition(client, who, id, payload));
  await assert.rejects(create({ ...data, sourceType: 'PURCHASE' }), { code: 'INVALID_ASSET_ACQUISITION_INPUT' });
  await assert.rejects(create({ ...data, creditAccount: 'BANK' }), { code: 'INVALID_ASSET_ACQUISITION_ACCOUNTS' });
  const attempts = await Promise.allSettled([create(), create({ ...data, sourceReference: 'aporte-01' }, actor('asset_manager', 'horizonte-mg'), other.id)]);
  const winner = attempts.findIndex(result => result.status === 'fulfilled');
  assert.equal(attempts[1 - winner].reason.code, 'ASSET_ACQUISITION_DUPLICATE');
  const accepted = attempts[winner].value;
  assert.equal(accepted.amountMinor, '9007199254740991');
  const branch = winner === 0 ? 'horizonte-sp' : 'horizonte-mg';
  const issuer = actor('asset_manager', branch);
  const independent = actor('accounting_manager', branch);
  const approve = (who = independent) => transaction(db, client => reviewAssetAcquisition(client, who, accepted.assetId, accepted.id,
    { decision: 'approve', reason: 'Documento e contas conferidos' }));
  await assert.rejects(approve({ ...independent, branchId: winner === 0 ? 'horizonte-mg' : 'horizonte-sp' }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(approve({ ...independent, id: issuer.id }), { code: 'ASSET_ACQUISITION_SEGREGATION' });
  await transaction(db, client => changePeriod(client, reviewer, { period: '2026-01', action: 'close', reason: 'Fechamento de teste' }));
  await assert.rejects(approve(), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  assert.equal((await listAssetAcquisition(db, independent, accepted.assetId)).postings[0].status, 'PENDING');
  await transaction(db, client => changePeriod(client, reviewer, { period: '2026-01', action: 'reopen', reason: 'Reabertura de teste' }));
  const reviewed = await Promise.allSettled([approve(), approve()]);
  assert.equal(reviewed.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(reviewed.find(result => result.status === 'rejected').reason.code, 'ASSET_ACQUISITION_ALREADY_REVIEWED');
  const { entries } = await listLedger(db, independent, { period: '2026-01' });
  assert.equal(entries[0].module, 'asset_acquisition');
  assert.equal(entries[0].sourceReference, accepted.sourceReference);
  assert.deepEqual(entries[0].lines, [
    { account: 'ASSET_CONTRIBUTED', debitMinor: '9007199254740991', creditMinor: '0' },
    { account: 'EQUITY_CONTRIBUTION', debitMinor: '0', creditMinor: '9007199254740991' },
  ]);
  assert.equal((await reconcileLedger(db, independent, { period: '2026-01' })).balanced, true);
  await assert.rejects(db.query('UPDATE erp_asset_acquisition SET source_reference = $2 WHERE id = $1', [accepted.id, 'ALTERADO']), /immutable/);
});
