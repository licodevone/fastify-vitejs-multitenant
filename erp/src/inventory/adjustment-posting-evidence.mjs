import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validatePostingAccounts } from '../accounting/chart.mjs';
import { lockBranchLedger, maxLedgerAmount, postJournalDelta } from '../accounting/index.mjs';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { projectInventoryAdjustmentPosting, readInventoryAdjustment, requireAdjustmentAccess, validateInventoryAdjustmentScope } from './adjustment-review.mjs';
import { exportInventoryAdjustmentValuationBasis } from './adjustment-valuation-basis.mjs';

export async function inspectInventoryAdjustmentPostingEvidence(client, actor, countId) {
  const adjustment = await readInventoryAdjustment(client, actor, countId);
  return inspectAdjustmentEvidence(client, actor, adjustment);
}

function cycleAccountAmounts(entries) {
  const accounts = new Map();
  for (const entry of entries) {
    if (!entry) continue;
    for (const line of entry.lines) {
      const key = JSON.stringify([entry.currency, line.account]);
      const balance = accounts.get(key) ?? { currency: entry.currency, account: line.account, debit: 0n, credit: 0n };
      balance.debit += BigInt(line.debitMinor);
      balance.credit += BigInt(line.creditMinor);
      accounts.set(key, balance);
    }
  }
  return accounts;
}

function compareCycleAmounts(expected, posted) {
  const keys = new Set([...expected.keys(), ...posted.keys()]);
  const amounts = (debit, credit) => ({ debitMinor: String(debit), creditMinor: String(credit), netMinor: String(debit - credit) });
  return [...keys].map(key => {
    const planned = expected.get(key);
    const actual = posted.get(key);
    const { currency, account } = planned ?? actual;
    const { debit: plannedDebit = 0n, credit: plannedCredit = 0n } = planned ?? {};
    const { debit: actualDebit = 0n, credit: actualCredit = 0n } = actual ?? {};
    return { currency, account, expected: amounts(plannedDebit, plannedCredit), posted: amounts(actualDebit, actualCredit),
      difference: amounts(actualDebit - plannedDebit, actualCredit - plannedCredit) };
  }).sort(compareCycleAccounts);
}

function compareCycleAccounts(left, right) {
  return (left.currency ?? '').localeCompare(right.currency ?? '') || left.account.localeCompare(right.account);
}

export async function inspectInventoryAdjustmentAccountingCycle(client, actor, countId, { compareAmounts, reversalOn } = {}) {
  validateInventoryAdjustmentScope(actor, countId);
  if (compareAmounts !== undefined && compareAmounts !== '1') {
    fail(400, 'Use compareAmounts=1 para comparar os valores por conta.', 'INVALID_INVENTORY_ACCOUNTING_CYCLE_AMOUNTS');
  }
  if (reversalOn !== undefined) validateReversalDate(reversalOn);
  const adjustment = await readInventoryAdjustment(client, actor, countId);
  const id = adjustment.countId;
  const valuation = await readRecordedValuation(client, id);
  const { rows: expected } = await client.query(`WITH stages AS (
      SELECT captured.source_entry_id, 'inventory_count'::text AS source_type, NULL::text AS reversal_of,
        count_row.decided_at AS occurred_at, captured.posted_by AS actor, captured.posted_at AS recorded_at, captured.reason
      FROM erp_inventory_adjustment_posting captured JOIN erp_inventory_count count_row ON count_row.id = captured.count_id
      WHERE captured.count_id = $3 AND captured.company_id = $1 AND captured.branch_id = $2
      UNION ALL
      SELECT captured.source_entry_id, 'inventory_count_reversal', captured.count_id::text,
        captured.effective_at, captured.reversed_by, captured.reversed_at, captured.reason
      FROM erp_inventory_adjustment_posting_reversal captured
      WHERE captured.count_id = $3 AND captured.company_id = $1 AND captured.branch_id = $2
    )
    SELECT source_entry_id AS "sourceEntryId", source_type AS "sourceType", reversal_of AS "reversalOf",
      to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
      to_char(occurred_at AT TIME ZONE (SELECT time_zone FROM erp_accounting_policy WHERE company_id = $1), 'YYYY-MM') AS period,
      actor, recorded_at AS "recordedAt", reason
    FROM stages ORDER BY reversal_of NULLS FIRST`, [actor.companyId, actor.branchId, id]);
  const { rows: posted } = await client.query(`SELECT ledger.id::text AS "ledgerEntryId", ledger.source_entry_id AS "sourceEntryId",
      ledger.source_type AS "sourceType", ledger.source_reference AS "sourceReference",
      ledger.reversal_of AS "reversalOf", ledger.currency, to_char(ledger.period, 'YYYY-MM') AS period,
      to_char(ledger.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
      ARRAY(SELECT jsonb_build_object('account', line.account, 'debitMinor', line.debit_minor::text,
        'creditMinor', line.credit_minor::text) FROM erp_ledger_line line
        WHERE line.entry_id = ledger.id ORDER BY line.line_number) AS lines
    FROM erp_ledger_entry ledger
    WHERE ledger.company_id = $1 AND ledger.branch_id = $2 AND ledger.module = 'inventory_adjustment' AND ledger.document_id = $3
    ORDER BY ledger.occurred_at, ledger.id`, [actor.companyId, actor.branchId, id]);
  const bySource = new Map(posted.map(entry => [entry.sourceEntryId, entry]));
  const draft = valuation?.postingDraft;
  const trail = expected.map(stage => {
    const lines = stage.reversalOf ? draft?.lines.map(({ account, debitMinor, creditMinor }) =>
      ({ account, debitMinor: creditMinor, creditMinor: debitMinor })) : draft?.lines;
    const snapshot = { ...stage, period: stage.reversalOf ? stage.period : draft?.period ?? stage.period,
      sourceReference: id, currency: draft?.currency ?? null, lines: lines ?? [] };
    const actual = bySource.get(stage.sourceEntryId) ?? null;
    bySource.delete(stage.sourceEntryId);
    const fields = ['sourceType', 'sourceReference', 'reversalOf', 'occurredAt', 'period', 'currency', 'lines']
      .filter(field => actual && !isDeepStrictEqual(snapshot[field], actual[field]));
    return { expected: snapshot, posted: actual, differences: !actual ? ['MISSING_ENTRY'] : fields };
  });
  for (const entry of bySource.values()) trail.push({ expected: null, posted: entry, differences: ['EXTRA_ENTRY'] });

  const actualAmounts = cycleAccountAmounts(posted);
  const balancesByAccount = [...actualAmounts.values()].sort(compareCycleAccounts)
    .map(({ currency, account, debit, credit }) => ({ currency, account, netMinor: String(debit - credit) }));
  let status = adjustment.status === 'ZERO_DIFFERENCE' ? 'NOT_REQUIRED' : valuation ? 'AWAIT_POSTING' : 'AWAIT_VALUATION';
  if (expected.length) status = expected.some(stage => stage.reversalOf) ? 'REVERSED' : 'POSTED';
  if (trail.some(stage => stage.differences.length)) status = 'DIVERGENT';
  const report = { schemaVersion: 1, countId: id, sku: adjustment.sku, status, valuation, trail, balancesByAccount };
  if (reversalOn !== undefined) report.reversalPreview = await describeInventoryAdjustmentReversal(client, actor, id, reversalOn);
  if (compareAmounts !== '1') return report;
  return { ...report,
    trail: trail.map(stage => ({ ...stage, amountComparison: compareCycleAmounts(
      cycleAccountAmounts([stage.expected]), cycleAccountAmounts([stage.posted])) })),
    amountComparison: compareCycleAmounts(cycleAccountAmounts(trail.map(stage => stage.expected)), actualAmounts) };
}

function canRecordValuation(actor) {
  return actor?.role === 'controller' && Boolean(actor.id);
}

function officialValuationBlocker(actor, readiness, evidenceId) {
  if (!canRecordValuation(actor)) return 'INVENTORY_OFFICIAL_VALUATION_ACCESS_DENIED';
  if (readiness.valuation) return 'INVENTORY_OFFICIAL_VALUATION_EXISTS';
  if (readiness.status !== 'EVIDENCE_COMPLETE' || readiness.approval.id !== evidenceId) return 'INVENTORY_OFFICIAL_VALUATION_NOT_READY';
  if (readiness.approval.reviewedBy === actor.id) return 'INVENTORY_OFFICIAL_VALUATION_SEGREGATION';
  return null;
}

function includeValuationAction(report, actor, selected) {
  if (!selected) return report;
  const blocker = officialValuationBlocker(actor, report, report.approval?.id);
  return { ...report, valuationAction: { allowed: blocker === null, blocker } };
}

export async function inspectInventoryAdjustmentValuationReadiness(client, actor, countId, { valuationAction } = {}) {
  if (valuationAction !== undefined && valuationAction !== '1') {
    validateInventoryAdjustmentScope(actor, countId);
    fail(400, 'Use valuationAction=1 para consultar a opção de registrar valoração.', 'INVALID_INVENTORY_OFFICIAL_VALUATION_ACTION');
  }
  const current = await inspectInventoryAdjustmentPostingEvidence(client, actor, countId);
  const report = {
    schemaVersion: 1, countId: current.countId, sku: current.sku, quantityDelta: current.quantityDelta,
    period: current.period, officialValuation: current.officialValuation,
  };
  if (current.status === 'NOT_REQUIRED') {
    return includeValuationAction({ ...report, status: 'NOT_REQUIRED', blockers: [], basis: null, reconciliationId: null, approval: null },
      actor, valuationAction === '1');
  }

  const { rows: [approved] } = await client.query(`SELECT evidence.id, evidence.report,
      review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt"
    FROM erp_inventory_posting_evidence_record evidence
    JOIN erp_inventory_posting_evidence_review review ON review.evidence_id = evidence.id
    WHERE evidence.count_id = $1 AND review.decision = 'APPROVED'
    ORDER BY evidence.recorded_at DESC, evidence.id DESC LIMIT 1`, [current.countId]);
  const blockers = [...current.blockers];
  if (current.basis && !current.basis.receiptSource) blockers.push('LEDGER_COST_SOURCE_REQUIRED');
  if (!approved) blockers.push('APPROVED_POSTING_DRAFT_REQUIRED');
  const changedFields = approved ? changedEvidenceFields(approved.report, JSON.parse(JSON.stringify(current))) : [];
  if (changedFields.length) blockers.push('APPROVED_POSTING_DRAFT_OUTDATED');
  const basis = current.basis ? {
    id: current.basis.id, currency: current.basis.currency, unitCostMinor: current.basis.unitCostMinor,
    valueDeltaMinor: current.basis.valueDeltaMinor, receiptSource: current.basis.receiptSource ?? null,
    receiptSourceStatus: current.basis.receiptSourceStatus ?? null,
  } : null;
  const approval = approved ? { id: approved.id, reviewedBy: approved.reviewedBy, reviewedAt: approved.reviewedAt, changedFields } : null;
  const valuation = await readRecordedValuation(client, current.countId);
  const posting = valuation && await readInventoryAdjustmentPosting(client, current.countId);
  return includeValuationAction({ ...report, status: blockers.length ? 'BLOCKED' : 'EVIDENCE_COMPLETE', blockers, basis,
    reconciliationId: current.reconciliation?.id ?? null, approval,
    ...(valuation ? { officialValuation: 'RECORDED', valuation: { ...valuation,
      validity: !blockers.length && valuation.evidenceId === approved?.id ? 'CURRENT' : 'OUTDATED' } } : {}),
    ...(posting ? { posting } : {}) }, actor, valuationAction === '1');
}

async function readInventoryAdjustmentPosting(client, countId) {
  const { rows: [posting] } = await client.query(`SELECT ledger.id::text AS "ledgerEntryId", to_char(ledger.period, 'YYYY-MM') AS period,
      ledger.currency, ledger.occurred_at AS "occurredAt", captured.posted_by AS "postedBy", captured.posted_at AS "postedAt",
      captured.reason
    FROM erp_inventory_adjustment_posting captured JOIN erp_ledger_entry ledger
      ON (ledger.company_id, ledger.branch_id, ledger.module, ledger.document_id, ledger.source_entry_id)
        = (captured.company_id, captured.branch_id, captured.module, captured.count_id, captured.source_entry_id)
    WHERE captured.count_id = $1`, [countId]);
  if (!posting) return null;
  const reversal = await readInventoryAdjustmentReversal(client, countId);
  return reversal ? { ...posting, reversal } : posting;
}

async function readInventoryAdjustmentReversal(client, countId) {
  const { rows: [reversal] } = await client.query(`SELECT captured.id, ledger.id::text AS "ledgerEntryId",
      to_char(ledger.period, 'YYYY-MM') AS period, ledger.currency, captured.effective_at AS "occurredAt",
      captured.reversed_by AS "reversedBy", captured.reversed_at AS "reversedAt", captured.reason
    FROM erp_inventory_adjustment_posting_reversal captured JOIN erp_ledger_entry ledger
      ON (ledger.company_id, ledger.branch_id, ledger.module, ledger.document_id, ledger.source_entry_id)
        = (captured.company_id, captured.branch_id, captured.module, captured.count_id, captured.source_entry_id)
    WHERE captured.count_id = $1`, [countId]);
  return reversal ?? null;
}

function requireReversalAccess(actor) {
  if (actor?.role !== 'controller' || !actor.id) {
    fail(403, 'Somente a controladoria pode estornar o lançamento do ajuste.', 'INVENTORY_ADJUSTMENT_REVERSAL_ACCESS_DENIED');
  }
}

function validateReversalDate(effectiveOn) {
  if (!isBusinessDate(effectiveOn)) {
    fail(400, 'Informe a data contábil do estorno.', 'INVENTORY_ADJUSTMENT_REVERSAL_DATE');
  }
}

async function prepareInventoryAdjustmentReversal(client, actor, id, effectiveOn, lockCalendar) {
  const posting = await readInventoryAdjustmentPosting(client, id);
  if (!posting) fail(409, 'O ajuste precisa estar lançado no razão.', 'INVENTORY_ADJUSTMENT_NOT_POSTED');
  if (posting.reversal) fail(409, 'O lançamento do ajuste já foi estornado.', 'INVENTORY_ADJUSTMENT_ALREADY_REVERSED');
  if (posting.postedBy === actor.id) {
    fail(403, 'O estorno exige autoria distinta de quem lançou o ajuste.', 'INVENTORY_ADJUSTMENT_REVERSAL_SEGREGATION');
  }

  const { rows: [calendar] } = await client.query(`SELECT period.status, $2::date >= (original.occurred_at AT TIME ZONE policy.time_zone)::date AS "dateAllowed",
      to_char(GREATEST(original.occurred_at, ($2::date + time '12:00') AT TIME ZONE policy.time_zone) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"
    FROM erp_accounting_policy policy
    JOIN erp_accounting_period period ON period.company_id = policy.company_id AND period.period = date_trunc('month', $2::date::timestamp)::date
    JOIN erp_ledger_entry original ON original.company_id = policy.company_id AND original.id = $3::bigint
    WHERE policy.company_id = $1 ${lockCalendar ? 'FOR SHARE OF period, policy' : ''}`, [actor.companyId, effectiveOn, posting.ledgerEntryId]);
  if (calendar?.status !== 'OPEN') fail(409, 'O estorno exige competência aberta.', 'INVENTORY_ADJUSTMENT_REVERSAL_PERIOD');
  if (!calendar.dateAllowed) {
    fail(409, 'A data do estorno deve ser igual ou posterior à data do lançamento original.', 'INVENTORY_ADJUSTMENT_REVERSAL_DATE');
  }

  const postingDraft = (await readRecordedValuation(client, id))?.postingDraft;
  const { rows: postedLines } = await client.query(`SELECT account, debit_minor::text AS "debitMinor", credit_minor::text AS "creditMinor"
    FROM erp_ledger_line WHERE entry_id = $1::bigint ORDER BY line_number`, [posting.ledgerEntryId]);
  if (posting.currency !== postingDraft?.currency || !isDeepStrictEqual(postedLines, postingDraft.lines)) {
    fail(409, 'As partidas originais divergem da valoração registrada.', 'INVENTORY_ADJUSTMENT_REVERSAL_LEDGER_MISMATCH');
  }
  const lines = postedLines.map(({ account, debitMinor, creditMinor }) => ({ account, debitMinor: creditMinor, creditMinor: debitMinor }));
  await validatePostingAccounts(client, actor, lines);
  return { originalLedgerEntryId: posting.ledgerEntryId, currency: postingDraft.currency, occurredAt: calendar.occurredAt, lines };
}

const reversalBlockers = new Set(['INVENTORY_ADJUSTMENT_REVERSAL_ACCESS_DENIED', 'INVENTORY_ADJUSTMENT_NOT_POSTED',
  'INVENTORY_ADJUSTMENT_ALREADY_REVERSED', 'INVENTORY_ADJUSTMENT_REVERSAL_SEGREGATION', 'INVENTORY_ADJUSTMENT_REVERSAL_PERIOD',
  'INVENTORY_ADJUSTMENT_REVERSAL_DATE', 'INVENTORY_ADJUSTMENT_REVERSAL_LEDGER_MISMATCH', 'UNAVAILABLE_POSTING_ACCOUNT']);

async function describeInventoryAdjustmentReversal(client, actor, id, effectiveOn) {
  const period = effectiveOn.slice(0, 7);
  try {
    requireReversalAccess(actor);
    const posting = await prepareInventoryAdjustmentReversal(client, actor, id, effectiveOn, false);
    return { effectiveOn, period, status: 'READY', ...posting };
  } catch (error) {
    if (!reversalBlockers.has(error.code)) throw error;
    return { effectiveOn, period, status: 'BLOCKED', code: error.code, message: error.message };
  }
}

export async function reverseInventoryAdjustmentPosting(client, actor, countId, { effectiveOn, reason } = {}) {
  requireReversalAccess(actor);
  validateInventoryAdjustmentScope(actor, countId);
  validateReversalDate(effectiveOn);
  const justification = requiredReason(reason);
  const { countId: id } = await readInventoryAdjustment(client, actor, countId);
  await lockBranchLedger(client, actor);
  const { currency, occurredAt, lines } = await prepareInventoryAdjustmentReversal(client, actor, id, effectiveOn, true);
  const reversalId = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_inventory_adjustment_posting_reversal
    (id, count_id, company_id, branch_id, effective_at, reversed_by, reason)
    VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (count_id) DO NOTHING`,
  [reversalId, id, actor.companyId, actor.branchId, occurredAt, actor.id, justification]);
  if (!rowCount) fail(409, 'O lançamento do ajuste já foi estornado.', 'INVENTORY_ADJUSTMENT_ALREADY_REVERSED');
  await postJournalDelta(client, actor, { module: 'inventory_adjustment', documentId: id, entries: [{
    id: reversalId, currency, lines, occurredAt,
    sourceType: 'inventory_count_reversal', sourceId: id, reversalOf: id,
  }] });
  return { schemaVersion: 1, reversal: await readInventoryAdjustmentReversal(client, id) };
}

export async function postRecordedInventoryAdjustment(client, actor, countId, { evidenceId, reason } = {}) {
  if (actor?.role !== 'accounting_manager' || !actor.id) {
    fail(403, 'Somente a gestão contábil pode lançar a valoração do ajuste.', 'INVENTORY_ADJUSTMENT_POSTING_ACCESS_DENIED');
  }
  const justification = requiredReason(reason);
  if (typeof evidenceId !== 'string' || !uuid.test(evidenceId)) {
    fail(400, 'Informe a minuta usada na valoração oficial.', 'INVALID_INVENTORY_OFFICIAL_VALUATION_EVIDENCE');
  }
  const { countId: id, valuation, posting } = await inspectInventoryAdjustmentValuationReadiness(client, actor, countId);
  if (posting) fail(409, 'O ajuste já foi lançado no razão.', 'INVENTORY_ADJUSTMENT_ALREADY_POSTED');
  if (valuation?.validity !== 'CURRENT' || valuation.evidenceId !== evidenceId.toLowerCase()) {
    fail(409, 'O lançamento exige valoração oficial vigente para a minuta informada.', 'INVENTORY_ADJUSTMENT_POSTING_NOT_READY');
  }
  if (valuation.recordedBy === actor.id) {
    fail(403, 'O lançamento exige autoria distinta de quem registrou a valoração.', 'INVENTORY_ADJUSTMENT_POSTING_SEGREGATION');
  }
  const { period, currency, lines, amountMinor } = valuation.postingDraft;
  if (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amountMinor) || BigInt(amountMinor) > maxLedgerAmount) {
    fail(409, 'O valor da minuta precisa ser positivo e caber no limite do razão.', 'INVENTORY_ADJUSTMENT_POSTING_AMOUNT');
  }
  await lockBranchLedger(client, actor);
  const { rows: [calendar] } = await client.query(`SELECT p.status, to_char(c.decided_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"
    FROM erp_inventory_count c
    JOIN erp_accounting_policy policy ON policy.company_id = c.company_id
    JOIN erp_accounting_period p ON p.company_id = c.company_id
      AND p.period = date_trunc('month', c.decided_at AT TIME ZONE policy.time_zone)::date
    WHERE c.id = $1 AND c.company_id = $2 AND c.branch_id = $3 AND p.period = $4::date FOR SHARE OF p, policy`,
  [id, actor.companyId, actor.branchId, `${period}-01`]);
  if (calendar?.status !== 'OPEN') fail(409, 'O lançamento exige competência aberta.', 'INVENTORY_ADJUSTMENT_POSTING_NOT_READY');
  await validatePostingAccounts(client, actor, lines);
  const { rowCount } = await client.query(`INSERT INTO erp_inventory_adjustment_posting
    (count_id, company_id, branch_id, posted_by, reason) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (count_id) DO NOTHING`,
  [id, actor.companyId, actor.branchId, actor.id, justification]);
  if (!rowCount) fail(409, 'O ajuste já foi lançado no razão.', 'INVENTORY_ADJUSTMENT_ALREADY_POSTED');
  await postJournalDelta(client, actor, { module: 'inventory_adjustment', documentId: id, entries: [{
    id, currency, lines, occurredAt: calendar.occurredAt, sourceType: 'inventory_count', sourceId: id,
  }] });
  return { schemaVersion: 1, posting: await readInventoryAdjustmentPosting(client, id) };
}

async function readRecordedValuation(client, countId) {
  const { rows: [record] } = await client.query(`SELECT official.count_id AS "countId", official.evidence_id AS "evidenceId",
    official.reason, official.recorded_by AS "recordedBy", official.recorded_at AS "recordedAt",
    evidence.report->'postingDraft' AS "postingDraft", evidence.report->>'quantityDelta' AS "quantityDelta",
    evidence.report #> '{basis,receiptSource}' AS "receiptSource", evidence.report #>> '{basis,unitCostMinor}' AS "unitCostMinor",
    evidence.report #>> '{basis,valueDeltaMinor}' AS "valueDeltaMinor",
    evidence.report #>> '{reconciliation,id}' AS "reconciliationId"
    FROM erp_inventory_adjustment_official_valuation official
    JOIN erp_inventory_posting_evidence_record evidence ON evidence.id = official.evidence_id
    WHERE official.count_id = $1`, [countId]);
  return record ?? null;
}

export async function recordInventoryAdjustmentOfficialValuation(client, actor, countId, { evidenceId, reason } = {}) {
  if (!canRecordValuation(actor)) {
    fail(403, 'Somente a controladoria pode registrar a valoração oficial do ajuste.', 'INVENTORY_OFFICIAL_VALUATION_ACCESS_DENIED');
  }
  const justification = requiredReason(reason);
  if (typeof evidenceId !== 'string' || !uuid.test(evidenceId)) {
    fail(400, 'Informe a minuta aprovada usada na valoração.', 'INVALID_INVENTORY_OFFICIAL_VALUATION_EVIDENCE');
  }
  const readiness = await inspectInventoryAdjustmentValuationReadiness(client, actor, countId);
  const blocker = officialValuationBlocker(actor, readiness, evidenceId.toLowerCase());
  if (blocker === 'INVENTORY_OFFICIAL_VALUATION_EXISTS') {
    fail(409, 'O ajuste já tem valoração oficial registrada.', blocker);
  }
  if (blocker === 'INVENTORY_OFFICIAL_VALUATION_NOT_READY') {
    fail(409, 'A valoração exige a última minuta aprovada e vigente.', blocker);
  }
  if (blocker === 'INVENTORY_OFFICIAL_VALUATION_SEGREGATION') {
    fail(403, 'O registro exige autoria distinta de quem aprovou a minuta.', blocker);
  }
  const { rows: [{ status } = {}] } = await client.query(`SELECT status FROM erp_accounting_period
    WHERE company_id = $1 AND period = $2 FOR SHARE`, [actor.companyId, `${readiness.period}-01`]);
  if (status !== 'OPEN') fail(409, 'A valoração exige competência aberta.', 'INVENTORY_OFFICIAL_VALUATION_NOT_READY');
  const { rowCount } = await client.query(`INSERT INTO erp_inventory_adjustment_official_valuation
    (count_id, evidence_id, reason, recorded_by) VALUES ($1, $2, $3, $4) ON CONFLICT (count_id) DO NOTHING`,
  [readiness.countId, readiness.approval.id, justification, actor.id]);
  if (!rowCount) fail(409, 'O ajuste já tem valoração oficial registrada.', 'INVENTORY_OFFICIAL_VALUATION_EXISTS');
  return { schemaVersion: 1, valuation: { ...await readRecordedValuation(client, readiness.countId), validity: 'CURRENT' } };
}

async function inspectAdjustmentEvidence(client, actor, adjustment) {
  const countId = adjustment.countId;
  const { blockers: postingBlockers, period, periodStatus, rule, valuationBasis, valuationReconciliation, ledgerAmount } = adjustment.postingReadiness;
  const common = {
    schemaVersion: 1, countId: adjustment.countId, sku: adjustment.sku, traceStatus: adjustment.status,
    quantityDelta: adjustment.expectedDelta, period, periodStatus,
  };
  if (adjustment.status === 'ZERO_DIFFERENCE') {
    return { ...common, status: 'NOT_REQUIRED', blockers: [], officialValuation: 'NOT_REQUIRED' };
  }

  const blockers = postingBlockers.filter(code => code !== 'STOCK_VALUATION_REQUIRED');
  if (!valuationBasis) blockers.push('DOCUMENTARY_BASIS_REQUIRED');
  if (valuationBasis && !valuationReconciliation) blockers.push('VALUATION_RECONCILIATION_REQUIRED');
  if (ledgerAmount?.status === 'ZERO_VALUE') blockers.push('ZERO_DOCUMENTED_AMOUNT');
  const dossier = valuationBasis
    ? await exportInventoryAdjustmentValuationBasis(client, actor, countId, valuationBasis.id) : null;
  const basis = dossier?.basis ?? null;
  if (basis?.receiptSource && basis.receiptSourceStatus !== 'CONFIRMED_REFERENCE') {
    blockers.push('RECEIPT_SOURCE_UNCONFIRMED');
  }
  const pendingWithdrawalId = dossier?.withdrawals?.find(withdrawal => withdrawal.status === 'PENDING')?.id ?? null;
  if (pendingWithdrawalId) blockers.push('BASIS_WITHDRAWAL_PENDING');
  const postingDraft = blockers.length ? null : projectInventoryAdjustmentPosting(adjustment.postingReadiness);
  return { ...common, status: blockers.length ? 'BLOCKED' : 'DOCUMENTARY_READY', blockers,
    ...(postingDraft ? { postingDraft } : {}),
    officialValuation: 'PENDING', rule, basis, reconciliation: valuationReconciliation, ledgerAmount: ledgerAmount ?? null, pendingWithdrawalId };
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fields = `id, count_id AS "countId", reason, recorded_by AS "recordedBy", recorded_at AS "recordedAt"`;
const reviewFields = `decision, reason, reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`;
const reviewSelection = `(SELECT to_jsonb(review) FROM (
  SELECT ${reviewFields} FROM erp_inventory_posting_evidence_review WHERE evidence_id = evidence.id
) review)`;
const reviewProjection = `${reviewSelection} AS review`;

function requiredReason(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || /[\u0000-\u001f\u007f]/.test(reason.trim())) {
    fail(400, 'Informe uma justificativa em uma linha, com até 400 caracteres.', 'INVALID_INVENTORY_POSTING_EVIDENCE_REASON');
  }
  return reason.trim();
}

export async function recordInventoryAdjustmentPostingEvidence(client, actor, countId, { reason } = {}) {
  if (actor?.role !== 'controller') fail(403, 'Perfil sem acesso ao registro documental.', 'INVENTORY_POSTING_EVIDENCE_ACCESS_DENIED');
  const justification = requiredReason(reason);
  const report = await inspectInventoryAdjustmentPostingEvidence(client, actor, countId);
  if (report.status !== 'DOCUMENTARY_READY') {
    fail(409, 'O registro exige conferência documental sem pendências.', 'INVENTORY_POSTING_EVIDENCE_NOT_READY');
  }
  const { rows: [record] } = await client.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by)
    VALUES ($1,$2,$3,$4,$5) RETURNING ${fields}`, [randomUUID(), report.countId, report, justification, actor.id]);
  return { ...record, report };
}

export async function listInventoryAdjustmentPostingEvidenceRecords(db, actor, countId, { cursor, validity } = {}) {
  const adjustment = await readInventoryAdjustment(db, actor, countId);
  if (validity !== undefined && validity !== '1') {
    fail(400, 'Use validity=1 para conferir a vigência dos registros.', 'INVALID_INVENTORY_POSTING_EVIDENCE_VALIDITY');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o histórico documental.', 'INVALID_INVENTORY_POSTING_EVIDENCE_CURSOR');
  }
  const { rows } = await db.query(`WITH anchor AS (
      SELECT recorded_at, id FROM erp_inventory_posting_evidence_record WHERE count_id = $1 AND id = $2
    ), page AS (
      SELECT ${fields}, ${reviewProjection}${validity ? ', report' : ''}
      FROM erp_inventory_posting_evidence_record evidence WHERE count_id = $1
        AND ($2::uuid IS NULL OR (recorded_at, id) < (SELECT recorded_at, id FROM anchor))
      ORDER BY recorded_at DESC, id DESC LIMIT 51
    )
    SELECT page.*, ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT 1) AS meta LEFT JOIN page ON true ORDER BY "recordedAt" DESC, id DESC`, [adjustment.countId, cursor ?? null]);
  if (!rows[0].cursorFound) fail(404, 'Registro documental não encontrado nesta contagem.', 'INVENTORY_POSTING_EVIDENCE_NOT_FOUND');
  const page = rows[0].id ? rows.slice(0, 50) : [];
  const current = validity && page.length
    ? JSON.parse(JSON.stringify(await inspectAdjustmentEvidence(db, actor, adjustment))) : null;
  const validitySummary = { current: 0, outdated: 0 };
  const records = page.map(({ cursorFound, report, review, ...row }) => {
    const record = review ? { ...row, review } : row;
    if (!current) return record;
    const validityStatus = changedEvidenceFields(report, current).length ? 'OUTDATED' : 'CURRENT';
    validitySummary[validityStatus === 'CURRENT' ? 'current' : 'outdated'] += 1;
    return { ...record, validity: validityStatus, hasPostingDraft: Object.hasOwn(report, 'postingDraft') };
  });
  return { schemaVersion: 1, records, nextCursor: rows.length > 50 ? records.at(-1).id : null,
    ...(validity ? { validitySummary } : {}) };
}

export async function readInventoryAdjustmentPostingEvidenceRecord(db, actor, countId, evidenceId) {
  validateInventoryAdjustmentScope(actor, countId);
  const notFound = () => fail(404, 'Registro documental não encontrado nesta contagem.', 'INVENTORY_POSTING_EVIDENCE_NOT_FOUND');
  if (typeof evidenceId !== 'string' || evidenceId.length !== 36 || !uuid.test(evidenceId)) notFound();
  const { rows: [record] } = await db.query(`SELECT ${fields}, report, ${reviewProjection} FROM erp_inventory_posting_evidence_record evidence
    WHERE id = $4 AND count_id = (SELECT id FROM erp_inventory_count
      WHERE id = $1 AND company_id = $2 AND branch_id = $3 AND status = 'APPROVED')`,
  [countId, actor.companyId, actor.branchId, evidenceId]);
  if (!record) notFound();
  const { review, ...evidence } = record;
  return review ? { ...evidence, review } : evidence;
}

const draftChangeFields = ['basis', 'blockers', 'ledgerAmount', 'officialValuation', 'pendingWithdrawalId', 'period',
  'periodStatus', 'postingDraft', 'quantityDelta', 'reconciliation', 'rule', 'status', 'traceStatus'];

const reviewRestrictions = {
  INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED: [403, 'Perfil sem acesso ao parecer documental.'],
  INVENTORY_POSTING_EVIDENCE_SEGREGATION: [403, 'O parecer exige revisão independente.'],
  INVENTORY_POSTING_EVIDENCE_REVIEWED: [409, 'O registro já recebeu um parecer.'],
  INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED: [409, 'O parecer exige um registro com minuta de partidas.'],
  INVENTORY_POSTING_EVIDENCE_OUTDATED: [409, 'A documentação mudou desde o registro. Confira a minuta vigente.'],
};

function reviewBlocker(actor, record) {
  if (actor?.role !== 'accounting_manager') return 'INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED';
  if (record.recordedBy === actor.id) return 'INVENTORY_POSTING_EVIDENCE_SEGREGATION';
  if (record.review) return 'INVENTORY_POSTING_EVIDENCE_REVIEWED';
  if (!record.report.postingDraft) return 'INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED';
  return null;
}

function approvalBlocker(current, changes) {
  return current.status !== 'DOCUMENTARY_READY' || changes.length ? 'INVENTORY_POSTING_EVIDENCE_OUTDATED' : null;
}

function requireReviewAllowed(blocker) {
  if (!blocker) return;
  const [status, message] = reviewRestrictions[blocker];
  fail(status, message, blocker);
}

export async function listInventoryPostingDrafts(db, actor, {
  decision, sku, period, latest, minPendingDays, asOf, cursor, validity, validityDetails, changedField, amountSummary, limit,
  currency, minAmountMinor, maxAmountMinor, reviewedFrom, reviewedTo, draftValidity,
} = {}) {
  requireAdjustmentAccess(actor);
  if (decision !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(decision)) {
    fail(400, 'Informe uma situação válida do parecer.', 'INVALID_INVENTORY_POSTING_DRAFT_DECISION');
  }
  const code = typeof sku === 'string' ? sku.trim() : '';
  if (sku !== undefined && (!code || code.length > 120 || code.includes('\0'))) {
    fail(400, 'Informe um SKU válido.', 'INVALID_INVENTORY_POSTING_DRAFT_SKU');
  }
  if (period !== undefined && (typeof period !== 'string' || !isBusinessDate(`${period}-01`))) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'INVALID_INVENTORY_POSTING_DRAFT_PERIOD');
  }
  if (latest !== undefined && !['1', 'APPROVED'].includes(latest)) {
    fail(400, 'Selecione a última minuta ou a última minuta aprovada por contagem.', 'INVALID_INVENTORY_POSTING_DRAFT_LATEST');
  }
  const latestApproved = latest === 'APPROVED';
  if (latestApproved && ((decision !== undefined && decision !== 'APPROVED') || minPendingDays !== undefined)) {
    fail(400, 'A última minuta aprovada exige parecer aprovado.', 'INVALID_INVENTORY_POSTING_DRAFT_DECISION');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_INVENTORY_POSTING_DRAFT_CUTOFF');
  }
  const pendingDays = typeof minPendingDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minPendingDays)
    ? Number(minPendingDays) : minPendingDays;
  if (pendingDays !== undefined && (!Number.isInteger(pendingDays) || pendingDays < 0 || pendingDays > 3650
    || (decision !== undefined && decision !== 'PENDING'))) {
    fail(400, 'Informe de zero a 3650 dias completos para consultar minutas pendentes.', 'INVALID_INVENTORY_POSTING_DRAFT_PENDING_AGE');
  }
  const hasReviewWindow = reviewedFrom !== undefined || reviewedTo !== undefined;
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom !== undefined && reviewedTo !== undefined && reviewedFrom > reviewedTo)
    || (hasReviewWindow && (decision === 'PENDING' || pendingDays !== undefined))) {
    fail(400, 'Informe datas de parecer válidas em ordem crescente para minutas já revisadas.', 'INVALID_INVENTORY_POSTING_DRAFT_REVIEW_WINDOW');
  }
  if (validity !== undefined && validity !== '1') {
    fail(400, 'Use validity=1 para conferir a vigência dos registros.', 'INVALID_INVENTORY_POSTING_EVIDENCE_VALIDITY');
  }
  if (draftValidity !== undefined && (validity !== '1' || !['CURRENT', 'OUTDATED'].includes(draftValidity))) {
    fail(400, 'Selecione a vigência da minuta com validity=1.', 'INVALID_INVENTORY_POSTING_DRAFT_VALIDITY_FILTER');
  }
  if (validityDetails !== undefined && (validityDetails !== '1' || validity !== '1')) {
    fail(400, 'Use validity=1 e validityDetails=1 para consultar alterações.', 'INVALID_INVENTORY_POSTING_DRAFT_VALIDITY_DETAILS');
  }
  if (changedField !== undefined && (validity !== '1' || !draftChangeFields.includes(changedField))) {
    fail(400, 'Informe um campo documental válido com validity=1.', 'INVALID_INVENTORY_POSTING_DRAFT_CHANGED_FIELD');
  }
  if (amountSummary !== undefined && amountSummary !== '1') {
    fail(400, 'Use amountSummary=1 para totalizar os valores documentais.', 'INVALID_INVENTORY_POSTING_DRAFT_AMOUNT_SUMMARY');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda da minuta com três letras maiúsculas.', 'INVALID_INVENTORY_POSTING_DRAFT_CURRENCY');
  }
  const hasAmountRange = minAmountMinor !== undefined || maxAmountMinor !== undefined;
  const validAmount = amount => amount === undefined || (typeof amount === 'string' && /^(?:0|[1-9][0-9]{0,29})(?![\s\S])/.test(amount));
  if (hasAmountRange && (!currency || !validAmount(minAmountMinor) || !validAmount(maxAmountMinor)
    || (minAmountMinor !== undefined && maxAmountMinor !== undefined && BigInt(minAmountMinor) > BigInt(maxAmountMinor)))) {
    fail(400, 'Informe a moeda e limites em unidades mínimas como inteiros não negativos de até 30 dígitos, em ordem crescente.',
      'INVALID_INVENTORY_POSTING_DRAFT_AMOUNT_RANGE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a fila de minutas.', 'INVALID_INVENTORY_POSTING_EVIDENCE_CURSOR');
  }
  const maximum = validity ? 10 : 50;
  const size = typeof limit === 'string' && /^[1-9][0-9]?$/.test(limit) ? Number(limit) : limit ?? maximum;
  if (!Number.isInteger(size) || size < 1 || size > maximum) {
    fail(400, `Informe um limite de 1 a ${maximum} registros.`, 'INVALID_INVENTORY_POSTING_DRAFT_LIMIT');
  }
  const { rows } = await db.query(`WITH bounds AS (
      SELECT least(now(), (($10::date + 1)::timestamp AT TIME ZONE 'UTC') - interval '1 microsecond') AS observed_at
    ), candidates AS (
      SELECT ${latest ? 'DISTINCT ON (evidence.count_id)' : ''} evidence.id, evidence.count_id, evidence.recorded_at,
        count.sku, coalesce(review.decision, 'PENDING') AS decision, review.reviewed_at, bounds.observed_at,
        evidence.report->'postingDraft' AS draft
      FROM erp_inventory_count count CROSS JOIN bounds
      JOIN erp_inventory_posting_evidence_record evidence ON evidence.count_id = count.id
      LEFT JOIN erp_inventory_posting_evidence_review review ON review.evidence_id = evidence.id
        AND ($10::date IS NULL OR review.reviewed_at <= bounds.observed_at)
      WHERE count.company_id = $1 AND count.branch_id = $2 AND count.status = 'APPROVED'
        AND ($3::text IS NULL OR count.sku = $3)
        AND jsonb_typeof(evidence.report->'postingDraft') = 'object'
        AND ($8::text IS NULL OR evidence.report->'postingDraft'->>'period' = $8)
        AND ($10::date IS NULL OR evidence.recorded_at <= bounds.observed_at)
        ${latestApproved ? "AND review.decision = 'APPROVED'" : ''}
      ${latest ? 'ORDER BY evidence.count_id, evidence.recorded_at DESC, evidence.id DESC' : ''}
    ), scoped AS (
      SELECT * FROM candidates WHERE ($12::text IS NULL OR draft->>'currency' = $12)
        AND ($13::numeric IS NULL OR (draft->>'amountMinor')::numeric >= $13)
        AND ($14::numeric IS NULL OR (draft->>'amountMinor')::numeric <= $14)
        AND ($15::date IS NULL OR reviewed_at >= ($15::date::timestamp AT TIME ZONE 'UTC'))
        AND ($16::date IS NULL OR reviewed_at < (($16::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), eligible AS (
      SELECT * FROM scoped WHERE ($4::text IS NULL OR decision = $4)
        AND ($9::integer IS NULL OR (decision = 'PENDING' AND recorded_at <= observed_at - $9 * interval '24 hours'))
    ), anchor AS (
      SELECT recorded_at, id FROM eligible WHERE id = $5::uuid
    ), page AS (
      SELECT * FROM eligible
      WHERE $5::uuid IS NULL OR (recorded_at, id) < (SELECT recorded_at, id FROM anchor)
      ORDER BY recorded_at DESC, id DESC LIMIT $6
    ), summary AS (
      SELECT count(*) FILTER (WHERE decision = 'PENDING')::text AS pending,
        count(*) FILTER (WHERE decision = 'APPROVED')::text AS approved,
        count(*) FILTER (WHERE decision = 'REJECTED')::text AS rejected,
        count(*) FILTER (WHERE decision = 'PENDING' AND recorded_at <= observed_at - $9 * interval '24 hours')::text AS "pendingAtMinimumAge"
      FROM scoped
    ), amounts AS (
      SELECT draft->>'currency' AS currency, decision,
        count(*)::text AS "draftCount", sum((draft->>'amountMinor')::numeric)::text AS "amountMinor"
      FROM scoped
      WHERE $11::boolean
      GROUP BY 1, 2
    )
    SELECT page.id, page.count_id AS "countId", page.sku, page.decision, page.recorded_at AS "recordedAt",
      evidence.recorded_by AS "recordedBy", evidence.report->'postingDraft' AS draft,
      CASE WHEN page.decision <> 'PENDING' THEN ${reviewSelection} END AS review,
      CASE WHEN $9::integer IS NOT NULL THEN floor(extract(epoch FROM page.observed_at - page.recorded_at) / 86400)::integer END AS "pendingDays",
      CASE WHEN $7::boolean THEN evidence.report END AS report, to_jsonb(summary) AS summary,
      CASE WHEN $11::boolean THEN (SELECT coalesce(jsonb_agg(amounts ORDER BY currency, decision), '[]') FROM amounts)
        END AS "draftAmountTotals",
      ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM summary LEFT JOIN page ON true LEFT JOIN erp_inventory_posting_evidence_record evidence ON evidence.id = page.id
    ORDER BY page.recorded_at DESC, page.id DESC`,
  [actor.companyId, actor.branchId, code || null, decision ?? null, cursor ?? null, size + 1, Boolean(validity), period ?? null,
    pendingDays ?? null, asOf ?? null, amountSummary === '1', currency ?? null, minAmountMinor ?? null, maxAmountMinor ?? null,
    reviewedFrom ?? null, reviewedTo ?? null]);
  if (!rows[0].cursorFound) fail(404, 'O cursor não pertence ao recorte da fila.', 'INVENTORY_POSTING_EVIDENCE_NOT_FOUND');
  const page = rows.slice(0, size).filter(row => row.id);
  const records = [];
  const snapshots = new Map();
  const includeChanges = Boolean(validityDetails || changedField);
  const changesByField = new Map();
  const summarizeApproved = Boolean(latest) && validity === '1';
  const approvedByCurrency = new Map();
  const validitySummary = { current: 0, outdated: 0 };
  for (const { cursorFound, summary, draftAmountTotals, report, pendingDays: age, ...record } of page) {
    if (age !== null) record.pendingDays = age;
    if (validity) {
      if (!snapshots.has(record.countId)) {
        const current = await inspectInventoryAdjustmentPostingEvidence(db, actor, record.countId);
        snapshots.set(record.countId, JSON.parse(JSON.stringify(current)));
      }
      const changedFields = changedEvidenceFields(report, snapshots.get(record.countId));
      record.validity = changedFields.length ? 'OUTDATED' : 'CURRENT';
      validitySummary[record.validity === 'CURRENT' ? 'current' : 'outdated'] += 1;
      if (includeChanges) {
        record.changedFields = changedFields;
        for (const field of changedFields) changesByField.set(field, (changesByField.get(field) ?? 0) + 1);
      }
    }
    if (summarizeApproved && record.decision === 'APPROVED') {
      const { currency, amountMinor } = record.draft;
      const totals = approvedByCurrency.get(currency) ?? { currency, currentCount: 0, currentMinor: 0n, outdatedCount: 0, outdatedMinor: 0n };
      if (record.validity === 'CURRENT') {
        totals.currentCount += 1;
        totals.currentMinor += BigInt(amountMinor);
      } else {
        totals.outdatedCount += 1;
        totals.outdatedMinor += BigInt(amountMinor);
      }
      approvedByCurrency.set(currency, totals);
    }
    if ((draftValidity === undefined || record.validity === draftValidity)
      && (changedField === undefined || record.changedFields.includes(changedField))) records.push(record);
  }
  const { pendingAtMinimumAge, ...summary } = rows[0].summary;
  const approvedDraftTotals = [...approvedByCurrency.values()].sort((left, right) => left.currency.localeCompare(right.currency))
    .map(({ currentMinor, outdatedMinor, ...row }) => ({ ...row, currentMinor: String(currentMinor), outdatedMinor: String(outdatedMinor) }));
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId,
    filters: { sku: code || null, decision: decision ?? null, validity: Boolean(validity), limit: size,
      ...(period === undefined ? {} : { period }), ...(latest === undefined ? {} : { latest }),
      ...(asOf === undefined ? {} : { asOf }),
      ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
      ...(amountSummary === undefined ? {} : { amountSummary }),
      ...(currency === undefined ? {} : { currency }),
      ...(minAmountMinor === undefined ? {} : { minAmountMinor }),
      ...(maxAmountMinor === undefined ? {} : { maxAmountMinor }),
      ...(draftValidity === undefined ? {} : { draftValidity }),
      ...(includeChanges ? { validityDetails: true } : {}),
      ...(changedField === undefined ? {} : { changedField }),
      ...(pendingDays === undefined ? {} : { minPendingDays: pendingDays }) },
    summary: { ...summary, ...(pendingDays === undefined ? {} : { pendingAtMinimumAge }) },
    ...(amountSummary === undefined ? {} : { draftAmountTotals: rows[0].draftAmountTotals }),
    ...(summarizeApproved ? { approvedDraftTotals } : {}),
    ...(draftValidity === undefined ? {} : { validitySummary: { ...validitySummary, matched: records.length } }),
    ...(includeChanges ? { changeSummary: { examined: page.length, matched: records.length,
      byField: [...changesByField.keys()].sort().map(field => ({ field, count: changesByField.get(field) })) } } : {}),
    records, nextCursor: rows.length > size ? page.at(-1).id : null };
}

export async function reviewInventoryAdjustmentPostingEvidence(client, actor, countId, evidenceId, { decision, reason } = {}) {
  if (actor?.role !== 'accounting_manager') {
    requireReviewAllowed('INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVALID_INVENTORY_POSTING_EVIDENCE_DECISION');
  }
  const justification = requiredReason(reason);
  const record = await readInventoryAdjustmentPostingEvidenceRecord(client, actor, countId, evidenceId);
  requireReviewAllowed(reviewBlocker(actor, record));
  if (decision === 'approve') {
    await client.query('SELECT status FROM erp_accounting_period WHERE company_id = $1 AND period = $2 FOR SHARE',
      [actor.companyId, `${record.report.postingDraft.period}-01`]);
    const current = await inspectInventoryAdjustmentPostingEvidence(client, actor, countId);
    requireReviewAllowed(approvalBlocker(current, changedEvidenceFields(record.report, JSON.parse(JSON.stringify(current)))));
  }
  const { rowCount } = await client.query(`INSERT INTO erp_inventory_posting_evidence_review
    (evidence_id, decision, reason, reviewed_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (evidence_id) DO NOTHING`,
  [record.id, decision === 'approve' ? 'APPROVED' : 'REJECTED', justification, actor.id]);
  if (!rowCount) fail(409, 'O registro já recebeu um parecer.', 'INVENTORY_POSTING_EVIDENCE_REVIEWED');
  return readInventoryAdjustmentPostingEvidenceRecord(client, actor, countId, evidenceId);
}

export async function compareInventoryAdjustmentPostingEvidenceRecord(client, actor, countId, evidenceId, { reviewReadiness } = {}) {
  if (reviewReadiness !== undefined && reviewReadiness !== '1') {
    fail(400, 'Use reviewReadiness=1 para verificar as decisões disponíveis.', 'INVALID_INVENTORY_POSTING_EVIDENCE_REVIEW_READINESS');
  }
  const current = await inspectInventoryAdjustmentPostingEvidence(client, actor, countId);
  const record = await readInventoryAdjustmentPostingEvidenceRecord(client, actor, current.countId, evidenceId);
  const before = record.report;
  const after = JSON.parse(JSON.stringify(current));
  const changedFields = changedEvidenceFields(before, after);
  const documentChanges = changedFields.filter(field => field !== 'blockers' && field !== 'postingDraft')
    .map(field => ({ field, recorded: before[field] ?? null, current: after[field] ?? null }));
  const recordedBlockers = before.blockers ?? [];
  const currentBlockers = after.blockers ?? [];
  const blockerChanges = {
    added: currentBlockers.filter(code => !recordedBlockers.includes(code)),
    removed: recordedBlockers.filter(code => !currentBlockers.includes(code)),
  };
  const recordedDraft = before.postingDraft ?? null;
  const currentDraft = after.postingDraft ?? null;
  const draftComparison = {
    recordedAvailable: recordedDraft !== null, currentAvailable: currentDraft !== null,
    ...(recordedDraft && currentDraft ? comparePostingDraftValues(recordedDraft, currentDraft) : { amountDeltaMinor: null, accountChanges: [] }),
  };
  const decisionBlocker = reviewReadiness === '1' ? reviewBlocker(actor, record) : null;
  return { schemaVersion: 1, status: changedFields.length ? 'OUTDATED' : 'CURRENT', changedFields,
    documentChanges, blockerChanges, draftComparison, recorded: record, current,
    ...(reviewReadiness === '1' ? { reviewReadiness: {
      approveBlockedBy: decisionBlocker ?? approvalBlocker(current, changedFields), rejectBlockedBy: decisionBlocker,
    } } : {}) };
}

export async function compareInventoryPostingDraftRecords(db, actor, countId, { from, to } = {}) {
  validateInventoryAdjustmentScope(actor, countId);
  if ([from, to].some(id => typeof id !== 'string' || id.length !== 36 || !uuid.test(id))
    || from.toLowerCase() === to.toLowerCase()) {
    fail(400, 'Selecione dois registros distintos com minuta.', 'INVALID_INVENTORY_POSTING_DRAFT_COMPARISON');
  }
  const { rows } = await db.query(`SELECT ${fields}, report, ${reviewProjection}
    FROM erp_inventory_posting_evidence_record evidence
    WHERE id IN ($4, $5) AND count_id = (SELECT id FROM erp_inventory_count
      WHERE id = $1 AND company_id = $2 AND branch_id = $3 AND status = 'APPROVED')`,
  [countId, actor.companyId, actor.branchId, from, to]);
  if (rows.length !== 2) {
    fail(404, 'Registro documental não encontrado nesta contagem.', 'INVENTORY_POSTING_EVIDENCE_NOT_FOUND');
  }
  const byId = new Map(rows.map(({ review, ...record }) => [record.id, review ? { ...record, review } : record]));
  const before = byId.get(from.toLowerCase());
  const after = byId.get(to.toLowerCase());
  const beforeDraft = before.report.postingDraft;
  const afterDraft = after.report.postingDraft;
  if (!beforeDraft || !afterDraft) {
    fail(409, 'Os dois registros precisam conter minutas.', 'INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED');
  }
  return { schemaVersion: 1, countId: before.countId, from: before, to: after,
    changedFields: changedEvidenceFields(before.report, after.report), ...comparePostingDraftValues(beforeDraft, afterDraft) };
}

function comparePostingDraftValues(beforeDraft, afterDraft) {
  const sameCurrency = beforeDraft.currency === afterDraft.currency;
  const beforeLines = new Map(beforeDraft.lines.map(line => [line.account, line]));
  const afterLines = new Map(afterDraft.lines.map(line => [line.account, line]));
  const accountChanges = [...new Set([...beforeLines.keys(), ...afterLines.keys()])].sort().flatMap(account => {
    const from = beforeLines.get(account) ?? null;
    const to = afterLines.get(account) ?? null;
    if (sameCurrency && isDeepStrictEqual(from, to)) return [];
    return [{ account, from, to,
      debitDeltaMinor: sameCurrency ? differenceMinor(from?.debitMinor, to?.debitMinor) : null,
      creditDeltaMinor: sameCurrency ? differenceMinor(from?.creditMinor, to?.creditMinor) : null }];
  });
  return { amountDeltaMinor: sameCurrency ? differenceMinor(beforeDraft.amountMinor, afterDraft.amountMinor) : null, accountChanges };
}

function differenceMinor(from = '0', to = '0') {
  return String(BigInt(to) - BigInt(from));
}

function changedEvidenceFields(recorded, current) {
  return [...new Set([...Object.keys(recorded), ...Object.keys(current)])].sort()
    .filter(key => key !== 'postingDraft' || Object.hasOwn(recorded, key))
    .filter(key => !isDeepStrictEqual(recorded[key], current[key]));
}
