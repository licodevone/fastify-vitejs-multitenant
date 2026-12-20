import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fail } from '../platform/errors.mjs';
import { getCutoverEvidenceBundle } from './evidence-bundle.mjs';

const readers = ['rollout_planner', 'rollout_approver'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const pageSize = 50;
const scoped = 'company_id = $1 AND branch_id = $2 AND wave_id = $3';
const columns = `id, wave_id AS "waveId", reason, status, bundle->'gaps' AS gaps,
    created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
    reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, waveId, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência do dossiê.', 'EVIDENCE_ATTESTATION_ACCESS_DENIED');
  }
  if (typeof waveId !== 'string' || !uuid.test(waveId)) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  return [actor.companyId, actor.branchId, waveId];
}

function reasonText(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_EVIDENCE_ATTESTATION_REASON');
  }
  return reason.trim();
}

async function findAttestation(db, keys, id, lock = false) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Conferência não encontrada nesta onda.', 'EVIDENCE_ATTESTATION_NOT_FOUND');
  const { rows: [record] } = await db.query(`SELECT ${columns}, bundle FROM erp_rollout_evidence_attestation
    WHERE ${scoped} AND id = $4${lock ? ' FOR UPDATE' : ''}`, [...keys, id]);
  if (!record) fail(404, 'Conferência não encontrada nesta onda.', 'EVIDENCE_ATTESTATION_NOT_FOUND');
  return record;
}

export async function listEvidenceAttestations(db, actor, waveId) {
  const keys = scope(actor, waveId);
  const { rowCount } = await db.query('SELECT 1 FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3', keys);
  if (!rowCount) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  const { rows } = await db.query(`SELECT ${columns} FROM erp_rollout_evidence_attestation WHERE ${scoped}
    ORDER BY created_at DESC, id DESC LIMIT $4`, [...keys, pageSize + 1]);
  return { attestations: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function getEvidenceAttestation(db, actor, waveId, id) {
  return findAttestation(db, scope(actor, waveId), id);
}

function evidenceSections(bundle) {
  const { checklist, ...wave } = bundle.wave;
  return {
    WAVE: wave, CHECKLIST: checklist, PARALLEL_RUN: bundle.parallelRun, REHEARSALS: bundle.rehearsals,
    CUTOVER_WINDOWS: bundle.cutoverWindows, SUPPORT: bundle.support, EXCEPTIONS: bundle.exceptions, SUMMARY: bundle.summary,
  };
}

// Compare the JSON representation that was frozen with a single current read snapshot.
export async function compareEvidenceAttestation(client, actor, waveId, id) {
  const attestation = await getEvidenceAttestation(client, actor, waveId, id);
  const current = JSON.parse(JSON.stringify(await getCutoverEvidenceBundle(client, actor, waveId)));
  const frozenSections = evidenceSections(attestation.bundle);
  const currentSections = evidenceSections(current);
  const changedSections = Object.keys(currentSections).filter(key => !isDeepStrictEqual(frozenSections[key], currentSections[key]));
  const partialSections = Object.keys(currentSections).filter(key => frozenSections[key]?.truncated || currentSections[key]?.truncated);
  const addedGaps = current.gaps.filter(gap => !attestation.gaps.includes(gap));
  const resolvedGaps = attestation.gaps.filter(gap => !current.gaps.includes(gap));
  const changed = changedSections.length || addedGaps.length || resolvedGaps.length;
  return { attestationId: attestation.id, waveId: attestation.waveId, attestationStatus: attestation.status,
    status: changed ? 'OUTDATED' : partialSections.length ? 'INDETERMINATE' : 'CURRENT',
    changedSections, partialSections, addedGaps, resolvedGaps };
}

// The caller opens a repeatable-read transaction before freezing the bundle.
export async function createEvidenceAttestation(client, actor, waveId, { reason } = {}) {
  const keys = scope(actor, waveId, ['rollout_planner']);
  const explanation = reasonText(reason);
  const bundle = await getCutoverEvidenceBundle(client, actor, waveId);
  const { rows: [record] } = await client.query(`INSERT INTO erp_rollout_evidence_attestation
    (company_id, branch_id, wave_id, id, bundle, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (wave_id) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), bundle, explanation, actor.id]);
  if (!record) fail(409, 'A onda já tem uma conferência em revisão.', 'EVIDENCE_ATTESTATION_PENDING');
  return record;
}

export async function reviewEvidenceAttestation(client, actor, waveId, id, { decision, reason } = {}) {
  const keys = scope(actor, waveId, ['rollout_approver']);
  if (!['confirm', 'return'].includes(decision)) fail(400, 'Informe confirmação ou devolução.', 'INVALID_EVIDENCE_ATTESTATION_DECISION');
  const explanation = reasonText(reason);
  const request = await findAttestation(client, keys, id, true);
  if (request.createdBy === actor.id) fail(403, 'A conferência exige revisão por outra pessoa.', 'EVIDENCE_ATTESTATION_SEGREGATION');
  if (request.status !== 'PENDING') fail(409, 'A conferência já recebeu uma decisão.', 'EVIDENCE_ATTESTATION_ALREADY_REVIEWED');
  const { rows: [record] } = await client.query(`UPDATE erp_rollout_evidence_attestation SET status = $5, reviewed_by = $6,
    reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $7 WHERE ${scoped} AND id = $4 RETURNING ${columns}`,
  [...keys, id, decision === 'confirm' ? 'CONFIRMED' : 'RETURNED', actor.id, explanation]);
  return record;
}
