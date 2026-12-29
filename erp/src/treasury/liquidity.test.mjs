import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { compareLiquidityBankOpening, compareLiquidityBankOpenings, compareLiquidityPlanScenario, createLiquidityPlan, exportLiquidityPlanDay, exportLiquidityPlanDossier, exportLiquidityPlanProjection, exportLiquidityPlanRegistry,
  exportLiquidityPlanExclusions, exportLiquidityPlanScenario, getLiquidityPlanDay, getLiquidityPlanExclusions, listLiquidityPlans, projectLiquidityPlan,
  reviewLiquidityPlan } from './liquidity.mjs';

const treasury = { id: 'treasury-sp', role: 'treasury', companyId: 'comp1', branchId: 'sp' };
const controller = { ...treasury, id: 'controller-sp', role: 'controller' };
const scenario = { reference: 'TES-DEZ', currency: 'BRL', asOf: '2026-12-20', through: '2026-12-22',
  openingMinor: '9007199254740999', minimumMinor: '9007199254740899', reason: 'Saldo de abertura conferido pela tesouraria' };

test('plano rejeita perfil, data e valores inválidos antes de consultar o banco', async () => {
  const db = { query: () => assert.fail('A validação deve ocorrer antes da consulta') };
  await assert.rejects(createLiquidityPlan(db, controller, scenario), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
  await assert.rejects(createLiquidityPlan(db, treasury, { ...scenario, through: '2027-12-21' }), { code: 'INVALID_LIQUIDITY_PLAN_RANGE' });
  await assert.rejects(createLiquidityPlan(db, treasury, { ...scenario, openingMinor: Number.MAX_SAFE_INTEGER + 1 }), { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
  await assert.rejects(createLiquidityPlan(db, treasury, { ...scenario, minimumMinor: '-1' }), { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
  await assert.rejects(listLiquidityPlans(db, treasury, { status: 'OPEN' }), { code: 'INVALID_LIQUIDITY_PLAN_STATUS' });
  await assert.rejects(listLiquidityPlans(db, { ...treasury, role: 'sales' }, { status: 'APPROVED' }), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
  await assert.rejects(exportLiquidityPlanRegistry(db, treasury, { status: 'OPEN' }), { code: 'INVALID_LIQUIDITY_PLAN_STATUS' });
  await assert.rejects(listLiquidityPlans(db, treasury, { includeTotal: 'yes' }), { code: 'INVALID_LIQUIDITY_PLAN_TOTAL' });
  await assert.rejects(listLiquidityPlans(db, treasury, { reviewAction: '0' }), { code: 'INVALID_LIQUIDITY_PLAN_REVIEW_ACTION' });
  await assert.rejects(listLiquidityPlans(db, treasury, { recordedThrough: '2025-02-29' }), { code: 'INVALID_LIQUIDITY_PLAN_RECORDED_THROUGH' });
  await assert.rejects(exportLiquidityPlanDossier(db, treasury, randomUUID(), { recordedThrough: '2026-12-01T00:00:00Z' }),
    { code: 'INVALID_LIQUIDITY_PLAN_RECORDED_THROUGH' });
  await assert.rejects(exportLiquidityPlanRegistry(db, { ...treasury, role: 'sales' }), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
  await assert.rejects(exportLiquidityPlanDossier(db, treasury, `${randomUUID()}\n`), { code: 'INVALID_LIQUIDITY_PLAN_ID' });
});

const connectionString = process.env.ERP_TEST_DATABASE_URL;
test('premissas de liquidez exigem revisão independente e projetam saldos diários exatos por moeda e filial', { skip: !connectionString }, async () => {
  const schema = `erp_liquidity_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql', './079-liquidity-plans.sql']) {
      await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await pool.query("INSERT INTO erp_company VALUES ('comp1','Companhia 1'),('comp2','Companhia 2'); INSERT INTO erp_branch VALUES ('comp1','sp','SP','BR-SP'),('comp1','mg','MG','BR-MG'),('comp2','sp','SP','BR-SP')");
    const purchase = { currency: 'BRL', invoices: [
      { id: 'VENCIDO', status: 'OPEN', totalMinor: 100, dueDate: '2026-12-19' },
      { id: 'BLOQUEADO', status: 'BLOCKED', totalMinor: 30 },
      { id: 'SEM-DATA', status: 'OPEN', totalMinor: 7 },
      { id: 'FUTURO', status: 'OPEN', totalMinor: 15, dueDate: '2026-12-23' },
    ] };
    const sale = { currency: 'BRL', invoices: [
      { id: 'RECEBER', outstandingMinor: 50, dueDate: '2026-12-22' },
      { id: 'INDEFINIDO', outstandingMinor: 9 },
      { id: 'REEMBOLSO', refundableMinor: 1, refundDueDate: '2026-12-21' },
    ] };
    await pool.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,'comp1','sp',$5),($2,'comp1','mg',$5),($3,'comp2','sp',$5),($4,'comp1','sp',$6)",
      [randomUUID(), randomUUID(), randomUUID(), randomUUID(), purchase, { ...purchase, currency: 'EUR' }]);
    const saleId = randomUUID();
    await pool.query("INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,'comp1','sp',$2)", [saleId, sale]);
    const create = data => transaction(pool, client => createLiquidityPlan(client, treasury, data));
    const plan = await create(scenario);
    const alternative = { openingMinor: '9007199254741000', minimumMinor: '9007199254740899' };
    assert.equal(plan.openingMinor, scenario.openingMinor);
    assert.equal(plan.status, 'PENDING');
    assert.deepEqual(await exportLiquidityPlanDossier(pool, controller, plan.id), { schemaVersion: 1, plan });
    const actionSelection = { planId: plan.id, reviewAction: '1' };
    const reviewList = await listLiquidityPlans(pool, controller, actionSelection);
    assert.deepEqual(reviewList.plans, [{ ...plan, reviewAction: { allowed: true, blocker: null } }]);
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, controller, actionSelection),
      { schemaVersion: 1, filters: { status: null, ...actionSelection }, ...reviewList });
    assert.deepEqual(await exportLiquidityPlanDossier(pool, controller, plan.id, { reviewAction: '1' }),
      { schemaVersion: 1, filters: { reviewAction: '1' }, plan: reviewList.plans[0] });
    assert.equal((await listLiquidityPlans(pool, treasury, actionSelection)).plans[0].reviewAction.blocker, 'LIQUIDITY_PLAN_ACCESS_DENIED');
    assert.equal((await listLiquidityPlans(pool, { ...controller, id: treasury.id }, actionSelection)).plans[0].reviewAction.blocker,
      'LIQUIDITY_PLAN_SEGREGATION');
    assert.equal((await listLiquidityPlans(pool, controller, { ...actionSelection, recordedThrough: plan.createdAt.toISOString().slice(0, 10) }))
      .plans[0].reviewAction.blocker, 'LIQUIDITY_PLAN_HISTORICAL_READ_ONLY');
    await assert.rejects(exportLiquidityPlanDossier(pool, { ...treasury, branchId: 'mg' }, plan.id), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportLiquidityPlanDossier(pool, { ...treasury, companyId: 'comp2' }, plan.id), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportLiquidityPlanDossier(pool, { ...treasury, role: 'sales' }, plan.id), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
    await assert.rejects(create({ ...scenario, reference: 'tes-dez' }), { code: 'LIQUIDITY_PLAN_DUPLICATE_REFERENCE' });
    await assert.rejects(projectLiquidityPlan(pool, treasury, plan.id), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    await assert.rejects(exportLiquidityPlanProjection(pool, treasury, plan.id), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    await assert.rejects(getLiquidityPlanExclusions(pool, treasury, plan.id, { reason: 'BLOCKED' }), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    await assert.rejects(compareLiquidityPlanScenario(pool, treasury, plan.id, alternative), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    await assert.rejects(exportLiquidityPlanScenario(pool, treasury, plan.id, alternative), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    const review = actor => transaction(pool, client => reviewLiquidityPlan(client, actor, plan.id, { decision: 'approve', reason: 'Conferido' }));
    await assert.rejects(review({ ...controller, id: treasury.id }), { code: 'LIQUIDITY_PLAN_SEGREGATION' });
    await assert.rejects(review({ ...controller, branchId: 'mg' }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    const decisions = await Promise.allSettled([review(controller), review(controller)]);
    assert.equal(decisions.filter(decision => decision.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(decision => decision.status === 'rejected').reason.code, 'LIQUIDITY_PLAN_ALREADY_REVIEWED');
    assert.equal((await exportLiquidityPlanDossier(pool, controller, plan.id, { reviewAction: '1' })).plan.reviewAction.blocker,
      'LIQUIDITY_PLAN_ALREADY_REVIEWED');
    const bankSelection = { accountCode: ' c-01 ', baselineOn: '2026-12-17', baselineMinor: '-100' };
    const localAccount = randomUUID();
    const remoteAccount = randomUUID();
    await pool.query(`INSERT INTO erp_bank_statement_account (id, company_id, branch_id, code, label, registered_by)
      VALUES ($1,'comp1','sp','C-01','Conta principal',$3), ($2,'comp1','mg','C-01','Conta remota',$3)`,
    [localAccount, remoteAccount, treasury.id]);
    await pool.query(`INSERT INTO erp_bank_statement_entry (id, company_id, branch_id, account_id, reference, posted_on, currency, direction, amount_minor, imported_by)
      SELECT gen_random_uuid(), 'comp1', branch, account_id, reference, posted_on, currency, direction, quantity, $3 FROM (VALUES
        ('sp',$1::uuid,'BASE',date '2026-12-17','BRL','CREDIT',990::bigint),
        ('sp',$1::uuid,'C1',date '2026-12-18','BRL','CREDIT',9007199254740991),
        ('sp',$1::uuid,'C2',date '2026-12-19','BRL','CREDIT',9007199254740991),
        ('sp',$1::uuid,'D1',date '2026-12-19','BRL','DEBIT',10),
        ('sp',$1::uuid,'OUTRA-MOEDA',date '2026-12-19','USD','CREDIT',900),
        ('sp',$1::uuid,'ABERTURA',date '2026-12-20','BRL','CREDIT',900),
        ('mg',$2::uuid,'REMOTO',date '2026-12-19','BRL','CREDIT',900)
      ) AS movements(branch,account_id,reference,posted_on,currency,direction,quantity)`,
    [localAccount, remoteAccount, treasury.id]);
    assert.deepEqual(await compareLiquidityBankOpening(pool, controller, plan.id, bankSelection), {
      schemaVersion: 1, basis: 'DECLARED_CLOSING_AND_IMPORTED_ENTRIES', planId: plan.id, currency: 'BRL',
      account: { code: 'C-01', label: 'Conta principal' }, baselineOn: '2026-12-17', baselineMinor: '-100',
      planAsOf: '2026-12-20', entryCount: '3', creditMinor: '18014398509481982', debitMinor: '10', netMinor: '18014398509481972',
      calculatedOpeningMinor: '18014398509481872', planOpeningMinor: scenario.openingMinor, differenceMinor: '9007199254740873',
    });
    await assert.rejects(compareLiquidityBankOpening(pool, { ...controller, branchId: 'mg' }, plan.id, bankSelection),
      { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(compareLiquidityBankOpening(pool, controller, plan.id, { ...bankSelection, baselineOn: plan.asOf }),
      { code: 'INVALID_LIQUIDITY_BANK_BASELINE_DATE' });
    await assert.rejects(compareLiquidityBankOpening(pool, controller, plan.id, { ...bankSelection, accountCode: 'DESCONHECIDA' }),
      { code: 'LIQUIDITY_BANK_ACCOUNT_NOT_FOUND' });
    await pool.query(`INSERT INTO erp_bank_statement_account (id, company_id, branch_id, code, label, registered_by)
      VALUES (gen_random_uuid(),'comp1','sp','C-02','Segunda conta',$1),
        (gen_random_uuid(),'comp1','mg','C-03','Conta exclusiva de MG',$1)`, [treasury.id]);
    const portfolio = { baselineOn: bankSelection.baselineOn, accounts: [
      { accountCode: bankSelection.accountCode, baselineMinor: '-100' }, { accountCode: 'C-02', baselineMinor: '9007199254740999' },
    ] };
    const multiple = await compareLiquidityBankOpenings(pool, controller, plan.id, portfolio);
    assert.deepEqual(multiple.accounts.map(row => [row.account.code, row.entryCount, row.calculatedOpeningMinor]), [
      ['C-01', '3', '18014398509481872'], ['C-02', '0', '9007199254740999'],
    ]);
    assert.deepEqual(multiple.totals, { baselineMinor: '9007199254740899', entryCount: '3',
      creditMinor: '18014398509481982', debitMinor: '10', netMinor: '18014398509481972', calculatedOpeningMinor: '27021597764222871' });
    assert.equal(multiple.differenceMinor, '18014398509481872');
    await pool.query(`UPDATE erp_bank_statement_entry SET matched_sale_id = $1, matched_receipt_id = 'REC-01',
      sale_matched_by = $2, sale_matched_at = now() WHERE account_id = $3 AND reference = 'C1'`, [saleId, treasury.id, localAccount]);
    const bankAudit = await compareLiquidityBankOpenings(pool, controller, plan.id, { ...portfolio, reconciliation: '1' });
    const expectedBankAudit = {
      matched: { entryCount: '1', creditMinor: '9007199254740991', debitMinor: '0', netMinor: '9007199254740991' },
      unmatched: { entryCount: '2', creditMinor: '9007199254740991', debitMinor: '10', netMinor: '9007199254740981' },
    };
    assert.deepEqual(bankAudit.reconciliation, expectedBankAudit);
    assert.deepEqual(bankAudit.accounts[0].reconciliation, expectedBankAudit);
    assert.equal(bankAudit.accounts[1].reconciliation.unmatched.entryCount, '0');
    assert.deepEqual(bankAudit.totals, multiple.totals);
    assert.equal(bankAudit.differenceMinor, multiple.differenceMinor);
    const singleBankAudit = await compareLiquidityBankOpening(pool, controller, plan.id, { ...bankSelection, reconciliation: '1' });
    assert.deepEqual(singleBankAudit.reconciliation, expectedBankAudit);
    await assert.rejects(compareLiquidityBankOpenings(pool, controller, plan.id, { ...portfolio, reconciliation: '0' }),
      { code: 'INVALID_LIQUIDITY_BANK_RECONCILIATION' });
    await assert.rejects(compareLiquidityBankOpenings(pool, controller, plan.id, { ...portfolio, accounts: [
      ...portfolio.accounts, { accountCode: 'C-01', baselineMinor: '0' },
    ] }), { code: 'DUPLICATE_LIQUIDITY_BANK_ACCOUNT' });
    await assert.rejects(compareLiquidityBankOpenings(pool, controller, plan.id, { ...portfolio, accounts: [
      ...portfolio.accounts, { accountCode: 'C-03', baselineMinor: '0' },
    ] }), { code: 'LIQUIDITY_BANK_ACCOUNT_NOT_FOUND' });
    const report = await projectLiquidityPlan(pool, controller, plan.id);
    assert.deepEqual(await exportLiquidityPlanDossier(pool, treasury, plan.id), { schemaVersion: 1, plan: report.plan });
    const { projection } = report;
    assert.deepEqual(projection.days, [
      { date: '2026-12-20', inflowMinor: '0', outflowMinor: '100', closingMinor: '9007199254740899', shortfallMinor: '0' },
      { date: '2026-12-21', inflowMinor: '0', outflowMinor: '1', closingMinor: '9007199254740898', shortfallMinor: '1' },
      { date: '2026-12-22', inflowMinor: '50', outflowMinor: '0', closingMinor: '9007199254740948', shortfallMinor: '0' },
    ]);
    assert.equal(projection.firstShortfallDate, '2026-12-21');
    assert.deepEqual(projection.shortfallPeriods, [{ from: '2026-12-21', through: '2026-12-21', dayCount: 1,
      peakDate: '2026-12-21', peakShortfallMinor: '1', recoveryDate: '2026-12-22' }]);
    assert.equal(projection.blockedMinor, '30');
    assert.equal(projection.undatedInflowMinor, '9');
    assert.equal(projection.undatedOutflowMinor, '7');
    assert.equal(projection.beyondHorizonOutflowMinor, '15');
    const summarizedProjection = await projectLiquidityPlan(pool, controller, plan.id, { summary: '1' });
    assert.deepEqual(summarizedProjection, { ...report, summary: { inflowMinor: '50', outflowMinor: '101', netMinor: '-51',
      closingMinor: '9007199254740948', activeDays: 3, daysBelowMinimum: 1, lowestClosingDate: '2026-12-21',
      lowestClosingMinor: '9007199254740898', requiredOpeningMinor: '9007199254741000', additionalOpeningMinor: '1' } });
    assert.deepEqual(await exportLiquidityPlanProjection(pool, treasury, plan.id, { summary: '1' }),
      { schemaVersion: 1, ...summarizedProjection });
    await assert.rejects(projectLiquidityPlan(pool, controller, plan.id, { summary: '0' }), { code: 'INVALID_LIQUIDITY_PROJECTION_SUMMARY' });
    await assert.rejects(projectLiquidityPlan(pool, controller, plan.id, { openingExposure: '0' }), { code: 'INVALID_LIQUIDITY_OPENING_EXPOSURE' });
    const undatedSelection = { reason: 'UNDATED', limit: 1 };
    const undated = await getLiquidityPlanExclusions(pool, controller, plan.id, undatedSelection);
    assert.deepEqual(undated.totals, { inflowMinor: '9', outflowMinor: '7' });
    assert.deepEqual(undated.pagination, { limit: 1, offset: 0, total: 2, nextOffset: 1 });
    assert.deepEqual(undated.documents.map(row => [row.invoiceId, row.direction]), [['SEM-DATA', 'outflow']]);
    const nextSelection = { ...undatedSelection, offset: undated.pagination.nextOffset };
    const next = await getLiquidityPlanExclusions(pool, controller, plan.id, nextSelection);
    assert.deepEqual(next.documents.map(row => [row.invoiceId, row.direction]), [['INDEFINIDO', 'inflow']]);
    assert.deepEqual(next.totals, undated.totals);
    assert.deepEqual(await exportLiquidityPlanExclusions(pool, treasury, plan.id, nextSelection), { schemaVersion: 1, ...next });
    const typeSelection = { ...undatedSelection, field: 'collectibleMinor' };
    const typedExclusion = await getLiquidityPlanExclusions(pool, controller, plan.id, typeSelection);
    assert.deepEqual(typedExclusion.documents, next.documents);
    assert.deepEqual(typedExclusion.filters, { field: 'collectibleMinor' });
    assert.deepEqual(typedExclusion.pagination, { limit: 1, offset: 0, total: 1, nextOffset: null });
    assert.deepEqual(typedExclusion.totals, { inflowMinor: '9', outflowMinor: '0' });
    assert.deepEqual(await exportLiquidityPlanExclusions(pool, treasury, plan.id, typeSelection), { schemaVersion: 1, ...typedExclusion });
    const exactExclusion = { ...undatedSelection, documentId: next.documents[0].documentId.toUpperCase(), invoiceId: ' INDEFINIDO ' };
    const exactUndated = await getLiquidityPlanExclusions(pool, controller, plan.id, exactExclusion);
    assert.deepEqual(exactUndated.documents, next.documents);
    assert.deepEqual(exactUndated.totals, { inflowMinor: '9', outflowMinor: '0' });
    assert.deepEqual(exactUndated.pagination, { limit: 1, offset: 0, total: 1, nextOffset: null });
    assert.deepEqual(exactUndated.filters, { documentId: next.documents[0].documentId, invoiceId: 'INDEFINIDO' });
    assert.deepEqual(await exportLiquidityPlanExclusions(pool, treasury, plan.id, exactExclusion), { schemaVersion: 1, ...exactUndated });
    const exclusionRange = { ...undatedSelection, minAmountMinor: '7', maxAmountMinor: '7' };
    const rangedExclusions = await getLiquidityPlanExclusions(pool, controller, plan.id, exclusionRange);
    assert.deepEqual(rangedExclusions.documents, undated.documents);
    assert.deepEqual(rangedExclusions.totals, { inflowMinor: '0', outflowMinor: '7' });
    assert.deepEqual(rangedExclusions.pagination, { limit: 1, offset: 0, total: 1, nextOffset: null });
    assert.deepEqual(rangedExclusions.filters, { minAmountMinor: '7', maxAmountMinor: '7' });
    assert.deepEqual(await exportLiquidityPlanExclusions(pool, treasury, plan.id, exclusionRange), { schemaVersion: 1, ...rangedExclusions });
    for (const [reason, invoice, outflowMinor] of [['BLOCKED', 'BLOQUEADO', '30'], ['AFTER_HORIZON', 'FUTURO', '15']]) {
      const excluded = await getLiquidityPlanExclusions(pool, controller, plan.id, { reason });
      assert.deepEqual(excluded.documents.map(row => row.invoiceId), [invoice]);
      assert.deepEqual(excluded.totals, { inflowMinor: '0', outflowMinor });
      if (reason === 'AFTER_HORIZON') {
        const { dueDate } = excluded.documents[0];
        const window = { dueFrom: dueDate, dueTo: dueDate };
        assert.deepEqual(await exportLiquidityPlanExclusions(pool, treasury, plan.id, { reason, ...window }),
          { schemaVersion: 1, ...excluded, filters: window });
      }
    }
    assert.equal((await getLiquidityPlanExclusions(pool, controller, plan.id, { reason: 'UNDATED', dueTo: plan.through })).pagination.total, 0);
    await assert.rejects(getLiquidityPlanExclusions(pool, controller, plan.id, { reason: 'INVALID' }), { code: 'INVALID_LIQUIDITY_EXCLUSION_REASON' });
    await assert.rejects(getLiquidityPlanExclusions(pool, { ...controller, branchId: 'mg' }, plan.id, undatedSelection),
      { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    const detail = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { limit: '1' });
    assert.deepEqual(detail.day, projection.days[0]);
    assert.deepEqual(detail.documents.map(({ invoiceId, direction, carriedForward, amountMinor }) => ({ invoiceId, direction, carriedForward, amountMinor })),
      [{ invoiceId: 'VENCIDO', direction: 'outflow', carriedForward: true, amountMinor: '100' }]);
    assert.deepEqual(detail.pagination, { limit: 1, offset: 0, total: 1, nextOffset: null });
    assert.deepEqual(await exportLiquidityPlanDay(pool, treasury, plan.id, plan.asOf, { limit: 1 }), { schemaVersion: 1, ...detail });
    const pastDueSelection = { direction: 'OUTFLOW', timing: 'OVERDUE', offset: '1' };
    const pastDueDetails = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, pastDueSelection);
    assert.deepEqual(pastDueDetails.day, detail.day);
    assert.deepEqual(pastDueDetails.filters, { direction: 'OUTFLOW', timing: 'OVERDUE' });
    assert.deepEqual(pastDueDetails.totals, { inflowMinor: '0', outflowMinor: '100' });
    assert.equal(pastDueDetails.pagination.total, 1);
    assert.deepEqual(pastDueDetails.documents, []);
    assert.deepEqual(await exportLiquidityPlanDay(pool, treasury, plan.id, plan.asOf, pastDueSelection), { schemaVersion: 1, ...pastDueDetails });
    const exactDay = { ...pastDueSelection, documentId: detail.documents[0].documentId, invoiceId: 'VENCIDO' };
    const exactPastDue = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, exactDay);
    assert.deepEqual(exactPastDue.day, detail.day);
    assert.deepEqual(exactPastDue.totals, { inflowMinor: '0', outflowMinor: '100' });
    assert.equal(exactPastDue.pagination.total, 1);
    assert.deepEqual(exactPastDue.documents, []);
    assert.deepEqual(await exportLiquidityPlanDay(pool, treasury, plan.id, plan.asOf, exactDay), { schemaVersion: 1, ...exactPastDue });
    const rangedDay = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, {
      direction: 'OUTFLOW', minAmountMinor: '100', maxAmountMinor: '9007199254741000',
    });
    assert.deepEqual(rangedDay.day, detail.day);
    assert.deepEqual(rangedDay.documents, detail.documents);
    const originalDueDate = detail.documents[0].dueDate;
    const dayWindow = { direction: 'OUTFLOW', dueFrom: originalDueDate, dueTo: originalDueDate, offset: '1' };
    const dueWindow = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, dayWindow);
    assert.deepEqual(dueWindow.day, detail.day);
    assert.deepEqual(dueWindow.totals, { inflowMinor: '0', outflowMinor: '100' });
    assert.equal(dueWindow.pagination.total, 1);
    assert.deepEqual(dueWindow.documents, []);
    assert.deepEqual(await exportLiquidityPlanDay(pool, treasury, plan.id, plan.asOf, dayWindow), { schemaVersion: 1, ...dueWindow });
    assert.equal((await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { dueFrom: plan.asOf })).pagination.total, 0);
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { dueFrom: plan.asOf, dueTo: originalDueDate }),
      { code: 'INVALID_LIQUIDITY_DOCUMENT_DUE_RANGE' });
    const zeroRange = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { maxAmountMinor: '0' });
    assert.deepEqual(zeroRange.day, detail.day);
    assert.deepEqual(zeroRange.totals, { inflowMinor: '0', outflowMinor: '0' });
    assert.equal(zeroRange.pagination.total, 0);
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { minAmountMinor: '101', maxAmountMinor: '100' }),
      { code: 'INVALID_LIQUIDITY_DOCUMENT_AMOUNT_RANGE' });
    await assert.rejects(getLiquidityPlanExclusions(pool, controller, plan.id, { reason: 'UNDATED', maxAmountMinor: '-1' }),
      { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    const otherInvoice = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { ...exactDay, invoiceId: 'vencido' });
    assert.equal(otherInvoice.pagination.total, 0);
    assert.deepEqual(otherInvoice.totals, { inflowMinor: '0', outflowMinor: '0' });
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { documentId: 'inválido' }),
      { code: 'INVALID_LIQUIDITY_DOCUMENT_ID' });
    await assert.rejects(getLiquidityPlanExclusions(pool, controller, plan.id, { reason: 'UNDATED', invoiceId: '  ' }),
      { code: 'INVALID_LIQUIDITY_PLAN_INPUT' });
    const dueOnDay = await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { timing: 'DUE_ON_DAY' });
    assert.deepEqual(dueOnDay.totals, { inflowMinor: '0', outflowMinor: '0' });
    assert.deepEqual(dueOnDay.documents, []);
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { direction: 'INVALID' }), { code: 'INVALID_LIQUIDITY_DAY_FILTER' });
    const refund = await getLiquidityPlanDay(pool, controller, plan.id, '2026-12-21');
    assert.deepEqual(refund.day, projection.days[1]);
    assert.equal(refund.documents[0].invoiceId, 'REEMBOLSO');
    const refundTypeSelection = { direction: 'OUTFLOW', field: 'refundableMinor', limit: 1 };
    const typedRefund = await getLiquidityPlanDay(pool, controller, plan.id, '2026-12-21', refundTypeSelection);
    assert.deepEqual(typedRefund.documents, refund.documents);
    assert.deepEqual(typedRefund.day, refund.day);
    assert.deepEqual(typedRefund.filters, { direction: 'OUTFLOW', field: 'refundableMinor' });
    assert.deepEqual(typedRefund.totals, { inflowMinor: '0', outflowMinor: '1' });
    assert.deepEqual(await exportLiquidityPlanDay(pool, treasury, plan.id, '2026-12-21', refundTypeSelection), { schemaVersion: 1, ...typedRefund });
    const absentType = await getLiquidityPlanDay(pool, controller, plan.id, '2026-12-21', { field: 'payableMinor' });
    assert.equal(absentType.pagination.total, 0);
    assert.deepEqual(absentType.day, refund.day);
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, '2026-12-21', { field: 'UNKNOWN' }),
      { code: 'INVALID_LIQUIDITY_DOCUMENT_FIELD' });
    assert.deepEqual((await getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { offset: '1' })).documents, []);
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, '2026-12-19'), { code: 'INVALID_LIQUIDITY_DAY_DATE' });
    await assert.rejects(getLiquidityPlanDay(pool, controller, plan.id, plan.asOf, { limit: 101 }), { code: 'INVALID_LIQUIDITY_DAY_PAGE' });
    await assert.rejects(getLiquidityPlanDay(pool, { ...controller, branchId: 'mg' }, plan.id, plan.asOf), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    const exportProjection = actor => transaction(pool, client => exportLiquidityPlanProjection(client, actor, plan.id),
      { consistentSnapshot: true });
    const serialized = JSON.parse(JSON.stringify(await exportProjection(treasury)));
    assert.deepEqual(serialized, JSON.parse(JSON.stringify({ schemaVersion: 1, ...report })));
    assert.equal(serialized.plan.openingMinor, '9007199254740999');
    assert.equal(serialized.projection.days[0].closingMinor, '9007199254740899');
    await assert.rejects(exportProjection({ ...treasury, branchId: 'mg' }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportProjection({ ...treasury, companyId: 'comp2' }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportProjection({ ...treasury, role: 'sales' }), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
    await assert.rejects(compareLiquidityPlanScenario(pool, { ...controller, branchId: 'mg' }, plan.id, alternative),
      { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(compareLiquidityPlanScenario(pool, controller, plan.id, { ...alternative, minimumMinor: '-1' }),
      { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    const comparison = await compareLiquidityPlanScenario(pool, controller, plan.id, alternative);
    assert.deepEqual(comparison.projection, projection);
    assert.equal(comparison.scenario.openingMinor, alternative.openingMinor);
    assert.equal(comparison.scenario.minimumMinor, alternative.minimumMinor);
    assert.deepEqual(comparison.scenario.projection, { ...projection, firstShortfallDate: null, shortfallPeriods: [], days: [
      { ...projection.days[0], closingMinor: '9007199254740900' },
      { ...projection.days[1], closingMinor: '9007199254740899', shortfallMinor: '0' },
      { ...projection.days[2], closingMinor: '9007199254740949' },
    ] });
    assert.deepEqual(comparison.shortfall, {
      baseline: { daysBelowMinimum: 1, lowestClosingDate: '2026-12-21', lowestClosingMinor: '9007199254740898',
        requiredOpeningMinor: '9007199254741000', additionalOpeningMinor: '1' },
      alternative: { daysBelowMinimum: 0, lowestClosingDate: '2026-12-21', lowestClosingMinor: '9007199254740899',
        requiredOpeningMinor: '9007199254741000', additionalOpeningMinor: '0' },
    });
    const expenseSelection = { ...alternative, adjustmentDate: '2026-12-21', adjustmentDirection: 'OUTFLOW',
      adjustmentMinor: '9007199254741001' };
    const expense = await compareLiquidityPlanScenario(pool, controller, plan.id, expenseSelection);
    assert.deepEqual(expense.projection, projection);
    assert.deepEqual(expense.scenario.adjustment, { date: '2026-12-21', direction: 'OUTFLOW', amountMinor: '9007199254741001' });
    assert.deepEqual(expense.scenario.projection.days.map(row => [row.outflowMinor, row.closingMinor]), [
      ['100', '9007199254740900'], ['9007199254741002', '-102'], ['0', '-52'],
    ]);
    assert.equal(expense.scenario.projection.firstShortfallDate, '2026-12-21');
    assert.equal(expense.shortfall.alternative.additionalOpeningMinor, '9007199254741001');
    assert.deepEqual(await exportLiquidityPlanScenario(pool, controller, plan.id, expenseSelection), { schemaVersion: 1, ...expense });
    const adjustments = [
      expense.scenario.adjustment,
      { date: '2026-12-21', direction: 'INFLOW', amountMinor: '9007199254741000' },
      { date: '2026-12-22', direction: 'INFLOW', amountMinor: '2' },
    ];
    const batchSelection = { ...alternative, adjustments: JSON.stringify(adjustments) };
    const batch = await compareLiquidityPlanScenario(pool, controller, plan.id, batchSelection);
    assert.deepEqual(batch.projection, projection);
    assert.deepEqual(batch.scenario.adjustments, adjustments);
    assert.deepEqual(batch.scenario.projection.days.map(row => [row.inflowMinor, row.outflowMinor, row.closingMinor]), [
      ['0', '100', '9007199254740900'], ['9007199254741000', '9007199254741002', '9007199254740898'],
      ['52', '0', '9007199254740950'],
    ]);
    assert.equal(batch.scenario.projection.firstShortfallDate, '2026-12-21');
    assert.deepEqual(await exportLiquidityPlanScenario(pool, controller, plan.id, batchSelection), { schemaVersion: 1, ...batch });
    for (const assumptions of [
      { ...alternative, adjustmentDate: expenseSelection.adjustmentDate },
      { ...expenseSelection, adjustmentDate: '2026-12-19' }, { ...expenseSelection, adjustmentDate: '2026-12-23' },
      { ...expenseSelection, adjustmentDate: '2026-02-30' }, { ...expenseSelection, adjustmentDirection: 'DEBIT' },
      { ...expenseSelection, adjustmentMinor: '0' }, { ...expenseSelection, adjustmentMinor: '-1' },
      { ...expenseSelection, adjustmentMinor: Number.MAX_SAFE_INTEGER + 1 },
      { ...alternative, adjustments: 'not-json' }, { ...alternative, adjustments: [] },
      { ...alternative, adjustments: [null] }, { ...alternative, adjustments: Array(11).fill(adjustments[0]) },
      { ...expenseSelection, adjustments },
    ]) await assert.rejects(compareLiquidityPlanScenario(pool, controller, plan.id, assumptions),
      { code: 'INVALID_LIQUIDITY_SCENARIO_ADJUSTMENT' });
    const stressed = await compareLiquidityPlanScenario(pool, controller, plan.id, { ...alternative, openingMinor: '-9007199254741000' });
    assert.equal(stressed.shortfall.alternative.daysBelowMinimum, 3);
    assert.equal(stressed.shortfall.alternative.additionalOpeningMinor, '18014398509482000');
    assert.deepEqual(stressed.scenario.projection.shortfallPeriods, [{ from: '2026-12-20', through: '2026-12-22', dayCount: 3,
      peakDate: '2026-12-21', peakShortfallMinor: '18014398509482000', recoveryDate: null }]);
    const delaySelection = { ...alternative, receiptDelayDays: '1' };
    const delayed = await compareLiquidityPlanScenario(pool, controller, plan.id, delaySelection);
    assert.deepEqual(delayed.projection, projection);
    assert.deepEqual(delayed.scenario.receiptDelay, { days: 1, affectedDocumentCount: 1, affectedMinor: '50', deferredBeyondHorizonMinor: '50' });
    assert.equal(delayed.scenario.projection.days[2].inflowMinor, '0');
    assert.equal(delayed.scenario.projection.beyondHorizonInflowMinor, String(BigInt(projection.beyondHorizonInflowMinor) + 50n));
    assert.deepEqual(delayed.scenario.projection.days.map(day => day.outflowMinor), projection.days.map(day => day.outflowMinor));
    const combinedSelection = { ...delaySelection, outflowAdvanceDays: '365' };
    const combined = await compareLiquidityPlanScenario(pool, controller, plan.id, combinedSelection);
    assert.deepEqual(combined.projection, projection);
    assert.deepEqual(combined.scenario.receiptDelay, delayed.scenario.receiptDelay);
    assert.deepEqual(combined.scenario.outflowAdvance, { days: 365, affectedDocumentCount: 1, affectedMinor: '1' });
    assert.equal(combined.scenario.projection.days[0].outflowMinor, String(BigInt(projection.days[0].outflowMinor) + 1n));
    assert.equal(combined.scenario.projection.days[1].outflowMinor, '0');
    assert.equal(combined.scenario.projection.blockedMinor, projection.blockedMinor);
    const injection = await compareLiquidityPlanScenario(pool, controller, plan.id, { ...combinedSelection, shiftedLimit: 1,
      adjustmentDate: plan.through, adjustmentDirection: 'INFLOW', adjustmentMinor: '350' });
    assert.deepEqual(injection.scenario.projection.days.slice(0, 2), combined.scenario.projection.days.slice(0, 2));
    assert.equal(injection.scenario.projection.days[2].inflowMinor, '350');
    assert.deepEqual(injection.scenario.receiptDelay, combined.scenario.receiptDelay);
    assert.deepEqual(injection.scenario.outflowAdvance, combined.scenario.outflowAdvance);
    assert.equal(injection.scenario.shiftedDocuments.pagination.total, 2);
    const firstShift = await compareLiquidityPlanScenario(pool, controller, plan.id, { ...combinedSelection, shiftedLimit: '1' });
    const secondShift = await compareLiquidityPlanScenario(pool, controller, plan.id, { ...combinedSelection, shiftedLimit: '1', shiftedOffset: '1' });
    assert.deepEqual(firstShift.scenario.projection, combined.scenario.projection);
    assert.deepEqual(secondShift.scenario.projection, combined.scenario.projection);
    assert.deepEqual(firstShift.scenario.shiftedDocuments.pagination, { limit: 1, offset: 0, total: 2, nextOffset: 1 });
    assert.equal(secondShift.scenario.shiftedDocuments.pagination.nextOffset, null);
    const shiftedDocuments = [...firstShift.scenario.shiftedDocuments.documents, ...secondShift.scenario.shiftedDocuments.documents];
    assert.deepEqual(shiftedDocuments.sort((left, right) => left.direction.localeCompare(right.direction))
      .map(({ direction, fromDate, toDate, amountMinor }) => [direction, fromDate, toDate, amountMinor]),
    [['inflow', '2026-12-22', null, '50'], ['outflow', '2026-12-21', '2026-12-20', '1']]);
    const zeroAdvance = await compareLiquidityPlanScenario(pool, controller, plan.id, { ...alternative, outflowAdvanceDays: '0' });
    assert.deepEqual(zeroAdvance.scenario.projection, comparison.scenario.projection);
    assert.deepEqual(zeroAdvance.scenario.outflowAdvance, { days: 0, affectedDocumentCount: 0, affectedMinor: '0' });
    await assert.rejects(compareLiquidityPlanScenario(pool, controller, plan.id, { ...alternative, outflowAdvanceDays: '-1' }),
      { code: 'INVALID_LIQUIDITY_OUTFLOW_ADVANCE' });
    const fixtureRollback = new Error('Descartar fatura vencida do cenário');
    await assert.rejects(transaction(pool, async client => {
      await client.query("INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,'comp1','sp',$2)",
        [randomUUID(), { currency: 'BRL', invoices: [{ id: 'VENCIDA', outstandingMinor: 23, dueDate: '2026-12-15' }] }]);
      const result = await compareLiquidityPlanScenario(client, controller, plan.id, delaySelection);
      assert.equal(result.projection.days[0].inflowMinor, '23');
      assert.equal(result.scenario.projection.days[0].inflowMinor, '0');
      assert.equal(result.scenario.projection.days[1].inflowMinor, '23');
      assert.deepEqual(result.scenario.receiptDelay, { days: 1, affectedDocumentCount: 2, affectedMinor: '73', deferredBeyondHorizonMinor: '50' });
      throw fixtureRollback;
    }), error => error === fixtureRollback);
    await assert.rejects(compareLiquidityPlanScenario(pool, controller, plan.id, { ...alternative, receiptDelayDays: '366' }),
      { code: 'INVALID_LIQUIDITY_RECEIPT_DELAY' });
    const exportScenario = (actor = controller, assumptions = alternative) =>
      transaction(pool, client => exportLiquidityPlanScenario(client, actor, plan.id, assumptions), { consistentSnapshot: true });
    const scenarioEvidence = JSON.parse(JSON.stringify(await exportScenario()));
    assert.deepEqual(await exportScenario(controller, delaySelection), { schemaVersion: 1, ...delayed });
    assert.deepEqual(await exportScenario(controller, combinedSelection), { schemaVersion: 1, ...combined });
    assert.deepEqual(await exportScenario(controller, { ...combinedSelection, shiftedLimit: '1' }), { schemaVersion: 1, ...firstShift });
    assert.deepEqual(scenarioEvidence, JSON.parse(JSON.stringify({ schemaVersion: 1, ...comparison })));
    assert.equal(scenarioEvidence.plan.status, 'APPROVED');
    assert.equal(scenarioEvidence.scenario.projection.days[0].closingMinor, '9007199254740900');
    await assert.rejects(exportScenario({ ...controller, branchId: 'mg' }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportScenario({ ...controller, companyId: 'comp2' }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
    await assert.rejects(exportScenario({ ...controller, role: 'sales' }), { code: 'LIQUIDITY_PLAN_ACCESS_DENIED' });
    await assert.rejects(exportScenario(controller, { ...alternative, minimumMinor: '-1' }), { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    assert.equal((await listLiquidityPlans(pool, treasury)).plans[0].openingMinor, scenario.openingMinor);
    const secondPlan = await create({ ...scenario, reference: 'TES-DEVOLVIDO', openingMinor: '-50', minimumMinor: '0' });
    const rejected = await transaction(pool, client => reviewLiquidityPlan(client, controller, secondPlan.id, { decision: 'reject', reason: 'Validar saldo inicial' }));
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.openingMinor, '-50');
    assert.deepEqual(await exportLiquidityPlanDossier(pool, treasury, rejected.id), { schemaVersion: 1, plan: rejected });
    await assert.rejects(projectLiquidityPlan(pool, treasury, rejected.id), { code: 'LIQUIDITY_PLAN_NOT_APPROVED' });
    assert.deepEqual(await listLiquidityPlans(pool, { ...treasury, companyId: 'comp2' }), { plans: [], truncated: false });
    await pool.query(`INSERT INTO erp_liquidity_plan
      (id, company_id, branch_id, reference, currency, as_of, through_date, opening_minor, minimum_minor, reason, created_by, created_at)
      SELECT id, 'comp1', 'sp', 'PENDENTE-' || position, 'BRL', '2026-12-20', '2026-12-22', 0, 0, 'Premissa em revisão',
        $2, '2100-01-01'::timestamptz
      FROM unnest($1::uuid[]) WITH ORDINALITY AS pending(id, position)`,
    [Array.from({ length: 101 }, () => randomUUID()), treasury.id]);
    const recent = await listLiquidityPlans(pool, treasury);
    assert.equal(recent.truncated, true);
    assert.equal(recent.plans.length, 100);
    assert.ok(recent.plans.every(candidate => candidate.status === 'PENDING'));
    assert.deepEqual(await listLiquidityPlans(pool, treasury, { status: 'PENDING' }), recent);
    assert.equal(recent.nextCursor, recent.plans.at(-1).id);
    const pageFilters = { status: 'PENDING', cursor: recent.nextCursor };
    const nextPlanPage = await listLiquidityPlans(pool, treasury, { ...pageFilters, cursor: recent.nextCursor.toUpperCase() });
    assert.equal(nextPlanPage.truncated, false);
    assert.equal(nextPlanPage.plans.length, 1);
    assert.ok(nextPlanPage.plans[0].id < recent.nextCursor);
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, treasury, pageFilters),
      { schemaVersion: 1, filters: pageFilters, ...nextPlanPage });
    const countFilters = { status: 'PENDING', includeTotal: '1' };
    assert.deepEqual(await listLiquidityPlans(pool, treasury, countFilters), { ...recent, total: '101' });
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, treasury, { ...pageFilters, ...countFilters }),
      { schemaVersion: 1, filters: { ...pageFilters, ...countFilters }, ...nextPlanPage, total: '101' });
    assert.deepEqual(await listLiquidityPlans(pool, { ...treasury, branchId: 'mg' }, countFilters),
      { plans: [], truncated: false, total: '0' });
    await assert.rejects(listLiquidityPlans(pool, { ...treasury, branchId: 'mg' }, pageFilters),
      { code: 'INVALID_LIQUIDITY_PLAN_CURSOR' });
    const exact = await listLiquidityPlans(pool, treasury, { planId: plan.id.toUpperCase() });
    assert.deepEqual(exact.plans.map(candidate => candidate.id), [plan.id]);
    const liquiditySelection = { reference: ` ${plan.reference.toLowerCase()} `, currency: plan.currency, from: plan.through, to: plan.through };
    const filteredLiquidity = await listLiquidityPlans(pool, controller, liquiditySelection);
    assert.equal(filteredLiquidity.truncated, false);
    assert.deepEqual(filteredLiquidity.plans.map(candidate => candidate.id), [plan.id]);
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, controller, liquiditySelection), {
      schemaVersion: 1, filters: { status: null, ...liquiditySelection, reference: plan.reference.toLowerCase() }, ...filteredLiquidity,
    });
    for (const mismatch of [{ currency: 'JPY' }, { reference: '%' }, { from: '2100-01-01', to: '2100-01-01' }]) {
      assert.deepEqual(await listLiquidityPlans(pool, treasury, { ...liquiditySelection, ...mismatch }), { plans: [], truncated: false });
    }
    assert.deepEqual(await listLiquidityPlans(pool, { ...treasury, branchId: 'mg' }, liquiditySelection), { plans: [], truncated: false });
    await assert.rejects(listLiquidityPlans(pool, treasury, { from: '2026-12-22', to: '2026-12-20' }), { code: 'INVALID_LIQUIDITY_PLAN_RANGE' });
    const approved = await listLiquidityPlans(pool, controller, { status: 'APPROVED' });
    assert.equal(approved.truncated, false);
    assert.deepEqual(approved.plans.map(candidate => candidate.id), [plan.id]);
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, treasury), { schemaVersion: 1, filters: { status: null }, ...recent });
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, treasury, { status: 'PENDING' }),
      { schemaVersion: 1, filters: { status: 'PENDING' }, ...recent });
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, controller, { status: 'APPROVED' }),
      { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approved });
    assert.equal(approved.plans[0].openingMinor, scenario.openingMinor);
    assert.deepEqual(await exportLiquidityPlanRegistry(pool, { ...treasury, branchId: 'mg' }, { status: 'PENDING' }),
      { schemaVersion: 1, filters: { status: 'PENDING' }, plans: [], truncated: false });
    assert.deepEqual(await listLiquidityPlans(pool, treasury, { status: 'REJECTED' }), { plans: [rejected], truncated: false });
    assert.deepEqual(await listLiquidityPlans(pool, { ...treasury, branchId: 'mg' }, { status: 'PENDING' }),
      { plans: [], truncated: false });
    await transaction(pool, async client => {
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      const ids = Array.from({ length: 5 }, () => randomUUID());
      const [approvedAtCutoff, pendingAtCutoff, createdAfterCutoff, otherBranch, otherCompany] = ids;
      await client.query(`INSERT INTO erp_liquidity_plan
        (id, company_id, branch_id, reference, currency, as_of, through_date, opening_minor, minimum_minor, reason, created_by, created_at)
        SELECT id, company_id, branch_id, 'CORTE-UTC-' || position, 'BRL', '2001-02-02', '2001-02-03', 100, 0, 'Registro histórico',
          $5, created_at FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[])
          WITH ORDINALITY AS fixture(id, company_id, branch_id, created_at, position)`, [ids,
        ['comp1', 'comp1', 'comp1', 'comp1', 'comp2'], ['sp', 'sp', 'sp', 'mg', 'sp'],
        ['2001-02-01T10:00:00Z', '2001-02-01T23:59:59.999999Z', '2001-02-02T00:00:00Z', '2001-02-01T10:00:00Z', '2001-02-01T10:00:00Z'],
        treasury.id]);
      await client.query(`INSERT INTO erp_liquidity_plan_review (plan_id, created_by, status, reason, reviewed_by, reviewed_at)
        VALUES ($1, $3, 'APPROVED', 'Decisão dentro do corte', $4, '2001-02-01T23:59:59.999999Z'),
               ($2, $3, 'REJECTED', 'Decisão posterior ao corte', $4, '2001-02-02T00:00:00Z')`,
      [approvedAtCutoff, pendingAtCutoff, treasury.id, controller.id]);
      const recordedThrough = '2001-02-01';
      const filters = { recordedThrough, currency: 'BRL', from: '2001-02-03', reference: 'CORTE-UTC', limit: 1, includeTotal: '1' };
      const first = await listLiquidityPlans(client, treasury, filters);
      assert.equal(first.total, '2');
      assert.equal(first.truncated, true);
      assert.equal(first.nextCursor, pendingAtCutoff);
      assert.deepEqual(first.plans.map(({ id, status, reviewedBy, reviewedAt, reviewReason }) => [id, status, reviewedBy, reviewedAt, reviewReason]),
        [[pendingAtCutoff, 'PENDING', null, null, null]]);
      const nextFilters = { ...filters, cursor: first.nextCursor };
      const next = await listLiquidityPlans(client, treasury, nextFilters);
      assert.equal(next.total, '2');
      assert.equal(next.truncated, false);
      assert.deepEqual(next.plans.map(({ id, status }) => [id, status]), [[approvedAtCutoff, 'APPROVED']]);
      assert.deepEqual(await exportLiquidityPlanRegistry(client, treasury, nextFilters),
        { schemaVersion: 1, filters: { status: null, ...nextFilters }, ...next });
      const pending = await listLiquidityPlans(client, treasury, { ...filters, status: 'PENDING' });
      assert.deepEqual(pending, { plans: first.plans, truncated: false, total: '1' });
      const reviewWindow = { ...filters, reviewedFrom: '2001-02-01', reviewedTo: '2001-02-01' };
      const reviewedOnCutoff = await listLiquidityPlans(client, treasury, reviewWindow);
      assert.deepEqual(reviewedOnCutoff, { ...next, total: '1' });
      assert.deepEqual(await exportLiquidityPlanRegistry(client, treasury, reviewWindow),
        { schemaVersion: 1, filters: { status: null, ...reviewWindow }, ...reviewedOnCutoff });
      assert.deepEqual((await listLiquidityPlans(client, treasury, { ...filters, reviewedFrom: '2001-02-02' })).plans, []);
      await assert.rejects(listLiquidityPlans(client, treasury, { ...reviewWindow, cursor: pendingAtCutoff }),
        { code: 'INVALID_LIQUIDITY_PLAN_CURSOR' });
      await assert.rejects(listLiquidityPlans(null, treasury, { reviewedFrom: '2001-02-03', reviewedTo: '2001-02-01' }),
        { code: 'INVALID_LIQUIDITY_PLAN_REVIEW_RANGE' });
      assert.equal((await listLiquidityPlans(client, treasury, { ...filters, status: 'REJECTED' })).total, '0');
      assert.deepEqual(await exportLiquidityPlanDossier(client, treasury, pendingAtCutoff, { recordedThrough }),
        { schemaVersion: 1, filters: { recordedThrough }, plan: first.plans[0] });
      assert.equal((await exportLiquidityPlanDossier(client, treasury, pendingAtCutoff, { recordedThrough: '2001-02-02' })).plan.status, 'REJECTED');
      for (const id of [createdAfterCutoff, otherBranch, otherCompany]) {
        await assert.rejects(listLiquidityPlans(client, treasury, { ...filters, cursor: id }), { code: 'INVALID_LIQUIDITY_PLAN_CURSOR' });
        await assert.rejects(exportLiquidityPlanDossier(client, treasury, id, { recordedThrough }), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
      }
    });
    await assert.rejects(pool.query('DELETE FROM erp_liquidity_plan WHERE id = $1', [plan.id]), /append-only/);
    await assert.rejects(pool.query('DELETE FROM erp_liquidity_plan_review WHERE plan_id = $1', [plan.id]), /append-only/);
    const extended = await create({ ...scenario, reference: 'TES-DOIS-MESES', through: '2027-01-02' });
    await transaction(pool, client => reviewLiquidityPlan(client, controller, extended.id, { decision: 'approve', reason: 'Horizonte conferido' }));
    const perMonth = await projectLiquidityPlan(pool, treasury, extended.id, { summary: '1', monthly: '1' });
    assert.deepEqual(perMonth.months.map(({ month, from, to, openingMinor, closingMinor, inflowMinor, outflowMinor, daysBelowMinimum }) =>
      [month, from, to, openingMinor, closingMinor, inflowMinor, outflowMinor, daysBelowMinimum]), [
      ['2026-12', '2026-12-20', '2026-12-31', scenario.openingMinor, '9007199254740933', '50', '116', 1],
      ['2027-01', '2027-01-01', '2027-01-02', '9007199254740933', '9007199254740933', '0', '0', 0],
    ]);
    assert.equal(perMonth.summary.closingMinor, perMonth.months.at(-1).closingMinor);
    assert.deepEqual(await exportLiquidityPlanProjection(pool, treasury, extended.id, { summary: '1', monthly: '1' }),
      { schemaVersion: 1, ...perMonth });
    await assert.rejects(projectLiquidityPlan(pool, treasury, extended.id, { monthly: '0' }), { code: 'INVALID_LIQUIDITY_PROJECTION_MONTHLY' });
    const monthlyScenarioInput = { openingMinor: scenario.openingMinor, minimumMinor: scenario.minimumMinor, monthly: '1',
      adjustments: [{ date: '2027-01-01', direction: 'INFLOW', amountMinor: '9007199254740999' }] };
    const comparedMonths = await compareLiquidityPlanScenario(pool, treasury, extended.id, monthlyScenarioInput);
    assert.deepEqual(comparedMonths.months.map(row => [row.month, row.from, row.to, row.variation.inflowMinor, row.variation.closingMinor]), [
      ['2026-12', '2026-12-20', '2026-12-31', '0', '0'],
      ['2027-01', '2027-01-01', '2027-01-02', '9007199254740999', '9007199254740999'],
    ]);
    assert.equal(comparedMonths.months[1].baseline.openingMinor, comparedMonths.months[0].baseline.closingMinor);
    assert.equal(comparedMonths.months[1].alternative.openingMinor, comparedMonths.months[0].alternative.closingMinor);
    assert.deepEqual(await exportLiquidityPlanScenario(pool, treasury, extended.id, monthlyScenarioInput), { schemaVersion: 1, ...comparedMonths });
    await assert.rejects(compareLiquidityPlanScenario(pool, treasury, extended.id, { ...monthlyScenarioInput, monthly: '0' }),
      { code: 'INVALID_LIQUIDITY_SCENARIO_MONTHLY' });
    const funded = await create({ ...scenario, reference: 'TES-APORTES', minimumMinor: '9007199254740901' });
    await transaction(pool, client => reviewLiquidityPlan(client, controller, funded.id, { decision: 'approve', reason: 'Premissas conferidas' }));
    const opening = await create({ ...scenario, reference: 'TES-ABERTURA', asOf: '2026-12-22' });
    await transaction(pool, client => reviewLiquidityPlan(client, controller, opening.id, { decision: 'approve', reason: 'Conferido' }));
    const openingOptions = { openingExposure: '1' };
    const exposure = await projectLiquidityPlan(pool, treasury, opening.id, openingOptions);
    assert.deepEqual(exposure.openingExposure, {
      overdue: { inflowMinor: '0', outflowMinor: '101', netMinor: '-101', documentCount: 2 },
      dueOnDay: { inflowMinor: '50', outflowMinor: '0', netMinor: '50', documentCount: 1 },
    });
    for (const [timing, key] of [['OVERDUE', 'overdue'], ['DUE_ON_DAY', 'dueOnDay']]) {
      const { totals, pagination } = await getLiquidityPlanDay(pool, treasury, opening.id, opening.asOf, { timing });
      assert.deepEqual(exposure.openingExposure[key], { ...totals,
        netMinor: String(BigInt(totals.inflowMinor) - BigInt(totals.outflowMinor)), documentCount: pagination.total });
    }
    assert.deepEqual(await exportLiquidityPlanProjection(pool, controller, opening.id, openingOptions), { schemaVersion: 1, ...exposure });
    const options = { summary: '1', fundingSchedule: '1' };
    const funding = await projectLiquidityPlan(pool, treasury, funded.id, options);
    assert.deepEqual(funding.fundingSchedule, { totalMinor: '3', closingAfterFundingMinor: '9007199254740951', contributions: [
      { date: '2026-12-20', amountMinor: '2', cumulativeMinor: '2', closingAfterFundingMinor: funded.minimumMinor },
      { date: '2026-12-21', amountMinor: '1', cumulativeMinor: '3', closingAfterFundingMinor: funded.minimumMinor },
    ] });
    assert.equal(funding.fundingSchedule.totalMinor, funding.summary.additionalOpeningMinor);
    assert.deepEqual((await projectLiquidityPlan(pool, treasury, funded.id)).projection, funding.projection);
    assert.deepEqual(await exportLiquidityPlanProjection(pool, controller, funded.id, options), { schemaVersion: 1, ...funding });
    const capped = await projectLiquidityPlan(pool, treasury, funded.id, { fundingLimitMinor: '1' });
    assert.deepEqual(capped.projection, funding.projection);
    assert.deepEqual(capped.fundingSchedule, { totalMinor: '1', closingAfterFundingMinor: '9007199254740949',
      limitMinor: '1', remainingLimitMinor: '0', firstUnfundedDate: '2026-12-20', peakUnfundedMinor: '2', unfundedDays: 2,
      contributions: [{ date: '2026-12-20', amountMinor: '1', cumulativeMinor: '1', closingAfterFundingMinor: '9007199254740900' }] });
    const noFunding = await projectLiquidityPlan(pool, treasury, funded.id, { fundingLimitMinor: '0' });
    assert.deepEqual(noFunding.fundingSchedule.contributions, []);
    assert.equal(noFunding.fundingSchedule.peakUnfundedMinor, '3');
    const ample = await projectLiquidityPlan(pool, treasury, funded.id, { fundingLimitMinor: '5' });
    assert.equal(ample.fundingSchedule.remainingLimitMinor, '2');
    assert.equal(ample.fundingSchedule.firstUnfundedDate, null);
    assert.equal(ample.fundingSchedule.unfundedDays, 0);
    assert.deepEqual(await exportLiquidityPlanProjection(pool, controller, funded.id, { fundingLimitMinor: '1' }), { schemaVersion: 1, ...capped });
    const fundingScenario = { openingMinor: String(BigInt(funded.openingMinor) + 2n), minimumMinor: funded.minimumMinor };
    const scenarioWithoutCap = await compareLiquidityPlanScenario(pool, treasury, funded.id, fundingScenario);
    const comparisonWithCap = await compareLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, fundingLimitMinor: '1' });
    const { fundingComparison, ...unchangedScenario } = comparisonWithCap;
    assert.deepEqual(unchangedScenario, scenarioWithoutCap);
    assert.deepEqual(fundingComparison.baseline, capped.fundingSchedule);
    assert.deepEqual(fundingComparison.alternative, {
      totalMinor: '1', closingAfterFundingMinor: '9007199254740951', limitMinor: '1', remainingLimitMinor: '0',
      firstUnfundedDate: null, peakUnfundedMinor: '0', unfundedDays: 0,
      contributions: [{ date: '2026-12-21', amountMinor: '1', cumulativeMinor: '1', closingAfterFundingMinor: funded.minimumMinor }],
    });
    const zeroCap = await compareLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, fundingLimitMinor: 0 });
    assert.deepEqual(zeroCap.fundingComparison.baseline, noFunding.fundingSchedule);
    assert.equal(zeroCap.fundingComparison.alternative.peakUnfundedMinor, '1');
    const available = { fundingAvailableFrom: '2026-12-21' };
    const fundingDelay = await projectLiquidityPlan(pool, treasury, funded.id, available);
    assert.deepEqual(fundingDelay.projection, funding.projection);
    assert.deepEqual(fundingDelay.fundingSchedule, {
      availableFrom: '2026-12-21', totalMinor: '3', closingAfterFundingMinor: '9007199254740951',
      firstUnfundedDate: '2026-12-20', peakUnfundedMinor: '2', unfundedDays: 1,
      contributions: [{ date: '2026-12-21', amountMinor: '3', cumulativeMinor: '3', closingAfterFundingMinor: funded.minimumMinor }],
    });
    assert.deepEqual(await exportLiquidityPlanProjection(pool, controller, funded.id, available), { schemaVersion: 1, ...fundingDelay });
    const delayedScenario = { ...fundingScenario, ...available };
    const comparedDelay = await compareLiquidityPlanScenario(pool, treasury, funded.id, delayedScenario);
    assert.deepEqual(comparedDelay.fundingComparison.baseline, fundingDelay.fundingSchedule);
    assert.equal(comparedDelay.fundingComparison.alternative.firstUnfundedDate, null);
    assert.equal(comparedDelay.fundingComparison.alternative.availableFrom, available.fundingAvailableFrom);
    assert.deepEqual(await exportLiquidityPlanScenario(pool, treasury, funded.id, delayedScenario), { schemaVersion: 1, ...comparedDelay });
    const delayedWithCap = await projectLiquidityPlan(pool, treasury, funded.id, { ...available, fundingLimitMinor: '2' });
    assert.deepEqual(delayedWithCap.fundingSchedule.contributions.map(row => [row.date, row.amountMinor]), [['2026-12-21', '2']]);
    assert.equal(delayedWithCap.fundingSchedule.remainingLimitMinor, '0');
    assert.equal(delayedWithCap.fundingSchedule.unfundedDays, 2);
    const dailyCap = { fundingDailyLimitMinor: '1' };
    const dailyFunding = await projectLiquidityPlan(pool, treasury, funded.id, dailyCap);
    assert.deepEqual(dailyFunding.projection, funding.projection);
    assert.equal(dailyFunding.fundingSchedule.dailyLimitMinor, '1');
    assert.equal(dailyFunding.fundingSchedule.unfundedDays, 2);
    assert.equal(dailyFunding.fundingSchedule.peakUnfundedMinor, '1');
    assert.deepEqual(dailyFunding.fundingSchedule.contributions.map(row => [row.date, row.amountMinor, row.cumulativeMinor]), [
      ['2026-12-20', '1', '1'], ['2026-12-21', '1', '2'],
    ]);
    const constrained = { ...available, fundingLimitMinor: '2', ...dailyCap };
    const dailyComparison = await compareLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, ...constrained });
    assert.deepEqual(dailyComparison.fundingComparison.baseline,
      (await projectLiquidityPlan(pool, treasury, funded.id, constrained)).fundingSchedule);
    assert.equal(dailyComparison.fundingComparison.baseline.peakUnfundedMinor, '2');
    assert.equal(dailyComparison.fundingComparison.alternative.unfundedDays, 0);
    assert.deepEqual(await exportLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, ...constrained }),
      { schemaVersion: 1, ...dailyComparison });
    const zeroDaily = await projectLiquidityPlan(pool, treasury, funded.id, { fundingDailyLimitMinor: '0' });
    assert.deepEqual(zeroDaily.fundingSchedule.contributions, []);
    assert.equal(zeroDaily.fundingSchedule.peakUnfundedMinor, '3');
    await assert.rejects(projectLiquidityPlan(pool, treasury, funded.id, { fundingDailyLimitMinor: '-1' }),
      { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    for (const date of ['2026-12-19', '2027-01-03', '2026-02-29']) {
      await assert.rejects(projectLiquidityPlan(pool, treasury, funded.id, { fundingAvailableFrom: date }),
        { code: 'INVALID_LIQUIDITY_FUNDING_AVAILABILITY' });
    }
    await assert.rejects(compareLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, fundingAvailableFrom: null }),
      { code: 'INVALID_LIQUIDITY_FUNDING_AVAILABILITY' });
    await assert.rejects(compareLiquidityPlanScenario(pool, treasury, funded.id, { ...fundingScenario, fundingLimitMinor: '-1' }),
      { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    await assert.rejects(projectLiquidityPlan(pool, treasury, funded.id, { fundingLimitMinor: '-1' }), { code: 'INVALID_LIQUIDITY_PLAN_AMOUNT' });
    await assert.rejects(projectLiquidityPlan(pool, treasury, funded.id, { fundingSchedule: '0' }), { code: 'INVALID_LIQUIDITY_FUNDING_SCHEDULE' });
    await assert.rejects(projectLiquidityPlan(pool, { ...treasury, branchId: 'mg' }, funded.id, options), { code: 'LIQUIDITY_PLAN_NOT_FOUND' });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
