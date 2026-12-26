import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAssetAcquisition, reviewAssetAcquisition } from './acquisition.mjs';
import { createAssetDepreciation, reviewAssetDepreciation } from './depreciation.mjs';
import { createAssetDisposal, exportAssetDisposal, exportAssetDisposalPosting, listAssetDisposal, reviewAssetDisposal } from './disposal.mjs';
import { actOnAsset, createAsset } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('baixa sem receita liquida o valor capitalizado após conferir a depreciação e a revisão', { skip: !testUrl }, async t => {
  const schema = `erp_disposal_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const actor = role => ({ id: `horizonte-sp-${role}`, role, companyId: 'horizonte', branchId: 'horizonte-sp' });
  const manager = actor('asset_manager');
  const reviewer = actor('accounting_manager');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
    ('horizonte','FIXED_ASSET','Imobilizado','ASSET',true),
    ('horizonte','CAPITAL','Aporte em bens','EQUITY',true),
    ('horizonte','DEPRECIATION_EXPENSE','Despesa de depreciação','EXPENSE',true),
    ('horizonte','ACCUMULATED','Depreciação acumulada','ASSET',true),
    ('horizonte','DISPOSAL_LOSS','Perda na baixa','EXPENSE',true)`);
  const asset = await transaction(db, client => createAsset(client, actor('asset_registrar'), {
    assetTag: 'DISP-01', name: 'Ativo incorporado', acquisitionDate: '2026-01-05', acquisitionAmountMinor: 10001,
    residualAmountMinor: 1000, usefulLifeMonths: 3,
  }));
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'activate', { effectiveDate: '2026-01-05', reason: 'Em uso' }));
  const request = (lossAccount = 'DISPOSAL_LOSS', who = manager) => transaction(db, client => createAssetDisposal(client, who, asset.id,
    { lossAccount, reason: 'Baixa sem receita conforme termo de descarte' }));
  await assert.rejects(transaction(db, client => createAssetDisposal(client, manager, asset.id,
    { lossAccount: 'DISPOSAL_LOSS', proceedsMinor: 999, reason: 'Tentativa de baixa com receita' })), { code: 'INVALID_ASSET_DISPOSAL_INPUT' });
  await assert.rejects(request(), { code: 'ASSET_DISPOSAL_NOT_RECORDED' });
  const acquisition = await transaction(db, client => createAssetAcquisition(client, manager, asset.id, {
    sourceType: 'CAPITAL_CONTRIBUTION', sourceReference: 'APORTE-DISP-01', debitAccount: 'FIXED_ASSET', creditAccount: 'CAPITAL', reason: 'Bem aportado',
  }));
  await transaction(db, client => reviewAssetAcquisition(client, reviewer, asset.id, acquisition.id, { decision: 'approve', reason: 'Bem conferido' }));
  await transaction(db, client => actOnAsset(client, manager, asset.id, 'dispose', { effectiveDate: '2026-02-15', reason: 'Descarte' }));
  await assert.rejects(request(), { code: 'ASSET_DISPOSAL_DEPRECIATION_REQUIRED' });
  const depreciation = await transaction(db, client => createAssetDepreciation(client, manager, asset.id, {
    period: '2026-01', debitAccount: 'DEPRECIATION_EXPENSE', creditAccount: 'ACCUMULATED', reason: 'Depreciação do último mês em uso',
  }));
  await transaction(db, client => reviewAssetDepreciation(client, reviewer, asset.id, depreciation.id, { decision: 'approve', reason: 'Projeção conferida' }));
  await assert.rejects(request('CAPITAL'), { code: 'INVALID_ASSET_DISPOSAL_ACCOUNTS' });
  await assert.rejects(request('DISPOSAL_LOSS', { ...manager, branchId: 'horizonte-mg' }), { code: 'ASSET_NOT_FOUND' });
  const rejected = await request();
  const rejectionReason = 'Termo de descarte precisa de correção';
  await transaction(db, client => reviewAssetDisposal(client, reviewer, asset.id, rejected.id, {
    decision: 'reject', reason: rejectionReason,
  }));
  const requests = await Promise.allSettled([request(), request()]);
  const accepted = requests.find(result => result.status === 'fulfilled').value;
  assert.equal(requests.find(result => result.status === 'rejected').reason.code, 'ASSET_DISPOSAL_DUPLICATE');
  assert.deepEqual([accepted.acquisitionMinor, accepted.accumulatedMinor, accepted.carryingMinor], ['10001', '3001', '7000']);
  const approve = (who = reviewer) => transaction(db, client => reviewAssetDisposal(client, who, asset.id, accepted.id,
    { decision: 'approve', reason: 'Termo de baixa e contas conferidos' }));
  await assert.rejects(approve({ ...reviewer, id: manager.id }), { code: 'ASSET_DISPOSAL_SEGREGATION' });
  const period = change => transaction(db, client => changePeriod(client, reviewer, { period: '2026-02', action: change, reason: 'Teste do bloqueio' }));
  await period('close');
  await assert.rejects(approve(), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  assert.equal((await listAssetDisposal(db, reviewer, asset.id)).postings[0].status, 'PENDING');
  await period('reopen');
  const outcome = await Promise.allSettled([approve(), approve()]);
  assert.equal(outcome.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(outcome.find(result => result.status === 'rejected').reason.code, 'ASSET_DISPOSAL_ALREADY_REVIEWED');
  const { entries } = await listLedger(db, reviewer, { period: '2026-02' });
  assert.equal(entries[0].module, 'asset_disposal');
  assert.deepEqual(entries[0].lines, [
    { account: 'ACCUMULATED', debitMinor: '3001', creditMinor: '0' },
    { account: 'DISPOSAL_LOSS', debitMinor: '7000', creditMinor: '0' },
    { account: 'FIXED_ASSET', debitMinor: '0', creditMinor: '10001' },
  ]);
  assert.equal((await reconcileLedger(db, reviewer, { period: '2026-02' })).balanced, true);
  await assert.rejects(db.query("UPDATE erp_asset_disposal SET reason = 'Alterada' WHERE id = $1", [accepted.id]), /immutable/);

  const registrar = actor('asset_registrar');
  const report = await exportAssetDisposal(db, registrar, asset.id.toUpperCase());
  assert.deepEqual(report, { schemaVersion: 1, assetId: asset.id, ...await listAssetDisposal(db, registrar, asset.id) });
  const [posted, denied] = report.postings;
  assert.deepEqual([posted.id, posted.status, posted.reviewedBy, posted.reviewReason],
    [accepted.id, 'APPROVED', reviewer.id, 'Termo de baixa e contas conferidos']);
  assert.deepEqual([posted.acquisitionMinor, posted.accumulatedMinor, posted.carryingMinor], ['10001', '3001', '7000']);
  assert.deepEqual([posted.createdBy, posted.reason, posted.postedEntryId],
    [manager.id, 'Baixa sem receita conforme termo de descarte', entries[0].id]);
  assert.deepEqual([denied.id, denied.status, denied.reviewReason, denied.postedEntryId],
    [rejected.id, 'REJECTED', rejectionReason, null]);
  const disposalDossier = await exportAssetDisposalPosting(db, registrar, asset.id, accepted.id);
  assert.deepEqual(disposalDossier.posting, posted);
  assert.equal(disposalDossier.ledgerEntry.id, posted.postedEntryId);
  assert.deepEqual(disposalDossier.ledgerEntry.lines, entries[0].lines);
  assert.deepEqual(await exportAssetDisposalPosting(db, registrar, asset.id, rejected.id),
    { schemaVersion: 1, posting: denied, ledgerEntry: null });
  const rejectedOnly = await listAssetDisposal(db, registrar, asset.id, { status: 'REJECTED' });
  assert.deepEqual(rejectedOnly, { postings: [denied], truncated: false });
  assert.deepEqual(await exportAssetDisposal(db, registrar, asset.id, { status: 'REJECTED' }),
    { schemaVersion: 1, assetId: asset.id, filters: { status: 'REJECTED' }, ...rejectedOnly });
  await assert.rejects(exportAssetDisposal(db, registrar, asset.id, { status: 'INVALID' }),
    { code: 'INVALID_ASSET_POSTING_STATUS' });

  const otherAsset = await transaction(db, client => createAsset(client, registrar, {
    assetTag: 'DISP-02', name: 'Outro ativo', acquisitionDate: '2026-01-05', acquisitionAmountMinor: 1000,
    residualAmountMinor: 0, usefulLifeMonths: 12,
  }));
  await assert.rejects(exportAssetDisposalPosting(db, registrar, otherAsset.id, accepted.id), { code: 'ASSET_DISPOSAL_NOT_FOUND' });
  assert.deepEqual(await exportAssetDisposal(db, registrar, otherAsset.id),
    { schemaVersion: 1, assetId: otherAsset.id, postings: [], truncated: false });
  await assert.rejects(exportAssetDisposal(db, actor('viewer'), asset.id), { code: 'ASSET_DISPOSAL_ACCESS_DENIED' });
  await assert.rejects(exportAssetDisposal(db, { ...registrar, branchId: 'horizonte-mg' }, asset.id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetDisposal(db, registrar, 'inválido'), { code: 'INVALID_ASSET_IDENTIFIER' });
});
