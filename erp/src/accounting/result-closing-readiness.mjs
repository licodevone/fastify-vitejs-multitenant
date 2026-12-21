import { fail } from '../platform/errors.mjs';
import { lockBranchLedger, previewResultClosing } from './index.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;

export async function inspectCompanyResultClosing(db, actor, { period, lockBranches = false } = {}) {
  if (actor.role !== 'accounting_manager') {
    fail(403, 'Somente a gestão contábil pode consultar o encerramento da empresa.', 'ACCOUNTING_ACCESS_DENIED');
  }
  if (typeof period !== 'string' || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }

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
