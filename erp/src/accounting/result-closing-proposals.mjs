import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fail } from '../platform/errors.mjs';
import { previewResultClosing } from './index.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const scopeSql = 'company_id = $1 AND branch_id = $2';
const pageSize = 100;
const columns = `id, to_char(period, 'YYYY-MM') AS period, equity_account AS "equityAccount",
  snapshot, status, created_by AS "createdBy", created_at AS "createdAt", reason,
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às propostas de encerramento.', 'RESULT_CLOSING_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function dateFor(period) {
  if (typeof period !== 'string' || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  return `${period}-01`;
}

function requiredReason(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_RESULT_CLOSING_PROPOSAL_REASON');
  }
  return reason.trim();
}

async function requireOpenPeriod(client, companyId, date) {
  const { rows: [period] } = await client.query(`SELECT status FROM erp_accounting_period
    WHERE company_id = $1 AND period = $2 FOR SHARE`, [companyId, date]);
  if (period?.status !== 'OPEN') {
    fail(409, 'A competência deve estar cadastrada e aberta.', 'RESULT_CLOSING_PERIOD_NOT_OPEN');
  }
}

export async function listResultClosingProposals(db, actor, { period } = {}) {
  const keys = scope(actor, ['controller', 'accounting_manager']);
  const date = period === undefined ? null : dateFor(period);
  const { rows } = await db.query(`SELECT ${columns} FROM erp_result_closing_proposal
    WHERE ${scopeSql} AND ($3::date IS NULL OR period = $3)
    ORDER BY period DESC, created_at DESC, id DESC LIMIT $4`, [...keys, date, pageSize + 1]);
  return { proposals: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createResultClosingProposal(client, actor, { period, equityAccount, reason } = {}) {
  const keys = scope(actor, ['controller']);
  const date = dateFor(period);
  if (typeof equityAccount !== 'string' || !accountCode.test(equityAccount)) {
    fail(400, 'Informe a conta patrimonial da contrapartida.', 'INVALID_RESULT_CLOSING_ACCOUNT');
  }
  const note = requiredReason(reason);
  await requireOpenPeriod(client, actor.companyId, date);
  const snapshot = await previewResultClosing(client, actor, { period, equityAccount });
  if (snapshot.unclassifiedAccounts.some(row => row.closingMinor !== '0')) {
    fail(409, 'Classifique as contas com saldo antes de propor o encerramento.', 'RESULT_CLOSING_UNCLASSIFIED_ACCOUNTS');
  }
  if (!snapshot.currencies.length) {
    fail(409, 'A competência não tem saldos de resultado para encerrar.', 'RESULT_CLOSING_EMPTY');
  }
  const { rows: [proposal] } = await client.query(`INSERT INTO erp_result_closing_proposal
    (company_id, branch_id, period, id, equity_account, snapshot, created_by, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, date, randomUUID(), equityAccount, snapshot, actor.id, note]);
  if (!proposal) fail(409, 'Já há uma proposta pendente nesta competência e filial.', 'RESULT_CLOSING_PROPOSAL_CONFLICT');
  return proposal;
}

export async function reviewResultClosingProposal(client, actor, id, { decision, reason } = {}) {
  const keys = scope(actor, ['accounting_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe uma decisão válida.', 'INVALID_RESULT_CLOSING_PROPOSAL_DECISION');
  }
  const note = requiredReason(reason);
  const filters = [...keys, id];
  const { rows: [proposal] } = await client.query(`SELECT ${columns} FROM erp_result_closing_proposal
    WHERE ${scopeSql} AND id = $3 FOR UPDATE`, filters);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  if (proposal.createdBy === actor.id) fail(403, 'A proposta exige revisão independente.', 'RESULT_CLOSING_PROPOSAL_SEGREGATION');
  if (proposal.status !== 'PENDING') fail(409, 'A proposta já recebeu revisão.', 'RESULT_CLOSING_PROPOSAL_REVIEWED');
  if (decision === 'approve') {
    await requireOpenPeriod(client, actor.companyId, dateFor(proposal.period));
    const current = await previewResultClosing(client, actor, { period: proposal.period, equityAccount: proposal.equityAccount })
      .catch(error => {
        if (error.code !== 'INVALID_RESULT_CLOSING_ACCOUNT') throw error;
        return null;
      });
    if (!isDeepStrictEqual(current, proposal.snapshot)) {
      fail(409, 'Os saldos ou a classificação mudaram desde a proposta. Registre uma nova proposta.', 'RESULT_CLOSING_PROPOSAL_STALE');
    }
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_result_closing_proposal SET status = $4,
    reviewed_by = $5, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $6
    WHERE ${scopeSql} AND id = $3 RETURNING ${columns}`,
  [...filters, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, note]);
  return reviewed;
}
