import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const groupFormat = /^[a-z0-9][a-z0-9-]{0,59}$/;
const definitions = Object.freeze({
  scope: 'Movimentos do mês contábil registrado no razão de cada empresa participante.',
  accounts: 'Os totais incluem somente equivalências cadastradas entre contas locais e contas do grupo.',
  monetary: 'Valores em unidades monetárias mínimas, separados por moeda e sem conversão cambial.',
  adjustments: 'Valores agregados antes de eliminações intercompanhia, sem saldos de abertura.',
});

function requireGroupRole(actor) {
  if (!['group_controller', 'group_reviewer'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso ao balancete de grupo.', 'CONSOLIDATION_ACCESS_DENIED');
  }
}

export function validateGroup(actor, groupId) {
  requireGroupRole(actor);
  if (typeof groupId !== 'string' || !groupFormat.test(groupId)) fail(400, 'Informe o grupo contábil.', 'INVALID_CONSOLIDATION_GROUP');
}

export function validateGroupPeriod(actor, groupId, period) {
  validateGroup(actor, groupId);
  if (typeof period !== 'string' || !periodFormat.test(period)) fail(400, 'Informe o mês no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
}

export const authorizedGroups = `
  SELECT groups.id, groups.name
  FROM erp_consolidation_grant access
  JOIN erp_consolidation_group groups ON groups.id = access.group_id
  WHERE access.company_id = $1 AND access.branch_id = $2 AND access.actor_id = $3 AND access.revoked_at IS NULL
`;

export async function listConsolidationGroups(db, actor) {
  requireGroupRole(actor);
  const { rows } = await db.query(`${authorizedGroups} ORDER BY groups.id`, [actor.companyId, actor.branchId, actor.id]);
  return { groups: rows };
}

const report = `
WITH allowed AS (
  ${authorizedGroups} AND groups.id = $4
), members AS MATERIALIZED (
  SELECT membership.company_id, company.name,
         coalesce(period.status, 'UNREGISTERED') AS period_status
  FROM erp_consolidation_member membership
  JOIN allowed ON allowed.id = membership.group_id
  JOIN erp_company company ON company.id = membership.company_id
  LEFT JOIN erp_accounting_period period ON period.company_id = membership.company_id AND period.period = $5
  WHERE membership.first_period <= $5 AND (membership.after_last_period IS NULL OR membership.after_last_period > $5)
), balances AS MATERIALIZED (
  SELECT members.company_id, ledger.currency, line.account, mapping.group_account,
         sum(line.debit_minor) AS debit, sum(line.credit_minor) AS credit
  FROM members JOIN erp_ledger_entry ledger ON ledger.company_id = members.company_id AND ledger.period = $5
  JOIN erp_ledger_line line ON line.entry_id = ledger.id
  LEFT JOIN erp_consolidation_account_map mapping
    ON mapping.group_id = $4 AND mapping.company_id = members.company_id AND mapping.local_account = line.account
  WHERE ($7::date IS NULL OR ledger.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
  GROUP BY members.company_id, ledger.currency, line.account, mapping.group_account
), entity_balances AS (
  SELECT company_id, jsonb_agg(
    jsonb_build_object('account', account, 'groupAccount', group_account, 'currency', currency,
                       'debitMinor', debit::text, 'creditMinor', credit::text, 'netMinor', (debit - credit)::text)
    ORDER BY currency, account
  ) AS lines FROM balances GROUP BY company_id
), entities AS (
  SELECT jsonb_agg(jsonb_build_object('companyId', members.company_id, 'name', members.name,
              'periodStatus', members.period_status, 'balances', coalesce(entity_balances.lines, '[]'))
              ORDER BY members.company_id) AS value
  FROM members LEFT JOIN entity_balances USING (company_id)
), aggregated AS (
  SELECT balances.group_account AS account, balances.currency, sum(debit) AS debit, sum(credit) AS credit
  FROM balances WHERE balances.group_account IS NOT NULL GROUP BY balances.group_account, balances.currency
), totals AS (
  SELECT jsonb_agg(jsonb_build_object('account', account, 'currency', currency,
            'debitMinor', debit::text, 'creditMinor', credit::text, 'netMinor', (debit - credit)::text)
            ORDER BY currency, account) AS value FROM aggregated
), coverage_rows AS (
  SELECT company_id, currency, count(*) FILTER (WHERE group_account IS NOT NULL)::integer AS "mappedRows",
         count(*) FILTER (WHERE group_account IS NULL)::integer AS "unmappedRows",
         coalesce(sum(debit) FILTER (WHERE group_account IS NULL), 0) AS excluded_debit,
         coalesce(sum(credit) FILTER (WHERE group_account IS NULL), 0) AS excluded_credit
  FROM balances GROUP BY company_id, currency
), coverage AS (
  SELECT jsonb_agg(jsonb_build_object('companyId', company_id, 'currency', currency,
             'mappedRows', "mappedRows", 'unmappedRows', "unmappedRows",
             'unmappedDebitMinor', excluded_debit::text, 'unmappedCreditMinor', excluded_credit::text,
             'unmappedNetMinor', (excluded_debit - excluded_credit)::text)
             ORDER BY company_id, currency) AS value FROM coverage_rows
), account_position AS MATERIALIZED (
  SELECT members.company_id, ledger.currency, line.account, mapping.group_account,
    coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE ledger.period < $5), 0) AS previous,
    coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE ledger.period = $5 AND ledger.module = 'opening_balance'), 0) AS adjustment,
    coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE ledger.period = $5 AND ledger.module <> 'opening_balance'), 0) AS movement
  FROM members JOIN erp_ledger_entry ledger ON ledger.company_id = members.company_id AND ledger.period <= $5
  JOIN erp_ledger_line line ON line.entry_id = ledger.id
  LEFT JOIN erp_consolidation_account_map mapping
    ON mapping.group_id = $4 AND mapping.company_id = members.company_id AND mapping.local_account = line.account
  WHERE $6::boolean AND ($7::date IS NULL OR ledger.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
  GROUP BY members.company_id, ledger.currency, line.account, mapping.group_account
), position_rows AS (
  SELECT 'entity' AS kind, company_id, currency, account, group_account, previous, adjustment, movement FROM account_position
  UNION ALL
  SELECT 'group', NULL, currency, group_account, NULL, sum(previous), sum(adjustment), sum(movement)
  FROM account_position WHERE group_account IS NOT NULL GROUP BY currency, group_account
  UNION ALL
  SELECT 'unmapped', company_id, currency, NULL, NULL, sum(previous), sum(adjustment), sum(movement)
  FROM account_position WHERE group_account IS NULL GROUP BY company_id, currency
), position_json AS (
  SELECT kind, company_id, currency, account, jsonb_build_object(
    'currency', currency, 'previousMinor', previous::text, 'openingAdjustmentMinor', adjustment::text,
    'openingMinor', (previous + adjustment)::text, 'movementMinor', movement::text,
    'closingMinor', (previous + adjustment + movement)::text) || CASE kind
      WHEN 'entity' THEN jsonb_build_object('companyId', company_id, 'account', account, 'groupAccount', group_account)
      WHEN 'group' THEN jsonb_build_object('account', account)
      ELSE jsonb_build_object('companyId', company_id) END AS row
  FROM position_rows
)
SELECT jsonb_build_object('id', allowed.id, 'name', allowed.name) AS "group",
       statement_timestamp() AS "updatedAt",
       coalesce(entities.value, '[]') AS entities, coalesce(totals.value, '[]') AS totals,
       (SELECT count(*) FROM balances WHERE group_account IS NULL)::integer AS "unmappedBalanceRows",
       coalesce(coverage.value, '[]') AS "mappingCoverage",
       CASE WHEN $6 THEN (SELECT jsonb_build_object(
         'accounts', coalesce(jsonb_agg(row ORDER BY company_id, currency, account) FILTER (WHERE kind = 'entity'), '[]'),
         'totals', coalesce(jsonb_agg(row ORDER BY currency, account) FILTER (WHERE kind = 'group'), '[]'),
         'unmapped', coalesce(jsonb_agg(row ORDER BY company_id, currency) FILTER (WHERE kind = 'unmapped'), '[]'))
       FROM position_json) END AS position
FROM allowed CROSS JOIN entities CROSS JOIN totals CROSS JOIN coverage
`;

export async function getConsolidatedTrialBalance(db, actor, { groupId, period, balances, asOf } = {}) {
  validateGroupPeriod(actor, groupId, period);
  if (balances !== undefined && balances !== '1') {
    fail(400, 'Use balances=1 para incluir saldos acumulados.', 'INVALID_CONSOLIDATION_BALANCE_FILTER');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_CONSOLIDATION_BALANCE_CUTOFF');
  }
  const { rows: [snapshot] } = await db.query(report,
    [actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`, balances === '1', asOf ?? null]);
  if (!snapshot) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  const { position, ...movement } = snapshot;
  return { ...movement, period, definitions, ...(position ? { position } : {}),
    ...(asOf === undefined ? {} : { asOf, basis: { accountMapping: 'CURRENT', periodStatus: 'CURRENT' } }) };
}

export async function exportConsolidatedTrialBalance(db, actor, selection) {
  const snapshot = await getConsolidatedTrialBalance(db, actor, selection);
  return { schemaVersion: 1, ...snapshot };
}

const branchReviewScope = `WITH allowed AS (
    ${authorizedGroups} AND groups.id = $4
  ), members AS (
    SELECT membership.company_id, company.name, coalesce(calendar.status, 'UNREGISTERED') AS period_status
    FROM allowed JOIN erp_consolidation_member membership ON membership.group_id = allowed.id
    JOIN erp_company company ON company.id = membership.company_id
    LEFT JOIN erp_accounting_period calendar ON calendar.company_id = membership.company_id AND calendar.period = $5
    WHERE membership.first_period <= $5 AND (membership.after_last_period IS NULL OR membership.after_last_period > $5)
  )`;

function branchReviewEntries(scope, cutoffParameter, branchFilter = '') {
  return `entries AS (
    SELECT ledger.company_id, ledger.branch_id, ledger.id, ledger.module, ledger.document_id, ledger.source_reference, ledger.currency,
      count(line.entry_id) AS line_count,
      count(line.entry_id) FILTER (WHERE mapping.group_account IS NULL) AS unmapped,
      coalesce(sum(line.debit_minor), 0) AS debit, coalesce(sum(line.credit_minor), 0) AS credit
    FROM ${scope} member JOIN erp_ledger_entry ledger ON ledger.company_id = member.company_id AND ledger.period = $5 ${branchFilter}
    LEFT JOIN erp_ledger_line line ON line.entry_id = ledger.id
    LEFT JOIN erp_consolidation_account_map mapping ON (mapping.group_id, mapping.company_id, mapping.local_account) =
      ($4, ledger.company_id, line.account)
    WHERE (${cutoffParameter}::date IS NULL OR ledger.occurred_at < ((${cutoffParameter}::date + 1)::timestamp AT TIME ZONE 'UTC'))
    GROUP BY ledger.id
  ), classified AS (
    SELECT entries.*, line_count = 0 AS missing_lines,
      line_count > 0 AND (line_count < 2 OR debit <> credit OR debit = 0) AS invalid_lines
    FROM entries
  )`;
}

function validateBranchReviewCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_CONSOLIDATION_BRANCH_CUTOFF');
  }
}

export async function readConsolidationBranchReview(db, actor, { groupId, period, asOf } = {}) {
  validateGroupPeriod(actor, groupId, period);
  validateBranchReviewCutoff(asOf);
  const { rows: [report] } = await db.query(`${branchReviewScope}, ${branchReviewEntries('members', '$6')}, coverage AS (
    SELECT company_id, branch_id, count(*) AS entry_count, coalesce(sum(line_count), 0) AS line_count,
      count(*) FILTER (WHERE missing_lines) AS empty_count,
      count(*) FILTER (WHERE invalid_lines) AS invalid_count,
      coalesce(sum(unmapped), 0) AS unmapped_count
    FROM classified GROUP BY company_id, branch_id
  ), companies AS (
    SELECT members.company_id AS "companyId", members.name, members.period_status AS "periodStatus",
      ARRAY(SELECT jsonb_build_object('branchId', branch.id, 'name', branch.name,
        'entryCount', coalesce(coverage.entry_count, 0)::text, 'lineCount', coalesce(coverage.line_count, 0)::text,
        'entriesWithoutLines', coalesce(coverage.empty_count, 0)::text, 'invalidEntries', coalesce(coverage.invalid_count, 0)::text,
        'unmappedLines', coalesce(coverage.unmapped_count, 0)::text)
        FROM erp_branch branch LEFT JOIN coverage ON (coverage.company_id, coverage.branch_id) = (branch.company_id, branch.id)
        WHERE branch.company_id = members.company_id ORDER BY branch.id) AS branches
    FROM members
  )
  SELECT jsonb_build_object('id', allowed.id, 'name', allowed.name) AS "group",
    ARRAY(SELECT to_jsonb(companies) FROM companies ORDER BY "companyId") AS companies
  FROM allowed`, [actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`, asOf ?? null]);
  if (!report) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  return { schemaVersion: 1, ...report, period, ...(asOf === undefined ? {} : { asOf }) };
}

export async function readConsolidationBranchIssues(db, actor, {
  groupId, period, companyId, branchId, issue, afterEntry, module, currency, account, asOf,
} = {}) {
  validateGroupPeriod(actor, groupId, period);
  validateBranchReviewCutoff(asOf);
  const validKey = value => typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= 120 && !value.includes('\0');
  if (!validKey(companyId) || !validKey(branchId)
    || (module !== undefined && !validKey(module)) || (account !== undefined && !validKey(account))
    || (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)))
    || (issue !== undefined && !['MISSING_LINES', 'INVALID_LINES', 'UNMAPPED_LINES'].includes(issue))
    || (afterEntry !== undefined && (typeof afterEntry !== 'string' || afterEntry.trim() !== afterEntry || !/^[1-9][0-9]{0,18}$/.test(afterEntry)
      || BigInt(afterEntry) > 9223372036854775807n))) {
    fail(400, 'Informe uma empresa, filial, ocorrência e cursor válidos.', 'INVALID_CONSOLIDATION_BRANCH_ISSUE_FILTERS');
  }
  const { rows: [report] } = await db.query(`${branchReviewScope}, scoped_branch AS (
    SELECT branch.company_id, branch.id, branch.name
    FROM members JOIN erp_branch branch ON branch.company_id = members.company_id
    WHERE branch.company_id = $6 AND branch.id = $7
  ), ${branchReviewEntries('scoped_branch', '$13', 'AND ledger.branch_id = member.id')}, filtered AS (
    SELECT * FROM classified WHERE (($8::text IS NULL AND (missing_lines OR invalid_lines OR unmapped > 0))
      OR ($8 = 'MISSING_LINES' AND missing_lines) OR ($8 = 'INVALID_LINES' AND invalid_lines)
      OR ($8 = 'UNMAPPED_LINES' AND unmapped > 0))
    AND ($10::text IS NULL OR module = $10)
    AND ($11::text IS NULL OR currency = $11)
    AND ($12::text IS NULL OR EXISTS (SELECT 1 FROM erp_ledger_line line WHERE line.entry_id = classified.id AND line.account = $12))
  ), page AS (
    SELECT * FROM filtered WHERE ($9::bigint IS NULL OR id > $9) ORDER BY id LIMIT 101
  )
  SELECT EXISTS (SELECT 1 FROM scoped_branch) AS "branchFound", (SELECT name FROM scoped_branch) AS "branchName",
    (SELECT count(*)::text FROM filtered) AS "filteredCount",
    ARRAY(SELECT jsonb_build_object('entryId', id::text, 'module', module, 'documentId', document_id, 'sourceReference', source_reference,
      'currency', currency, 'debitMinor', debit::text, 'creditMinor', credit::text, 'lineCount', line_count::text,
      'unmappedLines', unmapped::text, 'issues', array_remove(ARRAY[
        CASE WHEN missing_lines THEN 'MISSING_LINES' END, CASE WHEN invalid_lines THEN 'INVALID_LINES' END,
        CASE WHEN unmapped > 0 THEN 'UNMAPPED_LINES' END], NULL)) FROM page ORDER BY id) AS entries
  FROM allowed`, [actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`, companyId, branchId, issue ?? null,
    afterEntry ?? null, module ?? null, currency ?? null, account ?? null, asOf ?? null]);
  if (!report) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  if (!report.branchFound) fail(404, 'Filial participante não encontrada na competência.', 'CONSOLIDATION_BRANCH_NOT_FOUND');
  const entries = report.entries.slice(0, 100);
  return { schemaVersion: 1, groupId, period, companyId, branchId, branchName: report.branchName,
    filters: { issue: issue ?? null, afterEntry: afterEntry ?? null, ...(module === undefined ? {} : { module }),
      ...(currency === undefined ? {} : { currency }), ...(account === undefined ? {} : { account }),
      ...(asOf === undefined ? {} : { asOf }) },
    filteredCount: report.filteredCount, entries,
    nextAfterEntry: report.entries.length > entries.length ? entries.at(-1).entryId : null };
}

export async function readConsolidationMappingGaps(db, actor, {
  groupId, period, companyId, currency, afterAccount, branchId, account, asOf,
} = {}) {
  validateGroupPeriod(actor, groupId, period);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_CONSOLIDATION_MAPPING_CUTOFF');
  }
  const branch = typeof branchId === 'string' ? branchId.trim() : branchId;
  const term = typeof account === 'string' ? account.trim() : account;
  const validFilter = value => value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 120 && !value.includes('\0'));
  if (typeof companyId !== 'string' || !companyId.trim() || companyId.length > 120 || companyId.includes('\0')
      || typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)
      || !validFilter(branch) || !validFilter(term)
      || (afterAccount !== undefined && (typeof afterAccount !== 'string' || !afterAccount.trim() || afterAccount.includes('\0')))) {
    fail(400, 'Informe empresa participante, moeda e cursor válidos para consultar as equivalências.', 'INVALID_CONSOLIDATION_MAPPING_FILTERS');
  }
  const pageSize = 50;
  const { rows: [row] } = await db.query(`WITH allowed AS (
    ${authorizedGroups} AND groups.id = $4
  ), entity AS (
    SELECT allowed.id AS group_id, allowed.name AS group_name, company.id, company.name
    FROM allowed JOIN erp_consolidation_member member ON member.group_id = allowed.id
    JOIN erp_company company ON company.id = member.company_id
    WHERE member.company_id = $6 AND member.first_period <= $5
      AND (member.after_last_period IS NULL OR member.after_last_period > $5)
  ), branch_balances AS MATERIALIZED (
    SELECT line.account, branch.id AS branch_id, branch.name AS branch_name, count(*) AS line_count,
      sum(line.debit_minor) AS debit, sum(line.credit_minor) AS credit
    FROM entity JOIN erp_ledger_entry ledger ON ledger.company_id = entity.id AND ledger.period = $5 AND ledger.currency = $7
    JOIN erp_branch branch ON (branch.company_id, branch.id) = (ledger.company_id, ledger.branch_id)
    JOIN erp_ledger_line line ON line.entry_id = ledger.id
    WHERE ($10::text IS NULL OR branch.id = $10)
      AND ($11::text IS NULL OR strpos(lower(line.account), lower($11)) > 0)
      AND ($12::date IS NULL OR ledger.occurred_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND NOT EXISTS (
      SELECT 1 FROM erp_consolidation_account_map mapping
      WHERE (mapping.group_id, mapping.company_id, mapping.local_account) = (entity.group_id, entity.id, line.account)
    )
    GROUP BY line.account, branch.id, branch.name
  ), account_balances AS (
    SELECT account, sum(line_count) AS line_count, sum(debit) AS debit, sum(credit) AS credit
    FROM branch_balances GROUP BY account
  ), totals AS (
    SELECT count(*) AS account_count, coalesce(sum(line_count), 0) AS line_count,
      coalesce(sum(debit), 0) AS debit, coalesce(sum(credit), 0) AS credit
    FROM account_balances
  ), page AS (
    SELECT * FROM account_balances WHERE ($8::text IS NULL OR account COLLATE "C" > $8)
    ORDER BY account COLLATE "C" LIMIT $9
  ), page_branches AS (
    SELECT branch_balances.account, jsonb_agg(jsonb_build_object('branchId', branch_id, 'name', branch_name,
      'lineCount', branch_balances.line_count::text, 'debitMinor', branch_balances.debit::text,
      'creditMinor', branch_balances.credit::text, 'netMinor', (branch_balances.debit - branch_balances.credit)::text)
      ORDER BY branch_id) AS value
    FROM branch_balances JOIN page USING (account) GROUP BY branch_balances.account
  )
  SELECT jsonb_build_object('id', entity.group_id, 'name', entity.group_name) AS "group",
    jsonb_build_object('id', entity.id, 'name', entity.name) AS company,
    jsonb_build_object('accountCount', totals.account_count::text, 'lineCount', totals.line_count::text,
      'debitMinor', totals.debit::text, 'creditMinor', totals.credit::text, 'netMinor', (totals.debit - totals.credit)::text) AS totals,
    coalesce((SELECT jsonb_agg(jsonb_build_object('account', page.account,
      'name', chart.name, 'type', chart.type, 'active', chart.active, 'postable', chart.postable, 'lineCount', page.line_count::text,
      'debitMinor', page.debit::text, 'creditMinor', page.credit::text, 'netMinor', (page.debit - page.credit)::text,
      'branches', page_branches.value) ORDER BY page.account COLLATE "C")
      FROM page JOIN page_branches USING (account)
      LEFT JOIN erp_chart_account chart ON chart.company_id = entity.id AND chart.code = page.account), '[]') AS accounts
  FROM entity CROSS JOIN totals`,
  [actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`, companyId, currency, afterAccount ?? null, pageSize + 1,
    branch ?? null, term ?? null, asOf ?? null]);
  if (!row) fail(404, 'Empresa participante do grupo não encontrada nesta competência.', 'CONSOLIDATION_MEMBER_NOT_FOUND');
  const accounts = row.accounts.slice(0, pageSize);
  return { schemaVersion: 1, ...row, period, currency, accounts,
    ...(branch === undefined && term === undefined && asOf === undefined ? {} : { filters: {
      ...(branch === undefined ? {} : { branchId: branch }), ...(term === undefined ? {} : { account: term }),
      ...(asOf === undefined ? {} : { asOf }),
    } }),
    ...(asOf === undefined ? {} : { accountBasis: 'CURRENT_CHART_AND_MAPPING' }),
    afterAccount: afterAccount ?? null, nextAfterAccount: row.accounts.length > pageSize ? accounts.at(-1).account : null };
}

const eliminationLines = `
WITH allowed AS (
  ${authorizedGroups} AND groups.id = $4
), eligible_lines AS NOT MATERIALIZED (
  SELECT ledger.id AS "entryId", line.line_number AS "lineNumber",
         ledger.company_id AS "companyId", company.name AS "companyName", ledger.branch_id AS "branchId",
         line.account, mapping.group_account AS "groupAccount", ledger.currency,
         ledger.source_reference AS "sourceReference", line.debit_minor AS "debitMinor", line.credit_minor AS "creditMinor"
  FROM allowed
  JOIN erp_consolidation_member member ON member.group_id = allowed.id
  JOIN erp_company company ON company.id = member.company_id
  JOIN erp_ledger_entry ledger ON ledger.company_id = member.company_id AND ledger.period = $5
  JOIN erp_ledger_line line ON line.entry_id = ledger.id
  JOIN erp_consolidation_account_map mapping ON mapping.group_id = allowed.id AND mapping.company_id = ledger.company_id
    AND mapping.local_account = line.account
  WHERE member.first_period <= $5 AND (member.after_last_period IS NULL OR member.after_last_period > $5)
    AND ledger.module IN ('purchase', 'sales') AND ledger.reversal_of IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM erp_ledger_entry reversal WHERE reversal.company_id = ledger.company_id
        AND reversal.branch_id = ledger.branch_id AND reversal.module = ledger.module
        AND reversal.document_id = ledger.document_id AND reversal.reversal_of = ledger.source_entry_id AND reversal.period <= $5
    )
    AND ($6::bigint[] IS NULL OR (ledger.id, line.line_number) IN (SELECT * FROM unnest($6::bigint[], $7::integer[])))
), anchor_line AS (
  SELECT * FROM eligible_lines WHERE "entryId" = $10 AND "lineNumber" = $11
), selected_lines AS (
  SELECT candidate.* FROM eligible_lines candidate LEFT JOIN anchor_line anchor ON true
  WHERE ($8::text IS NULL OR candidate.currency = $8)
    AND ($9::bigint IS NULL OR candidate."debitMinor" = $9 OR candidate."creditMinor" = $9)
    AND ($10::bigint IS NULL OR (
      candidate."companyId" <> anchor."companyId" AND candidate.currency = anchor.currency
      AND candidate."debitMinor" = anchor."creditMinor" AND candidate."creditMinor" = anchor."debitMinor"
    ))
  ORDER BY candidate."entryId" DESC, candidate."lineNumber"
  LIMIT 101
)
SELECT jsonb_build_object('id', allowed.id, 'name', allowed.name) AS "group",
       (SELECT to_jsonb(anchor_line) || jsonb_build_object('entryId', "entryId"::text,
         'debitMinor', "debitMinor"::text, 'creditMinor', "creditMinor"::text) FROM anchor_line) AS anchor,
       coalesce((SELECT jsonb_agg(to_jsonb(selected_lines) || jsonb_build_object('entryId', "entryId"::text,
         'debitMinor', "debitMinor"::text, 'creditMinor', "creditMinor"::text) ORDER BY "entryId" DESC, "lineNumber")
         FROM selected_lines), '[]') AS lines
FROM allowed
`;

function validEliminationEntryId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

async function findEliminationLines(db, actor, groupId, period, { lines, currency, amountMinor, anchorEntryId, anchorLineNumber } = {}) {
  const { rows: [snapshot] } = await db.query(eliminationLines, [
    actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`,
    lines?.map(line => line.entryId) ?? null, lines?.map(line => line.lineNumber) ?? null,
    currency ?? null, amountMinor ?? null, anchorEntryId ?? null, anchorLineNumber ?? null,
  ]);
  if (!snapshot) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  if (anchorEntryId !== undefined && snapshot.anchor === null) {
    fail(404, 'Partida de referência indisponível para eliminação nesta competência.', 'ELIMINATION_ANCHOR_NOT_FOUND');
  }
  return snapshot;
}

export async function listEliminationLines(db, actor, { groupId, period, currency, amountMinor, anchorEntryId, anchorLineNumber } = {}) {
  validateGroupPeriod(actor, groupId, period);
  if ((currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)))
    || (amountMinor !== undefined && (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(amountMinor)
      || BigInt(amountMinor) > 9223372036854775807n || amountMinor.trim() !== amountMinor))) {
    fail(400, 'Informe uma moeda válida ou um valor inteiro positivo em unidades monetárias mínimas.', 'INVALID_ELIMINATION_FILTERS');
  }
  const anchored = anchorEntryId !== undefined || anchorLineNumber !== undefined;
  if (anchored && (!validEliminationEntryId(anchorEntryId) || typeof anchorLineNumber !== 'string'
    || !/^[1-9][0-9]{0,9}$/.test(anchorLineNumber) || Number(anchorLineNumber) > 2147483647)) {
    fail(400, 'Informe o identificador do lançamento e o número da partida de referência.', 'INVALID_ELIMINATION_ANCHOR');
  }
  const snapshot = await findEliminationLines(db, actor, groupId, period, { currency, amountMinor, anchorEntryId, anchorLineNumber });
  return { group: snapshot.group, period, lines: snapshot.lines.slice(0, 100), truncated: snapshot.lines.length > 100,
    ...(anchored ? { anchor: snapshot.anchor } : {}),
    ...(currency === undefined && amountMinor === undefined && !anchored ? {} : { filters: {
      ...(currency === undefined ? {} : { currency }), ...(amountMinor === undefined ? {} : { amountMinor }),
      ...(anchored ? { anchorEntryId, anchorLineNumber } : {}),
    } }) };
}

export async function exportEliminationLines(db, actor, filters) {
  return { schemaVersion: 1, ...await listEliminationLines(db, actor, filters) };
}

export async function previewElimination(db, actor, { groupId, period, lines } = {}) {
  validateGroupPeriod(actor, groupId, period);
  if (!Array.isArray(lines) || lines.length !== 2 || lines.some(line =>
    !validEliminationEntryId(line?.entryId) ||
    !Number.isInteger(line.lineNumber) || line.lineNumber < 1 || line.lineNumber > 2147483647 ||
    Object.keys(line).some(key => !['entryId', 'lineNumber'].includes(key)))) {
    fail(400, 'Informe duas linhas do razão pelos identificadores da consulta.', 'INVALID_ELIMINATION_SELECTION');
  }
  const snapshot = await findEliminationLines(db, actor, groupId, period, { lines });
  const [first, second] = snapshot.lines;
  if (!first || !second || first.companyId === second.companyId || first.currency !== second.currency ||
      first.debitMinor !== second.creditMinor || first.creditMinor !== second.debitMinor) {
    fail(422, 'Selecione linhas disponíveis de empresas distintas, com a mesma moeda e valores exatos em sentidos opostos.', 'ELIMINATION_LINES_INCOMPATIBLE');
  }
  const adjustments = snapshot.lines.map(line => ({
    companyId: line.companyId, groupAccount: line.groupAccount,
    debitMinor: line.creditMinor, creditMinor: line.debitMinor,
  }));
  return { group: snapshot.group, period, currency: first.currency, amountMinor: first.debitMinor === '0' ? first.creditMinor : first.debitMinor,
    eligible: true, lines: snapshot.lines, adjustments };
}
