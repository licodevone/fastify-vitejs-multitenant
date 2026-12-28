import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { authorizedGroups, previewElimination, validateGroup, validateGroupPeriod } from './index.mjs';

const listLimit = 100;
const reconciliationStatuses = new Set(['DRAFT', 'APPROVED', 'REJECTED']);
const effectiveStatus = "coalesce(decision.status, 'DRAFT')";
const idFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const recordFields = `
  record.id, record.group_id AS "groupId", to_char(record.period, 'YYYY-MM') AS period,
  ${effectiveStatus} AS status, record.snapshot, record.evidence, record.reason,
  record.created_by AS "createdBy", record.created_at AS "createdAt",
  CASE WHEN decision.reconciliation_id IS NOT NULL
       THEN jsonb_build_object('reason', decision.reason, 'actorId', decision.actor_id, 'at', decision.decided_at)
  END AS decision
`;
const fromRecords = `
  FROM erp_intercompany_reconciliation record
  LEFT JOIN erp_intercompany_reconciliation_decision decision ON decision.reconciliation_id = record.id
`;

const groupScope = (actor, groupId) => [actor.companyId, actor.branchId, actor.id, groupId];
const lineKey = ({ entryId, lineNumber }) => ({ entryId, lineNumber });

function requireRecordId(id) {
  if (typeof id !== 'string' || id.length !== 36 || !idFormat.test(id)) {
    fail(400, 'Informe o identificador da conciliação.', 'INVALID_RECONCILIATION_ID');
  }
}

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_INTERCOMPANY_RECONCILIATION_CUTOFF');
  }
}

function requireReason(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > 1000 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 1.000 caracteres.', 'INVALID_RECONCILIATION_REASON');
  }
  return reason;
}

function requireBilateralEvidence(evidence, lines) {
  if (!Array.isArray(evidence) || evidence.length !== 2 || evidence.some(item => {
    return typeof item?.reference !== 'string' || !item.reference.trim() ||
      item.reference.trim().length > 240 || item.reference.includes('\0');
  })) {
    fail(400, 'Informe uma referência de evidência de até 240 caracteres para cada linha.', 'INVALID_RECONCILIATION_EVIDENCE');
  }
  return lines.map(line => {
    const [match, duplicate] = evidence.filter(item => item.entryId === line.entryId && item.lineNumber === line.lineNumber);
    if (!match || duplicate) {
      fail(400, 'Vincule uma evidência a cada uma das duas linhas da conciliação.', 'INVALID_RECONCILIATION_EVIDENCE');
    }
    return { ...lineKey(line), companyId: line.companyId, reference: match.reference.trim() };
  });
}

async function lockGroupGrant(client, actor, groupId) {
  const { rowCount } = await client.query(`${authorizedGroups} AND groups.id = $4 FOR SHARE OF access`,
    groupScope(actor, groupId));
  if (!rowCount) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
}

async function getRecord(client, groupId, id) {
  const { rows: [record] } = await client.query(`
    SELECT ${recordFields}
    ${fromRecords}
    WHERE record.group_id = $1 AND record.id = $2
  `, [groupId, id]);
  return record;
}

async function readIntercompanyReconciliations(db, actor, {
  groupId, period, status, evidenceReference, recordId, currency, minAmountMinor, maxAmountMinor, asOf, minPendingHours, cursor, limit,
  decidedFrom, decidedTo,
} = {}) {
  validateGroupPeriod(actor, groupId, period);
  validateCutoff(asOf);
  const hasDecisionWindow = decidedFrom !== undefined || decidedTo !== undefined;
  if ((decidedFrom !== undefined && !isBusinessDate(decidedFrom)) || (decidedTo !== undefined && !isBusinessDate(decidedTo))
    || (decidedFrom && decidedTo && decidedFrom > decidedTo)) {
    fail(400, 'Informe um intervalo válido para a data UTC do parecer.', 'INVALID_INTERCOMPANY_RECONCILIATION_DECISION_RANGE');
  }
  if (status !== undefined && !reconciliationStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as conciliações.', 'INVALID_INTERCOMPANY_RECONCILIATION_STATUS');
  }
  if (evidenceReference !== undefined && (typeof evidenceReference !== 'string' || !evidenceReference.trim()
      || evidenceReference.trim().length > 240 || evidenceReference.includes('\0'))) {
    fail(400, 'Informe até 240 caracteres da referência da evidência.', 'INVALID_RECONCILIATION_EVIDENCE_SEARCH');
  }
  if (recordId !== undefined) requireRecordId(recordId);
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe uma moeda válida para consultar as conciliações.', 'INVALID_INTERCOMPANY_RECONCILIATION_CURRENCY');
  }
  const hasAmountRange = minAmountMinor !== undefined || maxAmountMinor !== undefined;
  const validAmount = value => value === undefined || (typeof value === 'string' && value === value.trim() && /^(0|[1-9][0-9]{0,18})$/.test(value));
  if ((hasAmountRange && currency === undefined) || !validAmount(minAmountMinor) || !validAmount(maxAmountMinor)
    || (minAmountMinor !== undefined && maxAmountMinor !== undefined && BigInt(minAmountMinor) > BigInt(maxAmountMinor))) {
    fail(400, 'Informe uma moeda e limites monetários inteiros em ordem crescente.', 'INVALID_INTERCOMPANY_RECONCILIATION_AMOUNT_RANGE');
  }
  const pendingHours = minPendingHours === undefined ? undefined : Number(minPendingHours);
  if (pendingHours !== undefined && (String(pendingHours) !== minPendingHours || !Number.isInteger(pendingHours)
      || pendingHours < 0 || pendingHours > 87600)) {
    fail(400, 'Informe de 0 a 87600 horas completas sem parecer.', 'INVALID_INTERCOMPANY_RECONCILIATION_PENDING_HOURS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !idFormat.test(cursor))) {
    fail(400, 'Informe um cursor válido para consultar as conciliações.', 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR');
  }
  const size = limit === undefined ? listLimit
    : typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > listLimit) {
    fail(400, 'Informe um limite entre 1 e 100 conciliações.', 'INVALID_INTERCOMPANY_RECONCILIATION_LIMIT');
  }
  const term = evidenceReference?.trim();
  const id = recordId?.toLowerCase();
  const anchorId = cursor?.toLowerCase();
  const paged = currency !== undefined || asOf !== undefined || pendingHours !== undefined || cursor !== undefined || limit !== undefined
    || hasDecisionWindow;
  const { rows } = await db.query(`
    WITH allowed AS (${authorizedGroups} AND groups.id = $4), cutoff AS (
      SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), filtered AS (
      SELECT ${recordFields}, valuation.amount AS captured_amount
      ${fromRecords}
        AND ($13::date IS NULL OR decision.decided_at < (SELECT ends_at FROM cutoff))
      JOIN allowed ON allowed.id = record.group_id
      CROSS JOIN cutoff
      CROSS JOIN LATERAL (SELECT CASE WHEN record.snapshot->>'amountMinor' ~ '^[0-9]{1,19}$'
        THEN (record.snapshot->>'amountMinor')::numeric END AS amount) valuation
      WHERE record.period = $5
        AND (ends_at IS NULL OR record.created_at < ends_at)
        AND ($6::text IS NULL OR ${effectiveStatus} = $6)
        AND ($8::text IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(record.evidence) AS proof
          WHERE strpos(lower(proof->>'reference'), lower($8)) > 0
        )) AND ($9::uuid IS NULL OR record.id = $9)
        AND ($10::text IS NULL OR record.snapshot->>'currency' = $10)
        AND ($14::numeric IS NULL OR valuation.amount >= $14) AND ($15::numeric IS NULL OR valuation.amount <= $15)
        AND ($16::int IS NULL OR (decision.reconciliation_id IS NULL
          AND record.created_at <= coalesce(ends_at - interval '1 microsecond', statement_timestamp()) - $16::int * interval '1 hour'))
        AND ($17::date IS NULL OR decision.decided_at >= ($17::date::timestamp AT TIME ZONE 'UTC'))
        AND ($18::date IS NULL OR decision.decided_at < (($18::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), anchor AS (
      SELECT record.created_at, record.id
      FROM erp_intercompany_reconciliation record JOIN allowed ON allowed.id = record.group_id CROSS JOIN cutoff
      WHERE record.period = $5 AND record.id = $11::uuid
        AND (ends_at IS NULL OR record.created_at < ends_at)
        AND (($17::date IS NULL AND $18::date IS NULL) OR EXISTS (SELECT 1 FROM filtered WHERE id = record.id))
    ), page AS (
      SELECT filtered.* FROM filtered
      WHERE $11::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC
      LIMIT $7
    ), values_for_summary AS (
      SELECT status, CASE WHEN snapshot->>'currency' ~ '^[A-Z]{3}$' THEN snapshot->>'currency' END AS currency,
        captured_amount AS amount
      FROM filtered WHERE $12::boolean
    ), groups AS (
      SELECT status, currency, count(*)::text AS count,
        CASE WHEN currency IS NOT NULL THEN sum(amount)::text END AS "totalAmountMinor",
        (count(*) - count(amount) FILTER (WHERE currency IS NOT NULL))::text AS "unavailableValueCount"
      FROM values_for_summary GROUP BY status, currency
    )
    SELECT page.*, ($11::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY status, currency NULLS LAST) AS summary
    FROM allowed LEFT JOIN page ON true
    ORDER BY page."createdAt" DESC, page.id DESC
  `, [...groupScope(actor, groupId), `${period}-01`, status ?? null, size + 1, term ?? null, id ?? null,
    currency ?? null, anchorId ?? null, paged, asOf ?? null, minAmountMinor ?? null, maxAmountMinor ?? null, pendingHours ?? null,
    decidedFrom ?? null, decidedTo ?? null]);
  if (!rows.length) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  const { cursorFound, summary } = rows[0];
  if (!cursorFound) fail(400, 'Informe um cursor do grupo e da competência consultados.', 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR');
  const records = rows[0].id ? rows.slice(0, size).map(({ cursorFound, summary, captured_amount, ...record }) => record) : [];
  const truncated = rows[0].id != null && rows.length > size;
  const filters = { period, status: status ?? null,
    ...(term === undefined ? {} : { evidenceReference: term }), ...(id === undefined ? {} : { recordId: id }),
    ...(currency === undefined ? {} : { currency }), ...(anchorId === undefined ? {} : { cursor: anchorId }),
    ...(minAmountMinor === undefined ? {} : { minAmountMinor }), ...(maxAmountMinor === undefined ? {} : { maxAmountMinor }),
    ...(pendingHours === undefined ? {} : { minPendingHours: pendingHours }),
    ...(decidedFrom === undefined ? {} : { decidedFrom }), ...(decidedTo === undefined ? {} : { decidedTo }),
    ...(asOf === undefined ? {} : { asOf }), ...(limit === undefined ? {} : { limit: size }) };
  return { filters, report: { records, truncated, ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { summary, nextCursor: truncated ? records.at(-1).id : null } : {}) } };
}

export async function listIntercompanyReconciliations(db, actor, selection) {
  return (await readIntercompanyReconciliations(db, actor, selection)).report;
}

export async function exportIntercompanyReconciliationRegistry(db, actor, selection) {
  const { filters, report } = await readIntercompanyReconciliations(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

async function readGrantedReconciliation(db, actor, { groupId, id, asOf } = {}) {
  validateGroup(actor, groupId);
  requireRecordId(id);
  validateCutoff(asOf);
  const { rows: [record] } = await db.query(`
    WITH allowed AS (${authorizedGroups} AND groups.id = $4), cutoff AS (
      SELECT (($6::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    )
    SELECT dossier.*
    FROM allowed
    LEFT JOIN LATERAL (
      SELECT ${recordFields}
      ${fromRecords}
        AND ($6::date IS NULL OR decision.decided_at < (SELECT ends_at FROM cutoff))
      CROSS JOIN cutoff
      WHERE record.group_id = allowed.id AND record.id = $5
        AND (ends_at IS NULL OR record.created_at < ends_at)
    ) dossier ON true
  `, [...groupScope(actor, groupId), id, asOf ?? null]);
  if (!record) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  if (!record.id) fail(404, 'Conciliação intercompanhia não encontrada.', 'RECONCILIATION_NOT_FOUND');
  return record;
}

export async function exportIntercompanyReconciliation(db, actor, selection) {
  const record = await readGrantedReconciliation(db, actor, selection);
  return { schemaVersion: 1, record, ...(selection.asOf === undefined ? {} : { asOf: selection.asOf }) };
}

export async function compareIntercompanyReconciliation(db, actor, selection = {}) {
  const record = await readGrantedReconciliation(db, actor, selection);
  const { detail } = selection;
  if (detail !== undefined && detail !== '1') {
    fail(400, 'Use detail=1 para listar as diferenças da comparação intercompanhia.', 'INVALID_RECONCILIATION_COMPARISON_DETAIL');
  }
  return { schemaVersion: 1, recordId: record.id, recordStatus: record.status, ...await compareSnapshot(db, actor, record, detail === '1') };
}

export async function createIntercompanyReconciliation(client, actor, { groupId, period, lines, evidence, reason } = {}) {
  if (actor?.role !== 'group_controller') {
    fail(403, 'Somente a controladoria de grupo pode registrar uma conciliação.', 'RECONCILIATION_CREATE_DENIED');
  }
  validateGroupPeriod(actor, groupId, period);
  const justification = requireReason(reason);
  await lockGroupGrant(client, actor, groupId);
  const snapshot = await previewElimination(client, actor, { groupId, period, lines });
  const references = requireBilateralEvidence(evidence, snapshot.lines);
  const id = randomUUID();
  await client.query(`
    INSERT INTO erp_intercompany_reconciliation (id, group_id, period, snapshot, evidence, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [id, groupId, `${period}-01`, snapshot, JSON.stringify(references), justification, actor.id]);

  const { rowCount } = await client.query(`
    INSERT INTO erp_intercompany_reconciliation_claim (group_id, reconciliation_id, entry_id, line_number)
    SELECT $1, $2, candidate.entry_id, candidate.line_number
    FROM unnest($3::bigint[], $4::integer[]) AS candidate(entry_id, line_number)
    ORDER BY candidate.entry_id, candidate.line_number
    ON CONFLICT DO NOTHING
  `, [groupId, id, snapshot.lines.map(line => line.entryId), snapshot.lines.map(line => line.lineNumber)]);
  if (rowCount !== snapshot.lines.length) {
    fail(409, 'Uma das linhas já faz parte de uma conciliação em revisão ou aprovada.', 'RECONCILIATION_LINE_CLAIMED');
  }
  return getRecord(client, groupId, id);
}

function snapshotDifferences(recorded, current) {
  const differences = [];
  function addDifference(scope, field, before, after) {
    if (before !== after) differences.push({ ...scope, field, recorded: before ?? null, current: after ?? null });
  }
  const preview = { scope: 'PREVIEW' };
  addDifference(preview, 'groupName', recorded.group?.name, current.group.name);
  for (const field of ['currency', 'amountMinor']) {
    addDifference(preview, field, recorded[field], current[field]);
  }
  for (const line of current.lines) {
    const key = lineKey(line);
    const previous = recorded.lines.find(candidate => candidate.entryId === key.entryId && candidate.lineNumber === key.lineNumber);
    const source = { scope: 'LINE', ...key };
    for (const field of ['companyId', 'companyName', 'branchId', 'account', 'groupAccount', 'currency', 'sourceReference', 'debitMinor', 'creditMinor']) {
      addDifference(source, field, previous?.[field], line[field]);
    }
  }
  return differences;
}

async function compareSnapshot(client, actor, record, detail = false) {
  const { groupId, period, snapshot } = record;
  const lines = Array.isArray(snapshot.lines) ? snapshot.lines.map(line => lineKey(line ?? {})) : [];
  let current;
  try {
    current = await previewElimination(client, actor, { groupId, period, lines });
  } catch (error) {
    if (!['ELIMINATION_LINES_INCOMPATIBLE', 'INVALID_ELIMINATION_SELECTION'].includes(error.code)) throw error;
    return { comparisonStatus: 'UNAVAILABLE', recorded: snapshot, current: null,
      ...(detail ? { differences: null, unavailableReason: error.code } : {}) };
  }
  return { comparisonStatus: isDeepStrictEqual(current, snapshot) ? 'MATCHED' : 'CHANGED', recorded: snapshot, current,
    ...(detail ? { differences: snapshotDifferences(snapshot, current), unavailableReason: null } : {}) };
}

async function verifyCurrentSnapshot(client, actor, record) {
  const { comparisonStatus } = await compareSnapshot(client, actor, record);
  if (comparisonStatus !== 'MATCHED') {
    fail(409, 'As linhas ou equivalências contábeis mudaram. Revise as evidências antes de registrar outra conciliação.',
      'RECONCILIATION_SNAPSHOT_STALE');
  }
}

export async function reviewIntercompanyReconciliation(client, actor, { groupId, id, decision, reason } = {}) {
  if (actor?.role !== 'group_reviewer') {
    fail(403, 'Somente revisores do grupo podem decidir sobre a conciliação.', 'RECONCILIATION_REVIEW_DENIED');
  }
  validateGroup(actor, groupId);
  requireRecordId(id);
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe se a conciliação foi aprovada ou rejeitada.', 'INVALID_RECONCILIATION_DECISION');
  }
  const justification = requireReason(reason);
  await lockGroupGrant(client, actor, groupId);
  const { rowCount } = await client.query(`
    SELECT id FROM erp_intercompany_reconciliation WHERE group_id = $1 AND id = $2 FOR UPDATE
  `, [groupId, id]);
  if (!rowCount) fail(404, 'Conciliação intercompanhia não encontrada.', 'RECONCILIATION_NOT_FOUND');

  const record = await getRecord(client, groupId, id);
  if (record.createdBy === actor.id) {
    fail(403, 'A revisão precisa ser feita por outra pessoa.', 'RECONCILIATION_SELF_REVIEW');
  }
  if (record.status !== 'DRAFT') {
    fail(409, 'A conciliação já foi decidida.', 'RECONCILIATION_ALREADY_REVIEWED');
  }
  const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
  if (status === 'APPROVED') await verifyCurrentSnapshot(client, actor, record);
  await client.query(`
    INSERT INTO erp_intercompany_reconciliation_decision (reconciliation_id, created_by, actor_id, status, reason)
    VALUES ($1, $2, $3, $4, $5)
  `, [id, record.createdBy, actor.id, status, justification]);
  if (status === 'REJECTED') {
    await client.query('DELETE FROM erp_intercompany_reconciliation_claim WHERE reconciliation_id = $1', [id]);
  }
  return getRecord(client, groupId, id);
}
