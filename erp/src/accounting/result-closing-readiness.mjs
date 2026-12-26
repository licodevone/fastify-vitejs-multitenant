import { fail } from '../platform/errors.mjs';
import { lockBranchLedger, previewResultClosing } from './index.mjs';
import { reconcileLedger } from './reconcile.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;

function requireCompanyClosingPeriod(actor, period) {
  if (actor.role !== 'accounting_manager') {
    fail(403, 'Somente a gestão contábil pode consultar o encerramento da empresa.', 'ACCOUNTING_ACCESS_DENIED');
  }
  if (typeof period !== 'string' || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
}

export async function inspectCompanyResultClosing(db, actor, { period, lockBranches = false } = {}) {
  requireCompanyClosingPeriod(actor, period);

  if (lockBranches === true) {
    // A company close acquires these locks before updating the period row, in the same order as ledger writers.
    const { rows } = await db.query('SELECT id FROM erp_branch WHERE company_id = $1 ORDER BY id', [actor.companyId]);
    for (const { id: branchId } of rows) {
      await lockBranchLedger(db, { ...actor, branchId }, true);
    }
  }

  const { rows: postings } = await db.query(`
    SELECT posting.branch_id AS "branchId", branch.name AS "branchName", posting.id, reversal.id IS NOT NULL AS reversed
    FROM erp_result_closing_posting posting
    JOIN erp_branch branch ON branch.company_id = posting.company_id AND branch.id = posting.branch_id
    LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
    WHERE posting.company_id = $1 AND posting.period = $2
      AND NOT EXISTS (
        SELECT 1 FROM erp_result_closing_posting successor WHERE successor.supersedes_posting_id = posting.id
      )
    ORDER BY posting.branch_id`, [actor.companyId, `${period}-01`]);

  const branches = [];
  for (const { branchId, branchName, id, reversed } of postings) {
    const { currencies } = await previewResultClosing(db, { ...actor, branchId }, { period });
    const residualAccounts = currencies.flatMap(({ currency, lines }) =>
      lines.map(({ account, type, closingMinor }) => ({ currency, account, type, closingMinor })));
    let status = 'READY';
    if (reversed) status = 'POSTING_REQUIRED';
    else if (residualAccounts.length) status = 'RESIDUAL_BALANCES';
    branches.push({ branchId, branchName, status, postingId: reversed ? null : id, residualAccounts });
  }
  return { period, ready: branches.every(branch => branch.status === 'READY'), branches };
}

export async function exportCompanyResultClosingReadiness(db, actor, { period } = {}) {
  const report = await inspectCompanyResultClosing(db, actor, { period });
  return { schemaVersion: 1, ...report };
}

export async function inspectCompanyPeriodClosing(db, actor, { period } = {}) {
  const resultClosing = await inspectCompanyResultClosing(db, actor, { period });
  const byBranch = new Map(resultClosing.branches.map(branch => [branch.branchId, branch]));
  const { rows: [policy] } = await db.query(`
    SELECT coalesce(period.status, 'UNREGISTERED') AS "periodStatus"
    FROM erp_accounting_policy policy
    LEFT JOIN erp_accounting_period period ON period.company_id = policy.company_id AND period.period = $2
    WHERE policy.company_id = $1`, [actor.companyId, `${period}-01`]);
  if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');

  const { rows: companyBranches } = await db.query(`
    SELECT id AS "branchId", name AS "branchName"
    FROM erp_branch WHERE company_id = $1 ORDER BY id`, [actor.companyId]);
  const branches = [];
  for (const branch of companyBranches) {
    const closing = byBranch.get(branch.branchId);
    const ledger = await reconcileLedger(db, { ...actor, branchId: branch.branchId }, { period });
    const blockers = [];
    if (!ledger.balanced) blockers.push('LEDGER_RECONCILIATION_REQUIRED');
    if (closing?.status === 'POSTING_REQUIRED') blockers.push('RESULT_CLOSING_POSTING_REQUIRED');
    if (closing?.status === 'RESIDUAL_BALANCES') blockers.push('RESULT_CLOSING_RESIDUAL_BALANCES');
    branches.push({
      ...branch,
      resultClosingStatus: closing?.status ?? 'NOT_PARTICIPATING',
      postingId: closing?.postingId ?? null,
      residualAccounts: closing?.residualAccounts ?? [],
      ledgerBalanced: ledger.balanced,
      ledgerSummary: ledger.summary,
      blockers,
      ledgerDifferences: ledger.differences,
      ledgerDifferencesTruncated: ledger.truncated,
    });
  }

  const ledgerBalanced = branches.every(branch => branch.ledgerBalanced);
  const { periodStatus } = policy;
  return { period, periodStatus, ready: periodStatus !== 'CLOSED' && resultClosing.ready && ledgerBalanced,
    resultClosingReady: resultClosing.ready, ledgerBalanced, branches };
}

export async function exportCompanyPeriodClosing(db, actor, { period } = {}) {
  const report = await inspectCompanyPeriodClosing(db, actor, { period });
  return { schemaVersion: 1, ...report };
}

export async function inspectBranchClosingReconciliation(db, actor,
  { period, branchId, offset = 0, status, documentId, sourceEntryId, account, currency, module } = {}) {
  requireCompanyClosingPeriod(actor, period);
  const { rows: [branch] } = await db.query(`
    SELECT id AS "branchId", name AS "branchName"
    FROM erp_branch WHERE company_id = $1 AND id = $2`, [actor.companyId, branchId]);
  if (!branch) fail(404, 'Filial não encontrada na empresa.', 'ACCOUNTING_BRANCH_NOT_FOUND');

  const report = await reconcileLedger(db, { ...actor, branchId: branch.branchId },
    { period, offset, status, documentId, sourceEntryId, account, currency, module, includeModuleSummary: true });
  const position = Number(offset);
  const { missing, extra, mismatched } = report.summary;
  const filters = { ...(status === undefined ? {} : { status }), ...(documentId === undefined ? {} : { documentId: documentId.toLowerCase() }),
    ...(sourceEntryId === undefined ? {} : { sourceEntryId: sourceEntryId.trim() }),
    ...(account === undefined ? {} : { account: account.trim().toUpperCase() }),
    ...(currency === undefined ? {} : { currency: currency.trim().toUpperCase() }),
    ...(module === undefined ? {} : { module: module.trim().toLowerCase() }) };
  return { ...branch, ...report, offset: position, nextOffset: report.truncated ? position + report.differences.length : null,
    filteredCount: report.filteredCount ?? missing + extra + mismatched, ...(Object.keys(filters).length ? { filters } : {}) };
}
