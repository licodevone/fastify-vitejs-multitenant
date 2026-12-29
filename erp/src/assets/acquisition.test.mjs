import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger, postJournalDelta } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { applyPurchaseAction } from '../procurement/index.mjs';
import { createAssetAcquisition, exportAssetAcquisition, exportAssetAcquisitionPosting, listAssetAcquisition,
  previewAssetPurchaseAcquisition, reviewAssetAcquisition } from './acquisition.mjs';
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
  assert.deepEqual(await exportAssetAcquisitionPosting(db, issuer, accepted.assetId, accepted.id),
    { schemaVersion: 1, posting: accepted, ledgerEntry: null });
  const approve = (who = independent) => transaction(db, client => reviewAssetAcquisition(client, who, accepted.assetId, accepted.id,
    { decision: 'approve', reason: 'Documento e contas conferidos' }));
  const actions = async (who = independent, filters = {}) => (await listAssetAcquisition(db, who, accepted.assetId,
    { ...filters, reviewActions: '1' })).postings[0].reviewActions;
  const permitted = { allowed: true, blocker: null };
  assert.deepEqual(await actions(), { approve: permitted, reject: permitted });
  assert.equal((await actions(issuer)).reject.blocker.code, 'ASSET_ACQUISITION_ACCESS_DENIED');
  assert.equal((await actions({ ...independent, id: issuer.id })).approve.blocker.code, 'ASSET_ACQUISITION_SEGREGATION');
  assert.equal((await actions(independent, { asOf: accepted.createdAt.toISOString().slice(0, 10) })).approve.blocker.code,
    'ASSET_ACQUISITION_HISTORICAL_VIEW');
  await assert.rejects(listAssetAcquisition(db, independent, accepted.assetId, { reviewActions: 'false' }),
    { code: 'INVALID_ASSET_ACQUISITION_REVIEW_ACTIONS' });
  await assert.rejects(approve({ ...independent, branchId: winner === 0 ? 'horizonte-mg' : 'horizonte-sp' }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(approve({ ...independent, id: issuer.id }), { code: 'ASSET_ACQUISITION_SEGREGATION' });
  await transaction(db, client => changePeriod(client, reviewer, { period: '2026-01', action: 'close', reason: 'Fechamento de teste' }));
  await assert.rejects(approve(), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  const closedActions = await actions();
  assert.equal(closedActions.approve.blocker.code, 'ACCOUNTING_PERIOD_CLOSED');
  assert.deepEqual(closedActions.reject, permitted);
  assert.equal((await listAssetAcquisition(db, independent, accepted.assetId)).postings[0].status, 'PENDING');
  await transaction(db, client => changePeriod(client, reviewer, { period: '2026-01', action: 'reopen', reason: 'Reabertura de teste' }));
  const reviewed = await Promise.allSettled([approve(), approve()]);
  assert.equal(reviewed.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(reviewed.find(result => result.status === 'rejected').reason.code, 'ASSET_ACQUISITION_ALREADY_REVIEWED');
  assert.equal((await actions()).approve.blocker.code, 'ASSET_ACQUISITION_ALREADY_REVIEWED');
  const { entries } = await listLedger(db, independent, { period: '2026-01' });
  assert.equal(entries[0].module, 'asset_acquisition');
  assert.equal(entries[0].sourceReference, accepted.sourceReference);
  const registrar = actor('asset_registrar', branch);
  const report = await exportAssetAcquisition(db, registrar, accepted.assetId.toUpperCase());
  const listing = await listAssetAcquisition(db, independent, accepted.assetId);
  assert.deepEqual(report, { schemaVersion: 1, assetId: accepted.assetId, ...listing });
  const [posting] = report.postings;
  assert.equal(posting.sourceReference, accepted.sourceReference);
  assert.equal(posting.amountMinor, '9007199254740991');
  assert.equal(posting.createdBy, issuer.id);
  assert.equal(posting.reviewedBy, independent.id);
  assert.equal(posting.reviewReason, 'Documento e contas conferidos');
  assert.equal(posting.status, 'APPROVED');
  assert.equal(posting.postedEntryId, String(entries[0].id));
  const acquisitionDossier = await exportAssetAcquisitionPosting(db, registrar, accepted.assetId, accepted.id);
  assert.deepEqual(acquisitionDossier.posting, posting);
  assert.equal(acquisitionDossier.ledgerEntry.id, posting.postedEntryId);
  assert.deepEqual(acquisitionDossier.ledgerEntry.lines, entries[0].lines);
  assert.deepEqual((await exportAssetAcquisitionPosting(db, registrar, accepted.assetId, accepted.id, { check: '1' })).ledgerCheck,
    { status: 'MATCHED', differences: [] });
  assert.deepEqual(await exportAssetAcquisition(db, registrar, accepted.assetId, { status: 'APPROVED' }),
    { ...report, filters: { status: 'APPROVED' } });
  assert.deepEqual(await listAssetAcquisition(db, registrar, accepted.assetId, { status: 'PENDING' }),
    { postings: [], truncated: false });
  await assert.rejects(listAssetAcquisition(db, registrar, accepted.assetId, { status: 'INVALID' }),
    { code: 'INVALID_ASSET_POSTING_STATUS' });
  await assert.rejects(listAssetAcquisition(null, registrar, accepted.assetId, { asOf: '2026-02-30' }),
    { code: 'INVALID_ASSET_ACQUISITION_CUTOFF' });
  await t.test('reconstitui proposta e parecer na data de corte em UTC', async () => {
    const rollback = new Error('Encerrar cenário de corte da aquisição');
    await assert.rejects(transaction(db, async client => {
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      await client.query('ALTER TABLE erp_asset_acquisition DISABLE TRIGGER erp_asset_acquisition_guard');
      await client.query(`UPDATE erp_asset_acquisition SET created_at = '2026-03-01T23:59:59.999999Z',
        reviewed_at = '2026-03-02T00:00:00Z' WHERE id = $1`, [accepted.id]);
      const pendingFilter = { asOf: '2026-03-01', status: 'PENDING' };
      const pending = await listAssetAcquisition(client, registrar, accepted.assetId, pendingFilter);
      assert.equal(pending.asOf, pendingFilter.asOf);
      assert.deepEqual(pending.postings.map(({ id, status, reviewedAt, reviewedBy, reviewReason, postedEntryId }) =>
        [id, status, reviewedAt, reviewedBy, reviewReason, postedEntryId]), [[accepted.id, 'PENDING', null, null, null, null]]);
      assert.deepEqual(await exportAssetAcquisition(client, registrar, accepted.assetId, pendingFilter),
        { schemaVersion: 1, assetId: accepted.assetId, filters: pendingFilter, ...pending });
      assert.deepEqual((await listAssetAcquisition(client, registrar, accepted.assetId,
        { ...pendingFilter, status: 'APPROVED' })).postings, []);
      assert.deepEqual((await listAssetAcquisition(client, registrar, accepted.assetId, { asOf: '2026-02-28' })).postings, []);
      const approved = await listAssetAcquisition(client, registrar, accepted.assetId, { asOf: '2026-03-02', status: 'APPROVED' });
      assert.deepEqual(approved.postings.map(({ status, postedEntryId }) => [status, postedEntryId]),
        [['APPROVED', posting.postedEntryId]]);
      throw rollback;
    }), error => error === rollback);
  });
  const otherBranch = winner === 0 ? 'horizonte-mg' : 'horizonte-sp';
  const otherAsset = winner === 0 ? other : asset;
  await assert.rejects(exportAssetAcquisitionPosting(db, actor('asset_registrar', otherBranch), accepted.assetId, accepted.id),
    { code: 'ASSET_ACQUISITION_NOT_FOUND' });
  await assert.rejects(exportAssetAcquisition(db, actor('asset_registrar', otherBranch), accepted.assetId), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(exportAssetAcquisition(db, actor('controller', branch), accepted.assetId), { code: 'ASSET_ACQUISITION_ACCESS_DENIED' });
  await assert.rejects(exportAssetAcquisition(db, registrar, 'ativo-invalido'), { code: 'INVALID_ASSET_IDENTIFIER' });
  assert.deepEqual(await exportAssetAcquisition(db, actor('asset_registrar', otherBranch), otherAsset.id), {
    schemaVersion: 1, assetId: otherAsset.id, postings: [], truncated: false,
  });
  assert.deepEqual(entries[0].lines, [
    { account: 'ASSET_CONTRIBUTED', debitMinor: '9007199254740991', creditMinor: '0' },
    { account: 'EQUITY_CONTRIBUTION', debitMinor: '0', creditMinor: '9007199254740991' },
  ]);
  assert.equal((await reconcileLedger(db, independent, { period: '2026-01' })).balanced, true);
  await assert.rejects(db.query('UPDATE erp_asset_acquisition SET source_reference = $2 WHERE id = $1', [accepted.id, 'ALTERADO']), /immutable/);
  await t.test('o dossiê identifica o estorno do lançamento original do ativo', async () => {
    const reversalId = randomUUID();
    const occurredAt = '2026-02-03T14:00:00.000Z';
    await transaction(db, client => postJournalDelta(client, independent, {
      module: 'asset_acquisition',
      documentId: posting.id,
      entries: [{
        id: reversalId, reversalOf: posting.id, sourceType: 'capital_contribution_reversal', sourceId: posting.sourceReference,
        occurredAt, currency: posting.currency,
        lines: entries[0].lines.map(line => ({
          account: line.account, debitMinor: Number(line.creditMinor), creditMinor: Number(line.debitMinor),
        })),
      }],
    }));
    const { rows: [{ id }] } = await db.query('SELECT id::text FROM erp_ledger_entry WHERE source_entry_id = $1', [reversalId]);
    assert.deepEqual(await exportAssetAcquisitionPosting(db, registrar, posting.assetId, posting.id, { check: '1' }), {
      ...acquisitionDossier,
      ledgerCheck: {
        status: 'DIVERGENT',
        differences: ['REVERSED'],
        reversalEvidence: { id, period: '2026-02', occurredAt, count: '1' },
      },
    });
    assert.deepEqual(await exportAssetAcquisitionPosting(db, registrar, posting.assetId, posting.id), acquisitionDossier);
  });
  await t.test('confronta a compra e o lançamento original sem alterar o razão ou o patrimônio', async () => {
    const scope = { companyId: 'horizonte', branchId: 'horizonte-sp' };
    const purchaseId = randomUUID();
    const amountMinor = 9007199254740991;
    const items = [{ sku: 'MAQUINA', quantity: 1, unitPriceMinor: amountMinor }];
    const apply = (purchase, action, role, payload = {}) => applyPurchaseAction(purchase, action, payload, actor(role));
    let purchase = apply(null, 'create', 'requester', { id: purchaseId, supplier: 'Fornecedor de teste', items });
    purchase = apply(purchase, 'submit', 'requester');
    purchase = apply(purchase, 'approve', 'approver');
    purchase = apply(purchase, 'receive', 'warehouse', { receiptId: 'R-MAQ', items });
    purchase = apply(purchase, 'invoice', 'accounts', { invoiceId: 'NF-MAQ', items });
    await transaction(db, async client => {
      await client.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
        [purchaseId, scope.companyId, scope.branchId, purchase]);
      await postJournalDelta(client, scope, { module: 'purchase', documentId: purchaseId, entries: purchase.journal });
    });
    const previewAsset = await activate('PREVIA-COMPRA', 'horizonte-sp');
    const input = { purchaseId, invoiceId: 'NF-MAQ', sku: 'MAQUINA' };
    const report = await previewAssetPurchaseAcquisition(db, manager, previewAsset.id, input);
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.source.amountMinor, String(amountMinor));
    assert.equal(report.source.quantity, '1');
    assert.ok(report.source.ledgerEntryId);
    assert.deepEqual(report.blockers, ['PURCHASE_INVENTORY_RECLASSIFICATION_REQUIRED']);
    assert.deepEqual(await listAssetAcquisition(db, manager, previewAsset.id), { postings: [], truncated: false });
    assert.deepEqual(await previewAssetPurchaseAcquisition(db, reviewer, previewAsset.id, input), report);
    await assert.rejects(previewAssetPurchaseAcquisition(db, actor('asset_registrar'), previewAsset.id, input),
      { code: 'ASSET_ACQUISITION_ACCESS_DENIED' });
    await assert.rejects(previewAssetPurchaseAcquisition(db, actor('asset_manager', 'horizonte-mg'), other.id, input),
      { code: 'ASSET_PURCHASE_ITEM_NOT_FOUND' });
    await assert.rejects(previewAssetPurchaseAcquisition(db, manager, previewAsset.id, { ...input, sku: 'OUTRO' }),
      { code: 'ASSET_PURCHASE_ITEM_NOT_FOUND' });
    const reversed = apply(purchase, 'reverse', 'controller', { type: 'invoice', id: input.invoiceId, reason: 'Estorno da nota' });
    await transaction(db, async client => {
      await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId, reversed]);
      await postJournalDelta(client, scope, { module: 'purchase', documentId: purchaseId, previousEntries: purchase.journal, entries: reversed.journal });
    });
    const after = await previewAssetPurchaseAcquisition(db, manager, previewAsset.id, input);
    assert.equal(after.source.ledgerEntryId, report.source.ledgerEntryId);
    assert.equal(after.source.ledgerReversed, true);
    assert.deepEqual(after.blockers, ['PURCHASE_INVENTORY_RECLASSIFICATION_REQUIRED', 'INVOICE_NOT_POSTED', 'INVOICE_LEDGER_UNAVAILABLE']);
  });
});
