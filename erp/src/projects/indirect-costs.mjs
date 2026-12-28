import { randomUUID } from 'node:crypto';
import { lockBranchLedger, postJournalDelta } from '../accounting/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const month = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const pageSize = 100;
const statuses = ['PENDING', 'APPROVED', 'REJECTED'];
const columns = `id, project_id AS "projectId", to_char(period, 'YYYY-MM') AS period, currency,
  amount_minor::text AS "amountMinor", evidence_reference AS "evidenceReference", reason, status,
  created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const projectScope = 'company_id = $1 AND branch_id = $2 AND project_id = $3';
const postingScope = `${projectScope} AND cost_id = $4`;
const postingColumns = `id, cost_id AS "costId", debit_account AS "debitAccount", credit_account AS "creditAccount", status,
  reason, created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt",
  review_reason AS "reviewReason", effective_at AS "effectiveAt", posted_entry_id::text AS "postedEntryId"`;

function scope(actor, projectId, roles = ['project_manager', 'controller']) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos custos indiretos do projeto.', 'PROJECT_INDIRECT_COST_ACCESS_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

function periodStart(value) {
  if (typeof value !== 'string' || !month.test(value)) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'PROJECT_INDIRECT_COST_INVALID_PERIOD');
  }
  return `${value}-01`;
}

function requiredText(value, label, limit) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > limit || normalized.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'PROJECT_INDIRECT_COST_INVALID_INPUT');
  }
  return normalized;
}

async function requireProject(db, keys) {
  const { rowCount } = await db.query('SELECT 1 FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3', keys);
  if (!rowCount) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
}

async function readProjectIndirectCosts(db, actor, projectId, { period, toPeriod, status, limit, cursor, asOf } = {}) {
  const keys = scope(actor, projectId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'PROJECT_INDIRECT_COST_INVALID_CUTOFF');
  }
  const fromDate = period === undefined ? null : periodStart(period);
  const toDate = toPeriod === undefined ? fromDate : periodStart(toPeriod);
  if (fromDate && toDate && fromDate > toDate) {
    fail(400, 'A competência final deve ser igual ou posterior à inicial.', 'PROJECT_INDIRECT_COST_INVALID_PERIOD');
  }
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação válida para consultar os custos indiretos.', 'PROJECT_INDIRECT_COST_INVALID_STATUS');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 custos indiretos.', 'PROJECT_INDIRECT_COST_INVALID_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de custo indireto deste projeto.', 'PROJECT_INDIRECT_COST_INVALID_CURSOR');
  }
  await requireProject(db, keys);
  const paged = limit !== undefined || cursor !== undefined;
  const { rows: [result] } = await db.query(`WITH boundary AS (
      SELECT (($10::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
    ), scoped AS NOT MATERIALIZED (
      SELECT id, project_id, period, currency, amount_minor, evidence_reference, reason, created_by, created_at,
        CASE WHEN review.visible THEN status ELSE 'PENDING' END AS status,
        CASE WHEN review.visible THEN reviewed_by END AS reviewed_by,
        CASE WHEN review.visible THEN reviewed_at END AS reviewed_at,
        CASE WHEN review.visible THEN review_reason END AS review_reason
      FROM erp_project_indirect_cost CROSS JOIN boundary
      CROSS JOIN LATERAL (SELECT end_at IS NULL OR reviewed_at < end_at AS visible) review
      WHERE ${projectScope} AND (end_at IS NULL OR created_at < end_at)
        AND ($4::date IS NULL OR period >= $4)
        AND ($5::date IS NULL OR period <= $5)
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM scoped WHERE ($6::text IS NULL OR status = $6)
    ), anchor AS (
      SELECT period, created_at, id FROM erp_project_indirect_cost CROSS JOIN boundary
      WHERE ${projectScope} AND id = $8::uuid
        AND (end_at IS NULL OR EXISTS (SELECT 1 FROM filtered WHERE filtered.id = $8))
    ), page AS (
      SELECT ${columns} FROM filtered WHERE $8::uuid IS NULL OR (filtered.period, created_at, id) < (SELECT period, created_at, id FROM anchor)
      ORDER BY filtered.period DESC, created_at DESC, id DESC LIMIT $7
    ), totals AS (
      SELECT currency, sum(amount_minor)::text AS "amountMinor" FROM scoped WHERE status = 'APPROVED' GROUP BY currency
    )
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY period DESC, "createdAt" DESC, id DESC) FROM page), '[]') AS costs,
      coalesce((SELECT jsonb_agg(to_jsonb(totals) ORDER BY currency) FROM totals), '[]') AS "approvedTotals",
      ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total`,
  [...keys, fromDate, toDate, status ?? null, size + 1, cursor ?? null, paged, asOf ?? null]);
  if (!result.cursorFound) fail(400, 'Informe um cursor de custo indireto deste projeto.', 'PROJECT_INDIRECT_COST_INVALID_CURSOR');
  const costs = result.costs.slice(0, size);
  const truncated = result.costs.length > size;
  return { size, report: { costs, approvedTotals: result.approvedTotals, truncated,
    ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { total: result.total, nextCursor: truncated ? costs.at(-1).id : null } : {}) } };
}

export async function listProjectIndirectCosts(db, actor, projectId, selection) {
  return (await readProjectIndirectCosts(db, actor, projectId, selection)).report;
}

export async function exportProjectIndirectCosts(db, actor, projectId, { period, toPeriod, status, limit, cursor, asOf } = {}) {
  const { size, report } = await readProjectIndirectCosts(db, actor, projectId, { period, toPeriod, status, limit, cursor, asOf });
  const filters = { period: period ?? null, status: status ?? null, limit: size };
  if (toPeriod !== undefined) filters.toPeriod = toPeriod;
  if (asOf !== undefined) filters.asOf = asOf;
  if (cursor !== undefined) filters.cursor = cursor.toLowerCase();
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), ...report,
    filters };
}

async function readCost(db, keys, costId) {
  if (typeof costId !== 'string' || !uuid.test(costId)) {
    fail(404, 'Custo indireto não encontrado neste projeto.', 'PROJECT_INDIRECT_COST_NOT_FOUND');
  }
  const { rows: [cost] } = await db.query(`SELECT ${columns} FROM erp_project_indirect_cost
    WHERE ${projectScope} AND id = $4`, [...keys, costId]);
  if (!cost) fail(404, 'Custo indireto não encontrado neste projeto.', 'PROJECT_INDIRECT_COST_NOT_FOUND');
  return cost;
}

async function preparePosting(db, keys, cost, { debitAccount, creditAccount }, lock = false) {
  if (typeof debitAccount !== 'string' || typeof creditAccount !== 'string' || debitAccount === creditAccount
    || debitAccount !== debitAccount.trim() || creditAccount !== creditAccount.trim()
    || !accountCode.test(debitAccount) || !accountCode.test(creditAccount)) {
    fail(400, 'Informe códigos distintos para as contas de débito e crédito.', 'PROJECT_INDIRECT_COST_INVALID_POSTING_ACCOUNTS');
  }
  if (cost.status !== 'APPROVED') {
    fail(409, 'A contabilização exige um custo indireto aprovado.', 'PROJECT_INDIRECT_COST_NOT_APPROVED');
  }
  const { rows: [accountingPeriod] } = await db.query(`SELECT period.status, period.period::timestamp AT TIME ZONE policy.time_zone AS effective
    FROM erp_accounting_period period JOIN erp_accounting_policy policy USING (company_id)
    WHERE period.company_id = $1 AND period.period = $2 ${lock ? 'FOR SHARE OF period, policy' : ''}`, [keys[0], `${cost.period}-01`]);
  if (accountingPeriod?.status !== 'OPEN') {
    fail(409, 'A competência do custo deve existir e estar aberta.', 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN');
  }
  const { rows: accounts } = await db.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable
    ORDER BY code ${lock ? 'FOR SHARE' : ''}`, [keys[0], [debitAccount, creditAccount]]);
  const types = new Map(accounts.map(({ code, type }) => [code, type]));
  if (types.get(debitAccount) !== 'EXPENSE' || types.get(creditAccount) !== 'LIABILITY') {
    fail(409, 'Use uma conta de despesa para o débito e uma conta de passivo para o crédito, ambas ativas e postáveis.',
      'PROJECT_INDIRECT_COST_POSTING_ACCOUNTS_UNAVAILABLE');
  }
  return { effectiveAt: accountingPeriod.effective.toISOString(), lines: [
      { account: debitAccount, debitMinor: cost.amountMinor, creditMinor: '0' },
      { account: creditAccount, debitMinor: '0', creditMinor: cost.amountMinor },
    ] };
}

export async function previewProjectIndirectCostPosting(db, actor, projectId, costId, input = {}) {
  const keys = scope(actor, projectId, ['controller']);
  const cost = await readCost(db, keys, costId);
  const { lines } = await preparePosting(db, keys, cost, input);
  const blockers = BigInt(cost.amountMinor) > BigInt(Number.MAX_SAFE_INTEGER) ? ['LEDGER_AMOUNT_OUT_OF_RANGE'] : [];
  return { schemaVersion: 1, mode: 'SCENARIO', status: blockers.length ? 'BLOCKED' : 'READY',
    cost, period: cost.period, currency: cost.currency, amountMinor: cost.amountMinor, blockers, lines };
}

function requireLedgerAmount(cost) {
  if (BigInt(cost.amountMinor) > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(409, 'O valor excede o limite por partida do razão.', 'PROJECT_INDIRECT_COST_LEDGER_AMOUNT_OUT_OF_RANGE');
  }
}

export async function listProjectIndirectCostPostings(db, actor, projectId, costId) {
  const keys = scope(actor, projectId);
  await readCost(db, keys, costId);
  const { rows } = await db.query(`SELECT ${postingColumns} FROM erp_project_indirect_cost_posting
    WHERE ${postingScope} ORDER BY created_at DESC, id DESC LIMIT $5`, [...keys, costId, pageSize + 1]);
  return { postings: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createProjectIndirectCostPosting(client, actor, projectId, costId, { debitAccount, creditAccount, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  const justification = requiredText(reason, 'a justificativa da proposta', 400);
  const cost = await readCost(client, keys, costId);
  await preparePosting(client, keys, cost, { debitAccount, creditAccount });
  requireLedgerAmount(cost);
  const { rows: [posting] } = await client.query(`INSERT INTO erp_project_indirect_cost_posting
    (company_id, branch_id, project_id, cost_id, id, debit_account, credit_account, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${postingColumns}`,
  [...keys, costId, randomUUID(), debitAccount, creditAccount, justification, actor.id]);
  if (!posting) fail(409, 'Já existe proposta pendente ou efetivada para este custo.', 'PROJECT_INDIRECT_COST_POSTING_CONFLICT');
  return posting;
}

export async function reviewProjectIndirectCostPosting(client, actor, projectId, costId, postingId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof postingId !== 'string' || !uuid.test(postingId) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a proposta e a decisão de revisão.', 'PROJECT_INDIRECT_COST_INVALID_POSTING_REVIEW');
  }
  const justification = requiredText(reason, 'a justificativa da revisão contábil', 400);
  const cost = await readCost(client, keys, costId);
  const postingKeys = [...keys, costId, postingId];
  const { rows: [posting] } = await client.query(`SELECT ${postingColumns} FROM erp_project_indirect_cost_posting
    WHERE ${postingScope} AND id = $5 FOR UPDATE`, postingKeys);
  if (!posting) fail(404, 'Proposta contábil não encontrada para este custo.', 'PROJECT_INDIRECT_COST_POSTING_NOT_FOUND');
  if (posting.createdBy === actor.id) fail(403, 'A proposta contábil exige revisão independente.', 'PROJECT_INDIRECT_COST_POSTING_SEGREGATION');
  if (posting.status !== 'PENDING') fail(409, 'A proposta já recebeu decisão.', 'PROJECT_INDIRECT_COST_POSTING_ALREADY_REVIEWED');
  let effectiveAt = null;
  let entryId = null;
  if (decision === 'approve') {
    requireLedgerAmount(cost);
    await lockBranchLedger(client, actor);
    const prepared = await preparePosting(client, keys, cost, posting, true);
    effectiveAt = prepared.effectiveAt;
    const lines = prepared.lines.map(line => ({ ...line, debitMinor: Number(line.debitMinor), creditMinor: Number(line.creditMinor) }));
    await postJournalDelta(client, actor, { module: 'project_indirect_cost', documentId: posting.id, entries: [{
      id: posting.id, sourceType: 'project_indirect_cost', sourceId: cost.evidenceReference,
      currency: cost.currency, occurredAt: effectiveAt, lines,
    }] });
    const { rows: [entry] } = await client.query(`SELECT id FROM erp_ledger_entry WHERE company_id = $1 AND branch_id = $2
      AND module = 'project_indirect_cost' AND document_id = $3 AND source_entry_id = $3::text`, [...keys.slice(0, 2), posting.id]);
    entryId = entry.id;
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_project_indirect_cost_posting SET
    status = $6, reviewed_by = $7, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $8,
    effective_at = $9, posted_entry_id = $10 WHERE ${postingScope} AND id = $5 RETURNING ${postingColumns}`,
  [...postingKeys, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification, effectiveAt, entryId]);
  return reviewed;
}

export async function createProjectIndirectCost(client, actor, projectId, { period, currency, amountMinor, evidenceReference, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const date = periodStart(period);
  const code = typeof currency === 'string' ? currency.trim() : '';
  if (!/^[A-Za-z]{3}$/.test(code)) fail(400, 'Informe a moeda com três letras.', 'PROJECT_INDIRECT_COST_INVALID_CURRENCY');
  const amount = Number.isSafeInteger(amountMinor) ? String(amountMinor) : amountMinor;
  if (typeof amount !== 'string' || !/^[1-9]\d{0,25}$/.test(amount)) {
    fail(400, 'Informe um valor inteiro e positivo em unidades monetárias mínimas.', 'PROJECT_INDIRECT_COST_INVALID_AMOUNT');
  }
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 120);
  const justification = requiredText(reason, 'a justificativa', 400);
  await requireProject(client, keys);
  const { rows: [cost] } = await client.query(`INSERT INTO erp_project_indirect_cost
    (id, company_id, branch_id, project_id, period, currency, amount_minor, evidence_reference, reason, created_by)
    VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), date, code.toUpperCase(), amount, evidence, justification, actor.id]);
  if (!cost) fail(409, 'A evidência já tem um custo pendente ou aprovado neste projeto.', 'PROJECT_INDIRECT_COST_CONFLICT');
  return cost;
}

export async function reviewProjectIndirectCost(client, actor, projectId, costId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof costId !== 'string' || !uuid.test(costId)) fail(404, 'Custo indireto não encontrado neste projeto.', 'PROJECT_INDIRECT_COST_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'PROJECT_INDIRECT_COST_INVALID_DECISION');
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const { rows: [cost] } = await client.query(`SELECT ${columns} FROM erp_project_indirect_cost
    WHERE ${projectScope} AND id = $4 FOR UPDATE`, [...keys, costId]);
  if (!cost) fail(404, 'Custo indireto não encontrado neste projeto.', 'PROJECT_INDIRECT_COST_NOT_FOUND');
  if (cost.createdBy === actor.id) fail(403, 'A revisão exige pessoa distinta de quem registrou o custo.', 'PROJECT_INDIRECT_COST_SEGREGATION');
  if (cost.status !== 'PENDING') fail(409, 'O custo indireto já recebeu uma decisão.', 'PROJECT_INDIRECT_COST_ALREADY_REVIEWED');
  const { rows: [reviewed] } = await client.query(`UPDATE erp_project_indirect_cost SET status = $5, reviewed_by = $6,
    reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $7 WHERE ${projectScope} AND id = $4 RETURNING ${columns}`,
  [...keys, costId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return reviewed;
}
