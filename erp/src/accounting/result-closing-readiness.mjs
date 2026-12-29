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

const closingBlockers = ['LEDGER_RECONCILIATION_REQUIRED', 'RESULT_CLOSING_POSTING_REQUIRED', 'RESULT_CLOSING_RESIDUAL_BALANCES'];
const closingProposalStages = ['NO_PROPOSAL', 'PENDING', 'REJECTED', 'AWAITING_POSTING', 'POSTED', 'REVERSED'];

function periodClosingBlocker({ periodStatus, ledgerBalanced, resultClosingReady }) {
  if (periodStatus === 'CLOSED') return 'ACCOUNTING_PERIOD_UNCHANGED';
  if (!ledgerBalanced) return 'ACCOUNTING_RECONCILIATION_REQUIRED';
  return resultClosingReady ? null : 'ACCOUNTING_RESULT_CLOSING_REQUIRED';
}

export function requirePeriodClosingChecks({ ledgerBalanced, resultClosingReady }) {
  const blocker = periodClosingBlocker({ ledgerBalanced, resultClosingReady });
  if (blocker === 'ACCOUNTING_RECONCILIATION_REQUIRED') {
    fail(409, 'O período tem divergências entre os documentos e o razão da empresa.', blocker);
  }
  if (blocker === 'ACCOUNTING_RESULT_CLOSING_REQUIRED') {
    fail(409, 'Há filiais com encerramento de resultado pendente nesta competência.', blocker);
  }
}

function closingBranchId(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
    fail(400, 'Informe o identificador da filial.', 'INVALID_ACCOUNTING_CLOSING_BRANCH');
  }
  return value.trim();
}

function requireClosingBranch(branches, branchId) {
  if (branchId !== undefined && !branches.some(branch => branch.branchId === branchId)) {
    fail(404, 'Filial não encontrada na empresa.', 'ACCOUNTING_BRANCH_NOT_FOUND');
  }
}

export async function inspectCompanyPeriodClosing(db, actor, {
  period, branchId, branchStatus, blocker, proposalStage, proposalCoverage, resultCoverage, ledgerModuleCoverage, closureAction,
} = {}) {
  requireCompanyClosingPeriod(actor, period);
  const selectedBranch = closingBranchId(branchId);
  if (branchStatus !== undefined && !['ALL', 'BLOCKED', 'CLEAR'].includes(branchStatus)) {
    fail(400, 'Selecione todas as filiais, filiais com bloqueios ou filiais sem bloqueios.', 'INVALID_ACCOUNTING_CLOSING_BRANCH_STATUS');
  }
  if (blocker !== undefined && !closingBlockers.includes(blocker)) {
    fail(400, 'Selecione um motivo de bloqueio do fechamento.', 'INVALID_ACCOUNTING_CLOSING_BLOCKER');
  }
  if (proposalStage !== undefined && !closingProposalStages.includes(proposalStage)) {
    fail(400, 'Selecione uma etapa da última proposta de encerramento.', 'INVALID_ACCOUNTING_CLOSING_PROPOSAL_STAGE');
  }
  if (proposalCoverage !== undefined && proposalCoverage !== '1') {
    fail(400, 'Use proposalCoverage=1 para consultar a última proposta de cada filial.', 'INVALID_ACCOUNTING_CLOSING_PROPOSAL_COVERAGE');
  }
  if (resultCoverage !== undefined && resultCoverage !== '1') {
    fail(400, 'Use resultCoverage=1 para consultar os saldos das filiais sem efetivação registrada.', 'INVALID_ACCOUNTING_CLOSING_RESULT_COVERAGE');
  }
  if (ledgerModuleCoverage !== undefined && ledgerModuleCoverage !== '1') {
    fail(400, 'Use ledgerModuleCoverage=1 para consultar as divergências por módulo.', 'INVALID_ACCOUNTING_CLOSING_LEDGER_COVERAGE');
  }
  if (closureAction !== undefined && closureAction !== '1') {
    fail(400, 'Use closureAction=1 para consultar a opção de fechar a competência.', 'INVALID_ACCOUNTING_CLOSURE_ACTION');
  }
  const { rows: [policy] } = await db.query(`
    SELECT coalesce(period.status, 'UNREGISTERED') AS "periodStatus"
    FROM erp_accounting_policy policy
    LEFT JOIN erp_accounting_period period ON period.company_id = policy.company_id AND period.period = $2
    WHERE policy.company_id = $1`, [actor.companyId, `${period}-01`]);
  if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');

  const includeProposals = proposalCoverage === '1' || proposalStage !== undefined;
  const { rows: companyBranches } = await db.query(`
    SELECT branch.id AS "branchId", branch.name AS "branchName"${includeProposals ? ', to_jsonb(latest) AS "latestProposal"' : ''}
    FROM erp_branch branch
    ${includeProposals ? `LEFT JOIN LATERAL (
      SELECT proposal.id, proposal.status, proposal.created_at AS "createdAt", proposal.reviewed_at AS "reviewedAt",
        posting.id AS "postingId", CASE
          WHEN reversal.id IS NOT NULL THEN 'REVERSED'
          WHEN posting.id IS NOT NULL THEN 'POSTED'
          WHEN proposal.status = 'APPROVED' THEN 'AWAITING_POSTING'
          ELSE proposal.status END AS stage
      FROM erp_result_closing_proposal proposal
      LEFT JOIN erp_result_closing_posting posting ON posting.proposal_id = proposal.id
      LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
      WHERE proposal.company_id = branch.company_id AND proposal.branch_id = branch.id AND proposal.period = $2
      ORDER BY proposal.created_at DESC, proposal.id DESC LIMIT 1
    ) latest ON true` : ''}
    WHERE branch.company_id = $1 ORDER BY branch.id`, includeProposals ? [actor.companyId, `${period}-01`] : [actor.companyId]);
  requireClosingBranch(companyBranches, selectedBranch);
  const resultClosing = await inspectCompanyResultClosing(db, actor, { period });
  const byBranch = new Map(resultClosing.branches.map(branch => [branch.branchId, branch]));
  const branches = [];
  const ledgerByModule = new Map();
  for (const branch of companyBranches) {
    const closing = byBranch.get(branch.branchId);
    const ledger = await reconcileLedger(db, { ...actor, branchId: branch.branchId },
      { period, includeModuleSummary: ledgerModuleCoverage === '1' });
    for (const { module, missing, extra, mismatched } of ledger.moduleSummary ?? []) {
      const totals = ledgerByModule.get(module) ?? { module, branches: 0, missing: 0, extra: 0, mismatched: 0 };
      totals.branches += 1;
      totals.missing += missing;
      totals.extra += extra;
      totals.mismatched += mismatched;
      ledgerByModule.set(module, totals);
    }
    const blockers = [];
    if (!ledger.balanced) blockers.push('LEDGER_RECONCILIATION_REQUIRED');
    if (closing?.status === 'POSTING_REQUIRED') blockers.push('RESULT_CLOSING_POSTING_REQUIRED');
    if (closing?.status === 'RESIDUAL_BALANCES') blockers.push('RESULT_CLOSING_RESIDUAL_BALANCES');
    let unpostedResult;
    if (resultCoverage && !closing) {
      const preview = await previewResultClosing(db, { ...actor, branchId: branch.branchId }, { period });
      unpostedResult = {
        currencies: preview.currencies.map(({ currency, resultMinor, lines }) => ({ currency, resultMinor, accounts: lines.length })),
        unclassifiedAccounts: preview.unclassifiedAccounts.filter(row => row.closingMinor !== '0'),
      };
    }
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
      ...(ledgerModuleCoverage ? { ledgerModuleSummary: ledger.moduleSummary } : {}),
      ...(resultCoverage ? { unpostedResult: unpostedResult ?? null } : {}),
    });
  }

  const ledgerBalanced = branches.every(branch => branch.ledgerBalanced);
  const { periodStatus } = policy;
  const blockerForClosure = periodClosingBlocker({ periodStatus, ledgerBalanced, resultClosingReady: resultClosing.ready });
  const report = { period, periodStatus, ready: blockerForClosure === null,
    resultClosingReady: resultClosing.ready, ledgerBalanced, branches,
    ...(closureAction === '1' ? { closureAction: { allowed: blockerForClosure === null, blocker: blockerForClosure } } : {}) };
  let proposalSummary;
  if (includeProposals) {
    const byStage = Object.fromEntries(closingProposalStages.map(stage => [stage, 0]));
    for (const { latestProposal } of branches) byStage[latestProposal?.stage ?? 'NO_PROPOSAL']++;
    proposalSummary = { total: branches.length, byStage };
  }
  const filters = { ...(selectedBranch === undefined ? {} : { branchId: selectedBranch }),
    ...(branchStatus === undefined ? {} : { branchStatus }), ...(blocker === undefined ? {} : { blocker }),
    ...(proposalStage === undefined ? {} : { proposalStage }), ...(proposalCoverage ? { proposalCoverage } : {}),
    ...(resultCoverage ? { resultCoverage } : {}), ...(ledgerModuleCoverage ? { ledgerModuleCoverage } : {}) };
  if (ledgerModuleCoverage) {
    report.ledgerModuleSummary = Array.from(ledgerByModule.values()).sort((left, right) => left.module.localeCompare(right.module));
    report.filters = filters;
  }
  if (includeProposals) Object.assign(report, { proposalSummary, filters });
  if (resultCoverage) {
    const unposted = branches.filter(branch => branch.unpostedResult);
    report.resultCoverageSummary = {
      withoutPosting: unposted.length,
      withResultBalances: unposted.filter(branch => branch.unpostedResult.currencies.length).length,
      withUnclassifiedBalances: unposted.filter(branch => branch.unpostedResult.unclassifiedAccounts.length).length,
    };
    report.filters = filters;
  }
  if (selectedBranch === undefined && branchStatus === undefined && blocker === undefined && proposalStage === undefined) return report;

  const blockers = Object.fromEntries(closingBlockers.map(code => [code, 0]));
  const blocked = branches.filter(branch => branch.blockers.length > 0);
  for (const branch of blocked) {
    for (const code of branch.blockers) blockers[code] += 1;
  }
  const branchesByStatus = branchStatus === 'BLOCKED' ? blocked
    : branchStatus === 'CLEAR' ? branches.filter(branch => branch.blockers.length === 0) : branches;
  const filteredBranches = branchesByStatus.filter(branch => (selectedBranch === undefined || branch.branchId === selectedBranch)
    && (blocker === undefined || branch.blockers.includes(blocker))
    && (proposalStage === undefined || (branch.latestProposal?.stage ?? 'NO_PROPOSAL') === proposalStage));
  return { ...report, branches: filteredBranches, filters, filteredCount: filteredBranches.length,
    branchSummary: { total: branches.length, blocked: blocked.length, clear: branches.length - blocked.length, byBlocker: blockers } };
}

export async function exportCompanyPeriodClosing(db, actor, filters) {
  const report = await inspectCompanyPeriodClosing(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

export async function compareCompanyPeriodClosing(db, actor, { from, to, ledgerModuleCoverage, branchId, change, blocker } = {}) {
  requireCompanyClosingPeriod(actor, from);
  requireCompanyClosingPeriod(actor, to);
  const selectedBranch = closingBranchId(branchId);
  if (from >= to) {
    fail(400, 'Selecione duas competências distintas em ordem cronológica.', 'INVALID_ACCOUNTING_CLOSING_COMPARISON_RANGE');
  }
  if (change !== undefined && !['ALL', 'ADDED', 'RESOLVED', 'RETAINED', 'CLEAR'].includes(change)) {
    fail(400, 'Selecione uma transição válida para a comparação.', 'INVALID_ACCOUNTING_CLOSING_COMPARISON_CHANGE');
  }
  if (blocker !== undefined && !closingBlockers.includes(blocker)) {
    fail(400, 'Selecione um motivo de bloqueio do fechamento.', 'INVALID_ACCOUNTING_CLOSING_BLOCKER');
  }
  const previous = await inspectCompanyPeriodClosing(db, actor, { period: from, ledgerModuleCoverage });
  requireClosingBranch(previous.branches, selectedBranch);
  const current = await inspectCompanyPeriodClosing(db, actor, { period: to, ledgerModuleCoverage });
  const previousByBranch = new Map(previous.branches.map(branch => [branch.branchId, branch.blockers]));
  const byBlocker = Object.fromEntries(closingBlockers.map(code => [code, { added: 0, resolved: 0, retained: 0 }]));
  const branches = current.branches.map(({ branchId, branchName, blockers }) => {
    const before = previousByBranch.get(branchId) ?? [];
    const added = blockers.filter(code => !before.includes(code));
    const resolved = before.filter(code => !blockers.includes(code));
    const retained = blockers.filter(code => before.includes(code));
    for (const code of added) byBlocker[code].added += 1;
    for (const code of resolved) byBlocker[code].resolved += 1;
    for (const code of retained) byBlocker[code].retained += 1;
    return { branchId, branchName, added, resolved, retained };
  });
  const periodSummary = ({ period, periodStatus, ready, branches }) =>
    ({ period, periodStatus, ready, blockedBranches: branches.filter(branch => branch.blockers.length).length });
  const report = { schemaVersion: 1, from: periodSummary(previous), to: periodSummary(current), byBlocker, branches };
  if (ledgerModuleCoverage === '1') {
    const beforeModules = new Map(previous.ledgerModuleSummary.map(({ module, ...counts }) => [module, counts]));
    const afterModules = new Map(current.ledgerModuleSummary.map(({ module, ...counts }) => [module, counts]));
    const zero = { branches: 0, missing: 0, extra: 0, mismatched: 0 };
    report.ledgerModuleComparison = [...new Set([...beforeModules.keys(), ...afterModules.keys()])].sort().map(module => {
      const from = beforeModules.get(module) ?? zero;
      const to = afterModules.get(module) ?? zero;
      const delta = Object.fromEntries(Object.keys(zero).map(key => [key, to[key] - from[key]]));
      return { module, from, to, delta };
    });
  }
  if (selectedBranch !== undefined || change !== undefined || blocker !== undefined) {
    const groups = change !== undefined && change !== 'ALL' && change !== 'CLEAR'
      ? [change.toLowerCase()] : ['added', 'resolved', 'retained'];
    const selected = branches.filter(branch => {
      if (selectedBranch !== undefined && branch.branchId !== selectedBranch) return false;
      if (change === 'CLEAR') return blocker === undefined && groups.every(group => branch[group].length === 0);
      if (blocker !== undefined) return groups.some(group => branch[group].includes(blocker));
      return change === undefined || change === 'ALL' || groups.some(group => branch[group].length > 0);
    });
    return { ...report, branches: selected, filteredCount: selected.length, totalBranches: branches.length,
      filters: { ...(selectedBranch === undefined ? {} : { branchId: selectedBranch }),
        ...(change === undefined ? {} : { change }), ...(blocker === undefined ? {} : { blocker }) } };
  }
  return report;
}

export async function inspectBranchClosingReconciliation(db, actor,
  { period, branchId, offset = 0, status, documentId, sourceEntryId, account, currency, module, mismatchField, occurredFrom, occurredTo,
    amountSummary, fieldSummary, accountSummary } = {}) {
  requireCompanyClosingPeriod(actor, period);
  if (amountSummary !== undefined && amountSummary !== '1') {
    fail(400, 'Use amountSummary=1 para incluir os totais monetários por moeda.', 'INVALID_LEDGER_DIFFERENCE_AMOUNT_SUMMARY');
  }
  if (fieldSummary !== undefined && fieldSummary !== '1') {
    fail(400, 'Use fieldSummary=1 para incluir a contagem de divergências por campo.', 'INVALID_LEDGER_DIFFERENCE_FIELD_SUMMARY');
  }
  if (accountSummary !== undefined && accountSummary !== '1') {
    fail(400, 'Use accountSummary=1 para incluir os totais monetários por conta.', 'INVALID_LEDGER_DIFFERENCE_ACCOUNT_SUMMARY');
  }
  const { rows: [branch] } = await db.query(`
    SELECT id AS "branchId", name AS "branchName"
    FROM erp_branch WHERE company_id = $1 AND id = $2`, [actor.companyId, branchId]);
  if (!branch) fail(404, 'Filial não encontrada na empresa.', 'ACCOUNTING_BRANCH_NOT_FOUND');

  const report = await reconcileLedger(db, { ...actor, branchId: branch.branchId },
    { period, offset, status, documentId, sourceEntryId, account, currency, module, mismatchField, occurredFrom, occurredTo,
      includeModuleSummary: true, includeAmountSummary: amountSummary === '1', includeFieldSummary: fieldSummary === '1',
      includeAccountSummary: accountSummary === '1' });
  const position = Number(offset);
  const { missing, extra, mismatched } = report.summary;
  const filters = { ...(status === undefined ? {} : { status }), ...(documentId === undefined ? {} : { documentId: documentId.toLowerCase() }),
    ...(sourceEntryId === undefined ? {} : { sourceEntryId: sourceEntryId.trim() }),
    ...(account === undefined ? {} : { account: account.trim().toUpperCase() }),
    ...(currency === undefined ? {} : { currency: currency.trim().toUpperCase() }),
    ...(module === undefined ? {} : { module: module.trim().toLowerCase() }),
    ...(occurredFrom === undefined ? {} : { occurredFrom }), ...(occurredTo === undefined ? {} : { occurredTo }),
    ...(mismatchField === undefined ? {} : { mismatchField }), ...(amountSummary === undefined ? {} : { amountSummary }),
    ...(fieldSummary === undefined ? {} : { fieldSummary }), ...(accountSummary === undefined ? {} : { accountSummary }) };
  return { ...branch, ...report, offset: position, nextOffset: report.truncated ? position + report.differences.length : null,
    filteredCount: report.filteredCount ?? missing + extra + mismatched, ...(Object.keys(filters).length ? { filters } : {}) };
}
