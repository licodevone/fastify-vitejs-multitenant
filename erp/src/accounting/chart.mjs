import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const accountTypes = new Set(['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE']);
const readableRoles = new Set(['controller', 'accounting_manager']);
const codePattern = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const accountColumns = 'code, name, type, parent_code AS "parentCode", postable, active, system, version';
const pageSize = 100;
const currentSalesRules = `SELECT DISTINCT ON (branch_id, currency) id, branch_id, currency, revenue_account, return_account, collection_account, refund_account
  FROM erp_sales_revenue_rule WHERE company_id = $1 AND status = 'APPROVED'
  ORDER BY branch_id, currency, sequence DESC`;

function requireRead(actor) {
  if (!readableRoles.has(actor.role)) fail(403, 'Perfil sem acesso ao plano de contas.', 'ACCOUNTING_ACCESS_DENIED');
}

async function lockCompany(client, actor) {
  if (actor.role !== 'accounting_manager') {
    fail(403, 'Somente a gestão contábil pode alterar o plano de contas.', 'ACCOUNTING_ACCESS_DENIED');
  }
  const company = await client.query('SELECT id FROM erp_company WHERE id = $1 FOR NO KEY UPDATE', [actor.companyId]);
  if (!company.rowCount) fail(404, 'Empresa não encontrada.', 'COMPANY_NOT_FOUND');
}

function parseCode(value) {
  if (typeof value !== 'string' || !codePattern.test(value.trim())) {
    fail(400, 'Use até 40 caracteres no código da conta, com letras maiúsculas, números, ponto, hífen ou sublinhado.', 'INVALID_ACCOUNT_CODE');
  }
  return value.trim();
}

function parseText(value, field, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max) fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_ACCOUNT');
  return normalized;
}

function flag(value) {
  if (typeof value !== 'boolean') fail(400, 'Informe valores booleanos para os indicadores da conta.', 'INVALID_ACCOUNT');
  return value;
}

async function checkParent(client, companyId, account) {
  if (account.parentCode === null) return;
  const { rows: [parent] } = await client.query(
    'SELECT type, postable, active FROM erp_chart_account WHERE company_id = $1 AND code = $2', [companyId, account.parentCode],
  );
  if (!parent || parent.type !== account.type || parent.postable || (account.active && !parent.active)) {
    fail(409, 'A conta superior deve ser sintética e do mesmo tipo. Uma conta ativa exige uma conta superior ativa.', 'INVALID_ACCOUNT_PARENT');
  }
  const loop = await client.query(
    `WITH RECURSIVE ancestors(code, parent_code) AS (
       SELECT code, parent_code FROM erp_chart_account WHERE company_id = $1 AND code = $2
       UNION
       SELECT entry.code, entry.parent_code FROM erp_chart_account entry
       JOIN ancestors ON entry.code = ancestors.parent_code WHERE entry.company_id = $1
     )
     SELECT 1 FROM ancestors WHERE code = $3`, [companyId, account.parentCode, account.code],
  );
  if (loop.rowCount) fail(409, 'A hierarquia da conta não pode conter ciclos.', 'ACCOUNT_HIERARCHY_CYCLE');
}

async function recordRevision(client, actor, account, reason) {
  await client.query(
    `INSERT INTO erp_chart_account_revision (company_id, code, version, actor_id, reason, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [actor.companyId, account.code, account.version, actor.id, reason, account],
  );
  return account;
}

async function readChartPage(db, actor, { cursor = null, code, subtreeCode, type, active, postable, asOf } = {}) {
  requireRead(actor);
  const filters = { cursor: cursor === null ? null : parseCode(cursor) };
  if (code !== undefined) filters.code = parseCode(code);
  if (subtreeCode !== undefined) filters.subtreeCode = parseCode(subtreeCode);
  if (asOf !== undefined) {
    if (!isBusinessDate(asOf)) fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_ACCOUNT_CHART_CUTOFF');
    filters.asOf = asOf;
  }
  if (type !== undefined) {
    if (!accountTypes.has(type)) fail(400, 'Selecione um tipo válido de conta.', 'INVALID_ACCOUNT_TYPE');
    filters.type = type;
  }
  for (const [key, value] of Object.entries({ active, postable })) {
    if (value === undefined) continue;
    filters[key] = value === 'true' ? true : value === 'false' ? false : flag(value);
  }
  const accountSource = asOf === undefined
    ? 'SELECT code, name, type, parent_code, postable, active, system, version FROM erp_chart_account WHERE company_id = $1'
    : `SELECT DISTINCT ON (code) code, snapshot->>'name' AS name, snapshot->>'type' AS type,
        snapshot->>'parentCode' AS parent_code, (snapshot->>'postable')::boolean AS postable,
        (snapshot->>'active')::boolean AS active, (snapshot->>'system')::boolean AS system, version
      FROM erp_chart_account_revision WHERE company_id = $1
        AND occurred_at < (($9::date + 1)::timestamp AT TIME ZONE 'UTC')
      ORDER BY code, version DESC`;
  const { rows } = await db.query(
    `WITH RECURSIVE chart AS ${asOf === undefined ? 'NOT ' : ''}MATERIALIZED (${accountSource}), subtree(code) AS (
       SELECT code FROM chart WHERE code = $8
       UNION
       SELECT child.code FROM chart child
       JOIN subtree parent ON child.parent_code = parent.code
     )
     SELECT ${accountColumns} FROM chart
     WHERE ($2::text IS NULL OR code > $2)
       AND ($3::text IS NULL OR code = $3) AND ($4::text IS NULL OR type = $4)
       AND ($5::boolean IS NULL OR active = $5) AND ($6::boolean IS NULL OR postable = $6)
       AND ($8::text IS NULL OR code IN (SELECT code FROM subtree))
     ORDER BY code LIMIT $7`,
    [actor.companyId, filters.cursor, filters.code ?? null, filters.type ?? null, filters.active ?? null, filters.postable ?? null,
      pageSize + 1, filters.subtreeCode ?? null, ...(asOf === undefined ? [] : [asOf])],
  );
  return { filters, accounts: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? rows[pageSize - 1].code : null };
}

export async function listAccounts(db, actor, selection) {
  const { filters, accounts, nextCursor } = await readChartPage(db, actor, selection);
  return { accounts, nextCursor, ...(filters.asOf === undefined ? {} : { asOf: filters.asOf }) };
}

export async function exportChartAccounts(db, actor, selection) {
  return { schemaVersion: 1, ...await readChartPage(db, actor, selection) };
}

export async function listAccountHistory(db, actor, code, { beforeVersion = null } = {}) {
  requireRead(actor);
  if (beforeVersion !== null && (!Number.isInteger(beforeVersion) || beforeVersion < 1 || beforeVersion > 2_147_483_647)) {
    fail(400, 'Informe uma versão válida.', 'INVALID_ACCOUNT_VERSION');
  }
  const { rows } = await db.query(
    `SELECT version, actor_id AS "actorId", reason, snapshot, occurred_at AS "occurredAt"
     FROM erp_chart_account_revision WHERE company_id = $1 AND code = $2 AND ($3::integer IS NULL OR version < $3)
     ORDER BY version DESC LIMIT $4`, [actor.companyId, parseCode(code), beforeVersion, pageSize + 1],
  );
  if (!rows.length && beforeVersion === null) fail(404, 'Conta não encontrada.', 'ACCOUNT_NOT_FOUND');
  return { history: rows.slice(0, pageSize), nextVersion: rows.length > pageSize ? rows[pageSize - 1].version : null };
}

export async function readAccountSalesRuleUsage(db, actor, code) {
  requireRead(actor);
  const accountCode = parseCode(code);
  const { rows: [report] } = await db.query(`WITH current_rules AS (${currentSalesRules}), usage AS (
    SELECT id, branch_id, currency, revenue_account = $2 AS invoice, coalesce(return_account = $2, false) AS "return",
      coalesce(collection_account = $2, false) AS collection, coalesce(refund_account = $2, false) AS refund
    FROM current_rules WHERE $2 IN (revenue_account, return_account, collection_account, refund_account)
  )
  SELECT (SELECT count(*)::text FROM usage) AS total,
    (SELECT count(*)::text FROM usage WHERE branch_id = $3) AS "branchTotal",
    ARRAY(SELECT to_jsonb(detail) FROM (
      SELECT id, currency, invoice, "return", collection, refund FROM usage WHERE branch_id = $3 ORDER BY currency LIMIT $4
    ) detail ORDER BY currency) AS rules
  FROM erp_chart_account WHERE company_id = $1 AND code = $2`,
  [actor.companyId, accountCode, actor.branchId ?? null, pageSize]);
  if (!report) fail(404, 'Conta não encontrada.', 'ACCOUNT_NOT_FOUND');
  return { schemaVersion: 1, accountCode, ...report, truncated: BigInt(report.branchTotal) > BigInt(report.rules.length) };
}

export async function createAccount(client, actor, input) {
  await lockCompany(client, actor);
  const code = parseCode(input.code);
  const name = parseText(input.name, 'o nome da conta', 120);
  const reason = parseText(input.reason, 'a justificativa', 400);
  const { type } = input;
  if (!accountTypes.has(type)) fail(400, 'Informe um tipo de conta válido.', 'INVALID_ACCOUNT_TYPE');
  const parentCode = input.parentCode == null ? null : parseCode(input.parentCode);
  const postable = flag(input.postable);
  if (parentCode === code) fail(409, 'A hierarquia da conta não pode conter ciclos.', 'ACCOUNT_HIERARCHY_CYCLE');
  await checkParent(client, actor.companyId, { code, parentCode, type, active: true });
  const { rows: [account] } = await client.query(
    `INSERT INTO erp_chart_account (company_id, code, name, type, parent_code, postable)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING ${accountColumns}`,
    [actor.companyId, code, name, type, parentCode, postable],
  );
  if (!account) fail(409, 'A empresa já possui uma conta com esse código.', 'DUPLICATE_ACCOUNT');
  return recordRevision(client, actor, account, reason);
}

export async function reviseAccount(client, actor, code, input) {
  await lockCompany(client, actor);
  code = parseCode(code);
  if (Object.hasOwn(input, 'code') || Object.hasOwn(input, 'type')) {
    fail(400, 'Código e tipo são definidos na criação da conta.', 'IMMUTABLE_ACCOUNT_FIELDS');
  }
  const reason = parseText(input.reason, 'a justificativa', 400);
  const { rows: [previous] } = await client.query(
    `SELECT ${accountColumns} FROM erp_chart_account WHERE company_id = $1 AND code = $2 FOR NO KEY UPDATE`, [actor.companyId, code],
  );
  if (!previous) fail(404, 'Conta não encontrada.', 'ACCOUNT_NOT_FOUND');
  if (input.version !== previous.version) fail(409, 'A conta foi alterada. Consulte a versão atual.', 'STALE_ACCOUNT_VERSION');
  const account = { ...previous,
    name: Object.hasOwn(input, 'name') ? parseText(input.name, 'o nome da conta', 120) : previous.name,
    parentCode: Object.hasOwn(input, 'parentCode') ? (input.parentCode === null ? null : parseCode(input.parentCode)) : previous.parentCode,
    active: Object.hasOwn(input, 'active') ? flag(input.active) : previous.active,
    postable: Object.hasOwn(input, 'postable') ? flag(input.postable) : previous.postable,
  };
  if (account.system && (!account.active || !account.postable)) {
    fail(409, 'A conta de integração precisa receber lançamentos automáticos.', 'SYSTEM_ACCOUNT_REQUIRED');
  }
  if (['REVENUE', 'ASSET'].includes(account.type) && (!account.active || !account.postable) && previous.active && previous.postable) {
    const usage = await client.query(`SELECT 1 FROM (${currentSalesRules}) current_rules
      WHERE $2 IN (revenue_account, return_account, collection_account, refund_account) LIMIT 1`, [actor.companyId, code]);
    if (usage.rowCount) {
      fail(409, 'Substitua as regras de venda vigentes que usam a conta antes de bloquear lançamentos.', 'ACCOUNT_IN_ACTIVE_SALES_RULE');
    }
    if (account.type === 'ASSET') {
      const payments = await client.query(`SELECT 1 FROM (
        SELECT DISTINCT ON (branch_id, currency) credit_account FROM erp_purchase_payment_rule
        WHERE company_id = $1 AND status = 'APPROVED' ORDER BY branch_id, currency, sequence DESC
      ) current WHERE credit_account = $2 LIMIT 1`, [actor.companyId, code]);
      if (payments.rowCount) {
        fail(409, 'Substitua as regras de pagamento vigentes que usam a conta antes de bloquear lançamentos.', 'ACCOUNT_IN_ACTIVE_PURCHASE_PAYMENT_RULE');
      }
    }
  }
  await checkParent(client, actor.companyId, account);
  const children = await client.query(
    `SELECT 1 FROM erp_chart_account WHERE company_id = $1 AND parent_code = $2
       AND ($3::boolean OR (NOT $4::boolean AND active)) LIMIT 1`,
    [actor.companyId, code, account.postable, account.active],
  );
  if (children.rowCount) {
    fail(409, 'Revise as contas subordinadas antes de alterar a disponibilidade ou o tipo de uso.', 'ACCOUNT_HAS_CHILDREN');
  }
  const { rows: [revised] } = await client.query(
    `UPDATE erp_chart_account SET name = $3, parent_code = $4, active = $5, postable = $6, version = version + 1
     WHERE company_id = $1 AND code = $2 RETURNING ${accountColumns}`,
    [actor.companyId, code, account.name, account.parentCode, account.active, account.postable],
  );
  return recordRevision(client, actor, revised, reason);
}

// Call within the posting transaction, before inserting ledger lines.
export async function validatePostingAccounts(client, actor, lines) {
  const codes = [...new Set(lines.map(line => {
    const code = parseCode(line.account);
    if (code !== line.account) fail(409, 'O lançamento contém código de conta fora do padrão.', 'UNAVAILABLE_POSTING_ACCOUNT');
    return code;
  }))];
  if (codes.length === 0) return;
  const { rows } = await client.query(
    `SELECT code, active, postable FROM erp_chart_account WHERE company_id = $1 AND code = ANY($2::text[])
     ORDER BY code FOR SHARE`, [actor.companyId, codes],
  );
  const allowed = new Set(rows.filter(row => row.active && row.postable).map(row => row.code));
  const blocked = codes.filter(code => !allowed.has(code));
  if (blocked.length) {
    fail(409, `Contas indisponíveis para lançamento: ${blocked.join(', ')}.`, 'UNAVAILABLE_POSTING_ACCOUNT');
  }
}
