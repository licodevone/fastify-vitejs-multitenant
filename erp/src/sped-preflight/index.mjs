import { listLedger, listPeriodBalances } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { fail } from '../platform/errors.mjs';

const readers = new Set(['controller', 'accounting_manager']);
const validPeriod = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const continuityDetailLimit = 100;
const integrityDetailLimit = 100;
const integrityIssues = new Set(['NO_LINES', 'INSUFFICIENT_LINES', 'UNBALANCED', 'ZERO_TOTAL']);
const classifyIntegrity = `CASE WHEN line_count = 0 THEN 'NO_LINES' WHEN line_count < 2 THEN 'INSUFFICIENT_LINES'
  WHEN debit <> credit THEN 'UNBALANCED' WHEN debit <= 0 THEN 'ZERO_TOTAL' END`;
const officialGaps = Object.freeze([
  { code: 'ENTITY_AND_BOOK_SCOPE', description: 'Identificação fiscal do declarante, abrangência da escrituração, livro e datas aplicáveis a confirmar.' },
  { code: 'OPENING_AND_CLOSING_BALANCES', description: 'Conferência dos saldos no livro da entidade, continuidade da escrituração e recuperação do arquivo anterior quando aplicável.' },
  { code: 'BOOK_AND_CHART_MAPPING', description: 'Vínculos entre plano de contas, livros e leiaute oficial aplicável, incluindo mapeamentos referenciais quando exigidos.' },
  { code: 'FINANCIAL_STATEMENTS', description: 'Demonstrações contábeis e registros complementares conforme o enquadramento.' },
  { code: 'SIGNATURE_AND_OFFICIAL_VALIDATION', description: 'Arquivo no leiaute vigente, validação no programa oficial, assinaturas exigidas e confirmação da transmissão.' },
].map(Object.freeze));

export function summarizeLedgerMovements(accountBalances) {
  const groups = new Map();
  for (const line of accountBalances) {
    const totals = groups.get(line.currency) ?? { debit: 0n, credit: 0n };
    totals.debit += BigInt(line.debitMinor);
    totals.credit += BigInt(line.creditMinor);
    groups.set(line.currency, totals);
  }
  return [...groups.keys()].sort().map(currency => {
    const { debit, credit } = groups.get(currency);
    return { currency, debitMinor: debit.toString(), creditMinor: credit.toString(),
      netMinor: (debit - credit).toString(), balanced: debit === credit };
  });
}

function check(code, passed, passMessage, blockedMessage) {
  return { code, status: passed ? 'PASS' : 'BLOCKED', message: passed ? passMessage : blockedMessage };
}

function priorPeriod(period) {
  if (period === '0001-01') return null;
  const [year, month] = period.split('-').map(Number);
  return `${String(month === 1 ? year - 1 : year).padStart(4, '0')}-${String(month === 1 ? 12 : month - 1).padStart(2, '0')}`;
}

export function compareBalanceContinuity(previousPeriod, previousBalances, currentBalances) {
  const accounts = new Map();
  if (previousPeriod) {
    for (const { account, currency, closingMinor } of previousBalances) {
      accounts.set(JSON.stringify([currency, account]), { account, currency, previousClosingMinor: closingMinor, currentPreviousMinor: '0' });
    }
    for (const { account, currency, previousMinor } of currentBalances) {
      const key = JSON.stringify([currency, account]);
      const previous = accounts.get(key) ?? { account, currency, previousClosingMinor: '0' };
      accounts.set(key, { ...previous, currentPreviousMinor: previousMinor });
    }
  }
  const differences = [];
  let differenceCount = 0;
  const pairs = [...accounts.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.account.localeCompare(b.account));
  for (const pair of pairs) {
    const difference = BigInt(pair.currentPreviousMinor) - BigInt(pair.previousClosingMinor);
    if (difference === 0n) continue;
    differenceCount += 1;
    if (differences.length < continuityDetailLimit) differences.push({ ...pair, differenceMinor: difference.toString() });
  }
  const status = !previousPeriod ? 'FIRST_SUPPORTED_PERIOD' : !accounts.size ? 'NO_DATA' : differenceCount ? 'DIVERGENT' : 'MATCHED';
  return { previousPeriod, status, comparedCount: accounts.size, differenceCount, differences, truncated: differenceCount > differences.length };
}

function validEntryId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)
    && value.trim() === value && BigInt(value) <= 9223372036854775807n;
}

async function readLedgerIntegrity(client, params, { issue, currency, entryId, limit, cursor, paged }) {
  const { rows: [result] } = await client.query(`
    WITH per_entry AS (
      SELECT e.id, e.module, e.document_id, e.source_entry_id, e.currency, e.occurred_at,
        count(l.entry_id) AS line_count, coalesce(sum(l.debit_minor), 0) AS debit, coalesce(sum(l.credit_minor), 0) AS credit
      FROM erp_ledger_entry e LEFT JOIN erp_ledger_line l ON l.entry_id = e.id
      WHERE e.company_id = $1 AND e.branch_id = $2 AND e.period = $3
      GROUP BY e.id
    ), classified AS (
      SELECT *, ${classifyIntegrity} AS issue
      FROM per_entry
    ), selected AS (
      SELECT * FROM classified WHERE issue IS NOT NULL AND ($5::text IS NULL OR issue = $5)
        AND ($6::text IS NULL OR currency = $6) AND ($7::bigint IS NULL OR id = $7)
    ), anchor AS (
      SELECT occurred_at, id FROM per_entry WHERE id = $8
    ), details AS (
      SELECT * FROM selected WHERE $8::bigint IS NULL OR (occurred_at, id) > (SELECT occurred_at, id FROM anchor)
      ORDER BY occurred_at, id LIMIT $4
    ), breakdown AS (
      SELECT currency, issue, count(*)::text AS count FROM classified WHERE issue IS NOT NULL GROUP BY currency, issue
    )
    SELECT count(*)::text AS "entryCount", count(*) FILTER (WHERE issue IS NOT NULL)::text AS "issueCount",
      (SELECT count(*)::text FROM selected) AS "filteredIssueCount",
      ($8::bigint IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "validCursor",
      coalesce((SELECT jsonb_agg(to_jsonb(breakdown) ORDER BY currency, issue) FROM breakdown), '[]'::jsonb) AS "issueSummary",
      coalesce((SELECT jsonb_agg(jsonb_build_object('entryId', id::text, 'module', module,
        'documentId', document_id, 'sourceEntryId', source_entry_id, 'currency', currency,
        'lineCount', line_count::text, 'debitMinor', debit::text, 'creditMinor', credit::text, 'issue', issue)
        ORDER BY occurred_at, id) FROM details), '[]'::jsonb) AS issues
    FROM classified`, [...params, limit + 1, issue ?? null, currency ?? null, entryId ?? null, cursor ?? null]);
  const { validCursor, issues: candidates, ...totals } = result;
  if (!validCursor) fail(400, 'Use um cursor da filial e da competência consultadas.', 'INVALID_ECD_INTEGRITY_CURSOR');
  const issues = candidates.slice(0, limit);
  const truncated = candidates.length > limit;
  const filters = Object.fromEntries(Object.entries({ issue, currency, entryId, ...(paged ? { limit, cursor } : {}) })
    .filter(([, value]) => value !== undefined));
  return { ...totals, issues, ...(Object.keys(filters).length ? { filters } : {}), truncated,
    ...(paged || truncated ? { nextCursor: truncated ? issues.at(-1).entryId : null } : {}) };
}

async function readBalanceContinuity(client, actor, period, currentBalances) {
  const previousPeriod = priorPeriod(period);
  if (!previousPeriod) return compareBalanceContinuity(null, [], []);
  const balances = currentBalances ?? (await listPeriodBalances(client, actor, { period })).balances;
  const previousBalances = (await listPeriodBalances(client, actor, { period: previousPeriod })).balances;
  return compareBalanceContinuity(previousPeriod, previousBalances, balances);
}

export async function buildCompanyEcdPreflight(client, actor, { period, continuity } = {}) {
  if (actor?.role !== 'accounting_manager' || !actor.companyId || !actor.branchId) {
    fail(403, 'Somente a gestão contábil pode consultar a conferência da empresa.', 'ECD_PREFLIGHT_ACCESS_DENIED');
  }
  if (typeof period !== 'string' || period.length !== 7 || !validPeriod.test(period)) {
    fail(400, 'Informe o mês contábil no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  if (continuity !== undefined && continuity !== '1') {
    fail(400, 'Use continuity=1 para conferir a continuidade dos saldos por filial.', 'INVALID_ECD_COMPANY_CONTINUITY');
  }
  const { rows: [dataset] } = await client.query(`WITH per_entry AS (
      SELECT entry.branch_id, entry.currency, count(line.entry_id) AS line_count,
        coalesce(sum(line.debit_minor), 0) AS debit, coalesce(sum(line.credit_minor), 0) AS credit
      FROM erp_ledger_entry entry LEFT JOIN erp_ledger_line line ON line.entry_id = entry.id
      WHERE entry.company_id = $1 AND entry.period = $2 GROUP BY entry.id
    ), classified AS (
      SELECT *, ${classifyIntegrity} AS issue FROM per_entry
    ), branch_counts AS (
      SELECT branch_id, count(*)::text AS "entryCount", count(*) FILTER (WHERE issue IS NOT NULL)::text AS "issueCount"
      FROM classified GROUP BY branch_id
    ), branch_coverage AS (
      SELECT branch.id, branch.name, coalesce(counts."entryCount", '0') AS "entryCount",
        coalesce(counts."issueCount", '0') AS "issueCount" FROM erp_branch branch
      LEFT JOIN branch_counts counts ON counts.branch_id = branch.id WHERE branch.company_id = $1
    ), currency_totals AS (
      SELECT currency, sum(debit)::text AS "debitMinor", sum(credit)::text AS "creditMinor",
        (sum(debit) - sum(credit))::text AS "netMinor", sum(debit) = sum(credit) AS balanced
      FROM per_entry GROUP BY currency
    )
    SELECT company.name, coalesce(period.status, 'UNREGISTERED') AS "periodStatus",
      ARRAY(SELECT to_jsonb(branch_coverage) FROM branch_coverage ORDER BY id) AS branches,
      ARRAY(SELECT to_jsonb(currency_totals) FROM currency_totals ORDER BY currency) AS "currencyTotals"
    FROM erp_company company
    LEFT JOIN erp_accounting_period period ON period.company_id = company.id AND period.period = $2
    WHERE company.id = $1 AND EXISTS (
      SELECT 1 FROM erp_branch own WHERE own.company_id = company.id AND own.id = $3
    )`, [actor.companyId, `${period}-01`, actor.branchId]);
  if (!dataset) fail(404, 'Empresa não encontrada no escopo contábil.', 'ECD_PREFLIGHT_SCOPE_NOT_FOUND');
  const branches = [];
  for (const branch of dataset.branches) {
    const branchActor = { ...actor, branchId: branch.id };
    const reconciliation = await reconcileLedger(client, branchActor, { period });
    const balanceContinuity = continuity === '1' ? await readBalanceContinuity(client, branchActor, period) : undefined;
    const blockers = [];
    if (branch.issueCount !== '0') blockers.push('ENTRY_TOTALS');
    if (!reconciliation.balanced) blockers.push('SOURCE_RECONCILIATION');
    if (balanceContinuity?.status === 'DIVERGENT') blockers.push('BALANCE_CONTINUITY');
    branches.push({ ...branch, movement: branch.entryCount === '0' ? 'NO_MOVEMENTS' : 'AVAILABLE',
      reconciliationBalanced: reconciliation.balanced, reconciliationSummary: reconciliation.summary, blockers,
      ...(balanceContinuity ? { balanceContinuity } : {}) });
  }
  const ready = dataset.periodStatus === 'CLOSED' && branches.some(branch => branch.entryCount !== '0')
    && branches.every(branch => !branch.blockers.length);
  return { schemaVersion: 1, kind: 'ECD_COMPANY_INTERNAL_PREFLIGHT', company: { id: actor.companyId, name: dataset.name },
    period, periodStatus: dataset.periodStatus, status: ready ? 'INTERNAL_REVIEW' : 'BLOCKED', readyForSubmission: false,
    currencyTotals: dataset.currencyTotals, branches, ...(continuity === '1' ? { previousPeriod: priorPeriod(period) } : {}) };
}

async function assemble(client, actor, period, selection) {
  const params = [actor.companyId, actor.branchId, `${period}-01`];
  const { rows: [scope] } = await client.query(
    `SELECT company.name AS "companyName", branch.name AS "branchName",
       coalesce(period.status, 'UNREGISTERED') AS "periodStatus"
     FROM erp_branch branch JOIN erp_company company ON company.id = branch.company_id
     LEFT JOIN erp_accounting_period period ON period.company_id = branch.company_id AND period.period = $3
     WHERE branch.company_id = $1 AND branch.id = $2`, params,
  );
  if (!scope) fail(404, 'Filial contábil não encontrada.', 'ECD_PREFLIGHT_SCOPE_NOT_FOUND');

  const ledger = await listLedger(client, actor, { period });
  const { balances } = await listPeriodBalances(client, actor, { period });
  const balanceContinuity = await readBalanceContinuity(client, actor, period, balances);
  const reconciliation = await reconcileLedger(client, actor, { period });
  const ledgerIntegrity = await readLedgerIntegrity(client, params, selection);
  const currencyTotals = summarizeLedgerMovements(ledger.balances);
  const checks = [
    check('PERIOD_CLOSED', scope.periodStatus === 'CLOSED',
      'O período contábil está fechado.', 'Feche o período contábil depois da conferência interna.'),
    check('MOVEMENT_EXISTS', ledger.entries.length > 0,
      'Foram encontrados movimentos da filial no período.', 'A amostra está vazia. Confira o escopo e documente a ausência de movimentos.'),
    check('ENTRY_TOTALS', ledgerIntegrity.issueCount === '0' && currencyTotals.every(total => total.balanced),
      'Os débitos e créditos dos movimentos retornados conferem, por lançamento e por moeda.',
      'Revise lançamentos com linhas ausentes ou valores desbalanceados.'),
    check('SOURCE_RECONCILIATION', reconciliation.balanced,
      'Os documentos de origem conferem com o razão normalizado no escopo.',
      'Revise as divergências entre os documentos de origem e o razão antes de continuar a conferência.'),
  ];
  if (balanceContinuity.status === 'MATCHED' || balanceContinuity.status === 'DIVERGENT') {
    checks.push(check('BALANCE_CONTINUITY', balanceContinuity.status === 'MATCHED',
      'O saldo anterior desta competência coincide com o saldo final da competência anterior por conta e moeda.',
      'Revise as diferenças de continuidade dos saldos entre competências.'));
  }

  return {
    kind: 'ECD_INTERNAL_PREFLIGHT', schemaVersion: 2,
    company: { id: actor.companyId, name: scope.companyName }, branch: { id: actor.branchId, name: scope.branchName },
    period, periodStatus: scope.periodStatus,
    status: checks.every(item => item.status === 'PASS') ? 'INTERNAL_REVIEW' : 'BLOCKED',
    readyForSubmission: false,
    openingBalances: { status: balances.length ? 'AVAILABLE' : 'NO_LEDGER_DATA', balances },
    currencyTotals, accountBalances: ledger.balances, entries: ledger.entries, reconciliation, ledgerIntegrity, balanceContinuity, checks,
    missingOfficialData: officialGaps,
  };
}

export async function buildEcdPreflight(pool, actor, { period, issue, currency, entryId, limit, cursor } = {}) {
  if (!readers.has(actor?.role)) fail(403, 'Perfil sem acesso à conferência da escrituração.', 'ECD_PREFLIGHT_ACCESS_DENIED');
  if (typeof period !== 'string' || period.length !== 7 || !validPeriod.test(period)) {
    fail(400, 'Informe o mês contábil no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  if ((issue !== undefined && !integrityIssues.has(issue))
      || (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)))
      || (entryId !== undefined && !validEntryId(entryId))) {
    fail(400, 'Informe um tipo de pendência, moeda ou identificador do lançamento válido.', 'INVALID_ECD_INTEGRITY_FILTER');
  }
  const size = limit === undefined ? integrityDetailLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > integrityDetailLimit) {
    fail(400, 'Informe um limite de 1 a 100 lançamentos.', 'INVALID_ECD_INTEGRITY_LIMIT');
  }
  if (cursor !== undefined && !validEntryId(cursor)) {
    fail(400, 'Informe um cursor válido para as pendências.', 'INVALID_ECD_INTEGRITY_CURSOR');
  }
  const client = await pool.connect();
  let discardClient;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await assemble(client, actor, period, { issue, currency, entryId, limit: size, cursor,
      paged: limit !== undefined || cursor !== undefined });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { discardClient = rollbackError; }
    throw error;
  } finally {
    client.release(discardClient);
  }
}
