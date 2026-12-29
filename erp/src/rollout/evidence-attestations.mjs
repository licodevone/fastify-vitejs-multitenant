import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { getCutoverEvidenceBundle } from './evidence-bundle.mjs';
import { getRolloutWave, validateRolloutWaveStatus } from './index.mjs';

const readers = ['rollout_planner', 'rollout_approver'];
const pilotAcceptanceApprovers = ['rollout_approver'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const pageSize = 50;
const worklistPageSize = 10;
const pilotAcceptanceBlockers = new Set([
  'CHECKLIST_INCOMPLETE', 'CUTOVER_AUTHORIZATION_MISSING', 'CONFIRMED_REHEARSAL_MISSING', 'CONFIRMED_WINDOW_MISSING',
  'SEVERE_ISSUES_OPEN', 'INTERRUPTION_IN_EFFECT', 'WAVE_NOT_CONCLUDED', 'CONFIRMED_ATTESTATION_MISSING',
  'CONFIRMED_ATTESTATION_OUTDATED', 'CONFIRMED_ATTESTATION_INDETERMINATE', 'ATTESTATION_REVIEW_PENDING', 'LATEST_ATTESTATION_RETURNED',
]);
const sectionChangeLimit = 20;
const parallelCheckDetailLimit = 30;
const summaryFields = ['openIssues', 'openSevereIssues', 'confirmedRehearsal'];
const evidenceCollections = {
  CHECKLIST: { key: 'criterion', reference: 'evidenceReference' },
  PARALLEL_RUN: { list: 'observations', key: 'id', reference: 'businessDate', includeChecks: true,
    facts: ['revision', 'legacyReference', 'erpReference'] },
  REHEARSALS: { list: 'rehearsals', key: 'id', reference: 'reference',
    facts: ['baselineCount', 'restoredCount', 'targetMinutes', 'elapsedMinutes', 'restoredWithinTarget'] },
  CUTOVER_WINDOWS: { list: 'windows', key: 'id', reference: 'communicationReference',
    facts: ['startsAt', 'endsAt', 'communicatedAt'] },
  SUPPORT: { list: 'issues', key: 'id', reference: 'reference', facts: ['category', 'severity'] },
  EXCEPTIONS: { list: 'exceptions', key: 'id', reference: 'issueReference' },
};
const scoped = 'company_id = $1 AND branch_id = $2 AND wave_id = $3';
const columns = `id, wave_id AS "waveId", reason, status, bundle->'gaps' AS gaps,
    created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
    reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function branchScope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência do dossiê.', 'EVIDENCE_ATTESTATION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scope(actor, waveId, roles = readers) {
  const keys = branchScope(actor, roles);
  if (typeof waveId !== 'string' || !uuid.test(waveId)) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  return [...keys, waveId];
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

async function readEvidenceAttestations(db, actor, waveId, { status, cursor, limit = pageSize, reviewedFrom, reviewedTo } = {}) {
  const keys = scope(actor, waveId);
  if (status !== undefined && !['PENDING', 'CONFIRMED', 'RETURNED'].includes(status)) {
    fail(400, 'Informe uma situação válida de conferência.', 'INVALID_EVIDENCE_ATTESTATION_STATUS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o histórico da onda.', 'INVALID_EVIDENCE_ATTESTATION_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 50 conferências.', 'INVALID_EVIDENCE_ATTESTATION_LIMIT');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido para a data do parecer em UTC.', 'INVALID_EVIDENCE_ATTESTATION_REVIEW_WINDOW');
  }
  const byReviewDate = reviewedFrom !== undefined || reviewedTo !== undefined;
  const { rows: [report] } = await db.query(`WITH anchor AS (
      SELECT id, created_at FROM erp_rollout_evidence_attestation WHERE ${scoped} AND id = $5
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM erp_rollout_evidence_attestation WHERE ${scoped}
        AND ($4::text IS NULL OR status = $4)
        ${byReviewDate ? `AND ($7::date IS NULL OR reviewed_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
        AND ($8::date IS NULL OR reviewed_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
    ), page AS (
      SELECT ${columns} FROM filtered
      WHERE ($5::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor))
      ORDER BY created_at DESC, id DESC LIMIT $6
    )
    SELECT ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      ${byReviewDate ? '(SELECT count(*)::text FROM filtered) AS "filteredCount",' : ''}
      (SELECT id FROM erp_rollout_evidence_attestation WHERE ${scoped} AND status = 'CONFIRMED'
        ORDER BY created_at DESC, id DESC LIMIT 1) AS "latestConfirmedId",
      EXISTS (SELECT 1 FROM erp_rollout_evidence_attestation WHERE ${scoped} AND status = 'PENDING') AS "hasPending",
      ARRAY(SELECT row_to_json(page) FROM page ORDER BY "createdAt" DESC, id DESC) AS attestations
    FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
  [...keys, status ?? null, cursor ?? null, size + 1, ...(byReviewDate ? [reviewedFrom ?? null, reviewedTo ?? null] : [])]);
  if (!report) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (!report.cursorFound) fail(400, 'Informe um cursor de conferência desta onda.', 'INVALID_EVIDENCE_ATTESTATION_CURSOR');
  const attestations = report.attestations.slice(0, size).map(row => ({ ...row, createdAt: new Date(row.createdAt),
    reviewedAt: row.reviewedAt === null ? null : new Date(row.reviewedAt) }));
  const truncated = report.attestations.length > size;
  return { filters: { status: status ?? null, cursor: cursor?.toLowerCase() ?? null, limit: size,
    ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }) },
    history: { attestations, truncated, nextCursor: truncated ? attestations.at(-1).id : null,
      hasPending: report.hasPending, latestConfirmedId: report.latestConfirmedId,
      ...(byReviewDate ? { filteredCount: report.filteredCount } : {}) } };
}

export async function listEvidenceAttestations(db, actor, waveId, selection) {
  return (await readEvidenceAttestations(db, actor, waveId, selection)).history;
}

export async function exportEvidenceAttestations(db, actor, waveId, selection) {
  const { filters, history } = await readEvidenceAttestations(db, actor, waveId, selection);
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), filters, ...history };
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

function compareCollection(section, before, after, { list, key, reference, facts = [], includeChecks = false }) {
  const rows = value => list ? value?.[list] : value;
  const index = items => new Map((Array.isArray(items) ? items : []).map(row => [row[key], row]));
  const previous = index(rows(before));
  const latest = index(rows(after));
  const beforePartial = before?.truncated || !Array.isArray(rows(before));
  const afterPartial = after?.truncated || !Array.isArray(rows(after));
  function describe(row) {
    if (!row) return null;
    const details = Object.fromEntries(facts.filter(field => row[field] != null).map(field => [field, row[field]]));
    const description = { reference: row[reference] ?? null, status: row.status ?? null,
      ...(Object.keys(details).length ? { details } : {}) };
    if (includeChecks && Array.isArray(row.checks)) {
      description.checks = row.checks.slice(0, parallelCheckDetailLimit).map(({ metric, legacyCount, erpCount, difference }) =>
        ({ metric, legacyCount, erpCount, difference }));
      description.checksTruncated = row.checks.length > parallelCheckDetailLimit;
    }
    return description;
  }
  const changes = [];
  let changeCount = 0;
  for (const id of new Set([...latest.keys(), ...previous.keys()])) {
    const frozen = previous.get(id);
    const current = latest.get(id);
    if (isDeepStrictEqual(frozen, current)) continue;
    changeCount++;
    if (changes.length >= sectionChangeLimit) continue;
    const kind = !frozen ? (beforePartial ? 'ENTERED_PAGE' : 'ADDED')
      : !current ? (afterPartial ? 'LEFT_PAGE' : 'REMOVED') : 'CHANGED';
    changes.push({ id, kind, before: describe(frozen), after: describe(current) });
  }
  return { section, changeCount, changes, truncated: changeCount > changes.length };
}

function milestoneValues(sections) {
  return {
    waveStatus: sections.WAVE.status,
    plannedStartDate: sections.WAVE.plannedStartDate,
    authorizationId: sections.PARALLEL_RUN?.cutover?.id,
    effectiveWindowId: sections.CUTOVER_WINDOWS?.effectiveWindowId,
    effectiveDecision: sections.EXCEPTIONS?.effectiveDecision?.decision,
    effectiveDecisionId: sections.EXCEPTIONS?.effectiveDecision?.id,
  };
}

function compareValues(before, after, fields) {
  return fields.flatMap(field => {
    const previous = before?.[field] ?? null;
    const current = after?.[field] ?? null;
    return previous === current ? [] : [{ field, before: previous, after: current }];
  });
}

function compareBundles(attestation, bundle, includeItemDetails = false) {
  const current = JSON.parse(JSON.stringify(bundle));
  const frozenSections = evidenceSections(attestation.bundle);
  const currentSections = evidenceSections(current);
  // Earlier snapshots did not store the derived breakdown of blocking days.
  if (frozenSections.PARALLEL_RUN.readiness.dayCounts === undefined) {
    delete currentSections.PARALLEL_RUN.readiness.dayCounts;
    delete currentSections.PARALLEL_RUN.readiness.blockingDays;
    delete currentSections.PARALLEL_RUN.readiness.blockingDaysTruncated;
  }
  const changedSections = Object.keys(currentSections).filter(key => !isDeepStrictEqual(frozenSections[key], currentSections[key]));
  const partialSections = Object.keys(currentSections).filter(key => frozenSections[key]?.truncated || currentSections[key]?.truncated);
  const addedGaps = current.gaps.filter(gap => !attestation.gaps.includes(gap));
  const resolvedGaps = attestation.gaps.filter(gap => !current.gaps.includes(gap));
  const changed = changedSections.length || addedGaps.length || resolvedGaps.length;
  const comparison = { attestationId: attestation.id, waveId: attestation.waveId, attestationStatus: attestation.status,
    status: changed ? 'OUTDATED' : partialSections.length ? 'INDETERMINATE' : 'CURRENT',
    changedSections, partialSections, addedGaps, resolvedGaps };
  if (includeItemDetails) {
    comparison.sectionChanges = changedSections.filter(key => evidenceCollections[key])
      .map(key => compareCollection(key, frozenSections[key], currentSections[key], evidenceCollections[key]))
      .filter(section => section.changeCount > 0);
    comparison.summaryChanges = compareValues(frozenSections.SUMMARY, currentSections.SUMMARY, summaryFields);
    const currentMilestones = milestoneValues(currentSections);
    comparison.milestoneChanges = compareValues(milestoneValues(frozenSections), currentMilestones, Object.keys(currentMilestones));
  }
  return comparison;
}

// The caller keeps all reads in a repeatable-read transaction.
export async function compareEvidenceAttestation(client, actor, waveId, id) {
  const attestation = await getEvidenceAttestation(client, actor, waveId, id);
  const bundle = await getCutoverEvidenceBundle(client, actor, waveId);
  const { rows: [{ startedAt }] } = await client.query('SELECT transaction_timestamp() AS "startedAt"');
  return {
    ...compareBundles(attestation, bundle, true),
    provenance: {
      capturedBy: attestation.createdBy,
      capturedAt: attestation.createdAt.toISOString(),
      reviewedBy: attestation.reviewedBy,
      reviewedAt: attestation.reviewedAt?.toISOString() ?? null,
      comparisonStartedAt: startedAt.toISOString(),
    },
  };
}

// The caller reads cutover controls and attestations in the same repeatable-read transaction.
export async function readPilotAcceptanceReadiness(client, actor, waveId, { detail, acceptanceDiagnosis } = {}) {
  if (detail !== undefined && detail !== '1') {
    scope(actor, waveId);
    fail(400, 'Use detail=1 para detalhar a comparação das evidências.', 'INVALID_PILOT_ACCEPTANCE_READINESS_DETAIL');
  }
  if (acceptanceDiagnosis !== undefined && acceptanceDiagnosis !== '1') {
    scope(actor, waveId);
    fail(400, 'Use acceptanceDiagnosis=1 para comparar o aceite à conferência confirmada.', 'INVALID_PILOT_ACCEPTANCE_DIAGNOSIS');
  }
  const { attestations: [latest], latestConfirmedId, hasPending } = await listEvidenceAttestations(client, actor, waveId, { limit: 1 });
  const bundle = await getCutoverEvidenceBundle(client, actor, waveId);
  const confirmed = latestConfirmedId ? await getEvidenceAttestation(client, actor, waveId, latestConfirmedId) : null;
  const comparison = confirmed ? compareBundles(confirmed, bundle, detail === '1') : null;
  const blockers = [...bundle.gaps];
  if (bundle.wave.status !== 'CONCLUDED') blockers.push('WAVE_NOT_CONCLUDED');
  if (!comparison) blockers.push('CONFIRMED_ATTESTATION_MISSING');
  else if (comparison.status === 'OUTDATED') blockers.push('CONFIRMED_ATTESTATION_OUTDATED');
  else if (comparison.status === 'INDETERMINATE') blockers.push('CONFIRMED_ATTESTATION_INDETERMINATE');
  if (hasPending) blockers.push('ATTESTATION_REVIEW_PENDING');
  if (latest?.status === 'RETURNED') blockers.push('LATEST_ATTESTATION_RETURNED');
  const readiness = {
    schemaVersion: 1, waveId: bundle.wave.id, waveStatus: bundle.wave.status,
    status: blockers.length ? 'BLOCKED' : 'READY', blockers,
    latestAttestation: latest ? { id: latest.id, status: latest.status, createdAt: latest.createdAt, reviewedAt: latest.reviewedAt } : null,
    latestConfirmedId, comparison,
  };
  if (acceptanceDiagnosis === '1') {
    readiness.acceptanceDiagnosis = await readAcceptanceDiagnosis(client, scope(actor, waveId), readiness, confirmed, actor.role);
  }
  return readiness;
}

const acceptanceColumns = `id, wave_id AS "waveId", attestation_id AS "attestationId", readiness, reason,
  accepted_by AS "acceptedBy", accepted_at AS "acceptedAt"`;

function latestAcceptanceValidity(acceptance, readiness) {
  const sameAttestation = acceptance.attestationId === readiness.latestConfirmedId;
  let status = 'BLOCKED';
  if (readiness.status === 'READY') status = sameAttestation ? 'CURRENT' : 'REACCEPTANCE_REQUIRED';
  else if (sameAttestation && ['OUTDATED', 'INDETERMINATE'].includes(readiness.comparison?.status)) {
    status = readiness.comparison.status;
  }
  return { status, latestConfirmedId: readiness.latestConfirmedId, blockers: readiness.blockers };
}

async function readAcceptanceDiagnosis(client, keys, readiness, confirmed, actorRole) {
  const { rows: [latest] } = await client.query(`SELECT id, attestation_id AS "attestationId", accepted_at AS "acceptedAt",
      EXISTS (SELECT 1 FROM erp_rollout_pilot_acceptance WHERE ${scoped} AND attestation_id = $4) AS "confirmationAccepted"
    FROM erp_rollout_pilot_acceptance WHERE ${scoped} ORDER BY accepted_at DESC, id DESC LIMIT 1`,
  [...keys, confirmed?.id ?? null]);
  const previous = latest ? { id: latest.id, attestationId: latest.attestationId, acceptedAt: latest.acceptedAt } : null;
  const status = latest ? latestAcceptanceValidity(latest, readiness).status
    : readiness.status === 'READY' ? 'READY_FOR_ACCEPTANCE' : 'BLOCKED';
  let evidenceComparison = null;
  if (latest && confirmed && latest.attestationId !== confirmed.id) {
    const acceptedAttestation = await findAttestation(client, keys, latest.attestationId);
    evidenceComparison = compareBundles(acceptedAttestation, confirmed.bundle, true);
  }
  const eligibleForAcceptance = readiness.status === 'READY' && !latest?.confirmationAccepted;
  const registrationBlocker = !pilotAcceptanceApprovers.includes(actorRole) ? 'EVIDENCE_ATTESTATION_ACCESS_DENIED'
    : readiness.status !== 'READY' ? 'PILOT_ACCEPTANCE_NOT_READY'
      : latest?.confirmationAccepted ? 'PILOT_ACCEPTANCE_ALREADY_RECORDED' : null;
  return { status, latestAcceptance: previous, latestConfirmedAt: confirmed?.reviewedAt ?? null,
    eligibleForAcceptance, registration: { allowed: registrationBlocker === null, blocker: registrationBlocker }, evidenceComparison };
}

export async function listPilotAcceptances(client, actor, waveId, {
  validity, acceptedFrom, acceptedTo, limit, cursor, timing, targetHours, targetStatus,
} = {}) {
  const keys = scope(actor, waveId);
  if (validity !== undefined && validity !== '1') {
    fail(400, 'Use validity=1 para consultar a vigência dos aceites.', 'INVALID_PILOT_ACCEPTANCE_VALIDITY');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o histórico de aceites.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_CURSOR');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 50 aceites.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_LIMIT');
  }
  if ((acceptedFrom !== undefined && !isBusinessDate(acceptedFrom)) || (acceptedTo !== undefined && !isBusinessDate(acceptedTo))
      || (acceptedFrom && acceptedTo && acceptedFrom > acceptedTo)) {
    fail(400, 'Informe um intervalo válido para a data de aceite em UTC.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_DATES');
  }
  if (timing !== undefined && timing !== '1') {
    fail(400, 'Use timing=1 para consultar os prazos dos aceites.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_TIMING');
  }
  const target = typeof targetHours === 'string' && /^(?:0|[1-9][0-9]{0,4})$/.test(targetHours) ? Number(targetHours) : targetHours;
  if (target !== undefined && (!Number.isInteger(target) || target < 0 || target > 87600)) {
    fail(400, 'Informe uma meta de zero a 87600 horas para o aceite.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_TARGET');
  }
  if (targetStatus !== undefined && (target === undefined
    || !['WITHIN_TARGET', 'OVERDUE', 'UNCLASSIFIED'].includes(targetStatus))) {
    fail(400, 'Informe a meta e selecione uma situação válida de prazo.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_TARGET_STATUS');
  }
  const includeTiming = timing === '1' || target !== undefined;
  const paged = cursor !== undefined || limit !== undefined || acceptedFrom !== undefined || acceptedTo !== undefined || includeTiming;
  await getRolloutWave(client, actor, waveId);
  const { rows } = await client.query(`WITH dated AS NOT MATERIALIZED (
      SELECT * FROM erp_rollout_pilot_acceptance WHERE ${scoped}
        AND ($4::date IS NULL OR accepted_at >= ($4::date::timestamp AT TIME ZONE 'UTC'))
        AND ($5::date IS NULL OR accepted_at < (($5::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), ${includeTiming ? `timed AS (
      SELECT dated.*, conclusion.occurred_at AS concluded_at, confirmed.reviewed_at AS confirmed_at,
        CASE WHEN conclusion.occurred_at IS NOT NULL AND confirmed.reviewed_at IS NOT NULL
          THEN greatest(conclusion.occurred_at, confirmed.reviewed_at) END AS prerequisites_at
      FROM dated
      LEFT JOIN erp_rollout_evidence_attestation confirmed ON confirmed.id = dated.attestation_id
        AND confirmed.company_id = $1 AND confirmed.branch_id = $2 AND confirmed.wave_id = dated.wave_id
        AND confirmed.status = 'CONFIRMED' AND confirmed.reviewed_at <= dated.accepted_at
      LEFT JOIN LATERAL (
        SELECT occurred_at FROM erp_rollout_event WHERE wave_id = dated.wave_id
          AND action = 'conclude' AND occurred_at <= dated.accepted_at
        ORDER BY occurred_at DESC, id DESC LIMIT 1
      ) conclusion ON true
    ), classified AS (
      SELECT timed.*, CASE WHEN $10::integer IS NULL OR prerequisites_at IS NULL THEN NULL
        WHEN accepted_at <= prerequisites_at + $10::integer * interval '1 hour' THEN 'WITHIN_TARGET'
        ELSE 'OVERDUE' END AS target_status
      FROM timed
    ),` : ''} filtered AS NOT MATERIALIZED (
      SELECT * FROM ${includeTiming ? `classified
        WHERE $11::text IS NULL OR coalesce(target_status, 'UNCLASSIFIED') = $11` : 'dated'}
    ), anchor AS (
      SELECT accepted_at, id FROM filtered WHERE id = $6
    ), page AS (
      SELECT ${acceptanceColumns}${includeTiming ? `, jsonb_build_object(
        'concludedAt', to_char(concluded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'confirmedAt', to_char(confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'minutesSinceConclusion', floor(extract(epoch FROM (accepted_at - concluded_at)) / 60),
        'minutesSinceConfirmation', floor(extract(epoch FROM (accepted_at - confirmed_at)) / 60),
        'minutesSincePrerequisites', floor(extract(epoch FROM (accepted_at - prerequisites_at)) / 60),
        'targetStatus', target_status
      ) AS timing` : ''} FROM filtered
      WHERE $6::uuid IS NULL OR (accepted_at, id) < (SELECT accepted_at, id FROM anchor)
      ORDER BY accepted_at DESC, id DESC LIMIT $7
    ), metadata AS (
      SELECT ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
        CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
        CASE WHEN $9::boolean THEN (SELECT id FROM erp_rollout_pilot_acceptance WHERE ${scoped}
          ORDER BY accepted_at DESC, id DESC LIMIT 1) END AS "latestId"
        ${target === undefined ? '' : `, (SELECT jsonb_build_object(
          'withinTarget', count(*) FILTER (WHERE target_status = 'WITHIN_TARGET')::text,
          'overdue', count(*) FILTER (WHERE target_status = 'OVERDUE')::text,
          'unclassified', count(*) FILTER (WHERE target_status IS NULL)::text
        ) FROM classified) AS "targetSummary"`}
    )
    SELECT page.*, metadata.* FROM metadata LEFT JOIN page ON true
    ORDER BY page."acceptedAt" DESC, page.id DESC`,
  [...keys, acceptedFrom ?? null, acceptedTo ?? null, cursor ?? null, size + 1, paged, validity === '1',
    ...(includeTiming ? [target ?? null, targetStatus ?? null] : [])]);
  const { cursorFound, filteredCount, latestId, targetSummary } = rows[0];
  if (!cursorFound) {
    fail(400, 'Informe um cursor de aceite desta onda e do período consultado.', 'INVALID_PILOT_ACCEPTANCE_HISTORY_CURSOR');
  }
  const truncated = rows.length > size;
  const acceptances = rows[0].id ? rows.slice(0, size).map(({ cursorFound, filteredCount, latestId, targetSummary, ...item }) => item) : [];
  if (validity === '1' && acceptances.length) {
    const latest = acceptances.find(item => item.id === latestId);
    const readiness = latest && await readPilotAcceptanceReadiness(client, actor, waveId);
    for (const item of acceptances) {
      item.validity = item === latest ? latestAcceptanceValidity(item, readiness) : { status: 'SUPERSEDED', supersededById: latestId };
    }
  }
  return { schemaVersion: 1, acceptances, truncated,
    ...(paged ? { filters: { acceptedFrom: acceptedFrom ?? null, acceptedTo: acceptedTo ?? null, limit: size,
      cursor: cursor?.toLowerCase() ?? null, ...(includeTiming ? { timing: '1' } : {}),
      ...(target === undefined ? {} : { targetHours: target }),
      ...(targetStatus === undefined ? {} : { targetStatus }) }, filteredCount } : {}),
    ...(targetSummary === undefined ? {} : { targetSummary }),
    ...(paged || truncated ? { nextCursor: truncated ? acceptances.at(-1).id : null } : {}) };
}

// The caller reads the page and the current evidence in the same repeatable-read transaction.
export async function listBranchPilotAcceptances(client, actor, {
  cursor, waveStatus, waveId, createdFrom, createdTo, concludedFrom, concludedTo, minimumPendingDays, minimumReacceptanceDays,
  blocker, acceptanceStatus, acceptedFrom, acceptedTo, confirmedFrom, confirmedTo,
} = {}) {
  const keys = branchScope(actor);
  validateRolloutWaveStatus(waveStatus);
  const pageSummary = { CURRENT: 0, REACCEPTANCE_REQUIRED: 0, OUTDATED: 0, INDETERMINATE: 0, READY_FOR_ACCEPTANCE: 0, BLOCKED: 0 };
  if (acceptanceStatus !== undefined && (typeof acceptanceStatus !== 'string' || !Object.hasOwn(pageSummary, acceptanceStatus))) {
    fail(400, 'Selecione uma situação válida do aceite do piloto.', 'INVALID_PILOT_ACCEPTANCE_STATUS');
  }
  if (blocker !== undefined && !pilotAcceptanceBlockers.has(blocker)) {
    fail(400, 'Selecione um impedimento válido para o aceite do piloto.', 'INVALID_PILOT_ACCEPTANCE_BLOCKER');
  }
  if (waveId !== undefined && (typeof waveId !== 'string' || waveId.length !== 36 || !uuid.test(waveId))) {
    fail(400, 'Informe o UUID completo da onda de implantação.', 'INVALID_PILOT_ACCEPTANCE_BRANCH_WAVE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o aceite das ondas.', 'INVALID_PILOT_ACCEPTANCE_BRANCH_CURSOR');
  }
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
    || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe um intervalo válido para a criação das ondas em UTC.', 'INVALID_PILOT_ACCEPTANCE_CREATION_WINDOW');
  }
  const byConclusion = concludedFrom !== undefined || concludedTo !== undefined;
  if ((concludedFrom !== undefined && !isBusinessDate(concludedFrom)) || (concludedTo !== undefined && !isBusinessDate(concludedTo))
    || (concludedFrom && concludedTo && concludedFrom > concludedTo)) {
    fail(400, 'Informe um intervalo válido para a conclusão das ondas em UTC.', 'INVALID_PILOT_ACCEPTANCE_CONCLUSION_WINDOW');
  }
  const byAcceptance = acceptedFrom !== undefined || acceptedTo !== undefined;
  if ((acceptedFrom !== undefined && !isBusinessDate(acceptedFrom)) || (acceptedTo !== undefined && !isBusinessDate(acceptedTo))
    || (acceptedFrom && acceptedTo && acceptedFrom > acceptedTo)) {
    fail(400, 'Informe um intervalo UTC válido para o último aceite das ondas.', 'INVALID_PILOT_ACCEPTANCE_BRANCH_ACCEPTED_WINDOW');
  }
  const byConfirmation = confirmedFrom !== undefined || confirmedTo !== undefined;
  if ((confirmedFrom !== undefined && !isBusinessDate(confirmedFrom)) || (confirmedTo !== undefined && !isBusinessDate(confirmedTo))
    || (confirmedFrom && confirmedTo && confirmedFrom > confirmedTo)) {
    fail(400, 'Informe um intervalo UTC válido para a última conferência confirmada.', 'INVALID_PILOT_ACCEPTANCE_BRANCH_CONFIRMED_WINDOW');
  }
  const pendingDays = typeof minimumPendingDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minimumPendingDays)
    ? Number(minimumPendingDays) : minimumPendingDays;
  if (pendingDays !== undefined && (!Number.isInteger(pendingDays) || pendingDays < 0 || pendingDays > 3650
    || (waveStatus !== undefined && waveStatus !== 'CONCLUDED'))) {
    fail(400, 'Informe de zero a 3650 dias completos para ondas concluídas sem aceite.', 'INVALID_PILOT_ACCEPTANCE_PENDING_AGE');
  }
  const byPendingAge = pendingDays !== undefined;
  const reacceptanceDays = typeof minimumReacceptanceDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minimumReacceptanceDays)
    ? Number(minimumReacceptanceDays) : minimumReacceptanceDays;
  const byReacceptanceAge = reacceptanceDays !== undefined;
  if (byReacceptanceAge && (!Number.isInteger(reacceptanceDays) || reacceptanceDays < 0 || reacceptanceDays > 3650
    || byPendingAge || (waveStatus !== undefined && waveStatus !== 'CONCLUDED'))) {
    fail(400, 'Informe de zero a 3650 dias para ondas concluídas com nova conferência sem aceite atual.',
      'INVALID_PILOT_ACCEPTANCE_REACCEPTANCE_AGE');
  }
  const selectedWave = waveId?.toLowerCase();
  const acceptanceParameter = 9 + (byConclusion ? 2 : 0) + (byPendingAge || byReacceptanceAge ? 1 : 0);
  const confirmationParameter = acceptanceParameter + (byAcceptance ? 2 : 0);
  const includeConfirmation = byConfirmation || byReacceptanceAge;
  const { rows } = await client.query(`WITH scoped_waves AS (
      SELECT wave.id, wave.name, wave.status, wave.created_at
        ${byPendingAge || byConclusion ? ', conclusion.occurred_at AS concluded_at' : ''}
        ${byPendingAge ? `, floor(extract(epoch FROM statement_timestamp() - conclusion.occurred_at) / 86400)::integer AS pending_days` : ''}
        ${includeConfirmation ? ', confirmed.reviewed_at AS confirmed_at' : ''}
        ${byReacceptanceAge ? `, floor(extract(epoch FROM statement_timestamp() - confirmed.reviewed_at) / 86400)::integer AS reacceptance_days` : ''}
      FROM erp_rollout_wave wave
      ${byPendingAge || byConclusion ? `JOIN LATERAL (
        SELECT occurred_at FROM erp_rollout_event
        WHERE wave_id = wave.id AND action = 'conclude' ORDER BY occurred_at DESC, id DESC LIMIT 1
      ) conclusion ON true` : ''}
      ${includeConfirmation ? `JOIN LATERAL (
        SELECT id, reviewed_at FROM erp_rollout_evidence_attestation
        WHERE company_id = $1 AND branch_id = $2 AND wave_id = wave.id AND status = 'CONFIRMED'
        ORDER BY created_at DESC, id DESC LIMIT 1
      ) confirmed ON true` : ''}
      ${byReacceptanceAge ? `JOIN LATERAL (
        SELECT attestation_id FROM erp_rollout_pilot_acceptance
        WHERE company_id = $1 AND branch_id = $2 AND wave_id = wave.id ORDER BY accepted_at DESC, id DESC LIMIT 1
      ) accepted ON accepted.attestation_id <> confirmed.id` : ''}
      ${byAcceptance ? `JOIN LATERAL (
        SELECT accepted_at FROM erp_rollout_pilot_acceptance
        WHERE company_id = $1 AND branch_id = $2 AND wave_id = wave.id ORDER BY accepted_at DESC, id DESC LIMIT 1
      ) last_acceptance ON true` : ''}
      WHERE wave.company_id = $1 AND wave.branch_id = $2
      ${byConclusion ? `AND ($9::date IS NULL OR conclusion.occurred_at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
        AND ($10::date IS NULL OR conclusion.occurred_at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
      ${byPendingAge ? `AND wave.status = 'CONCLUDED'
        AND conclusion.occurred_at <= statement_timestamp() - $${byConclusion ? 11 : 9}::integer * interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM erp_rollout_pilot_acceptance acceptance
          WHERE acceptance.company_id = $1 AND acceptance.branch_id = $2 AND acceptance.wave_id = wave.id)` : ''}
      ${byReacceptanceAge ? `AND wave.status = 'CONCLUDED'
        AND confirmed.reviewed_at <= statement_timestamp() - $${byConclusion ? 11 : 9}::integer * interval '24 hours'` : ''}
      ${byAcceptance ? `AND ($${acceptanceParameter}::date IS NULL OR last_acceptance.accepted_at >= ($${acceptanceParameter}::date::timestamp AT TIME ZONE 'UTC'))
        AND ($${acceptanceParameter + 1}::date IS NULL OR last_acceptance.accepted_at < (($${acceptanceParameter + 1}::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
      ${byConfirmation ? `AND ($${confirmationParameter}::date IS NULL OR confirmed.reviewed_at >= ($${confirmationParameter}::date::timestamp AT TIME ZONE 'UTC'))
        AND ($${confirmationParameter + 1}::date IS NULL OR confirmed.reviewed_at < (($${confirmationParameter + 1}::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
    ), filtered AS (
      SELECT * FROM scoped_waves WHERE ($5::text IS NULL OR status = $5) AND ($6::uuid IS NULL OR id = $6)
        AND ($7::date IS NULL OR created_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
        AND ($8::date IS NULL OR created_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), anchor AS (
      SELECT id, created_at FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), page AS (
      SELECT * FROM filtered
      WHERE ($3::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor))
      ORDER BY created_at DESC, id DESC LIMIT $4
    )
    SELECT wave.id AS "waveId", wave.name AS "waveName", wave.status AS "waveStatus", wave.created_at AS "createdAt",
      ${byPendingAge || byConclusion ? 'wave.concluded_at AS "concludedAt",' : ''}
      ${byPendingAge ? 'wave.pending_days AS "pendingDays",' : ''}
      ${includeConfirmation ? 'wave.confirmed_at AS "confirmedAt",' : ''}
      ${byReacceptanceAge ? 'wave.reacceptance_days AS "reacceptanceDays",' : ''}
      latest.id AS "acceptanceId", latest.attestation_id AS "attestationId", latest.accepted_at AS "acceptedAt",
      ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      (SELECT count(*)::text FROM filtered) AS "filteredCount"
    FROM (SELECT 1) meta LEFT JOIN page wave ON true
    LEFT JOIN LATERAL (
      SELECT id, attestation_id, accepted_at FROM erp_rollout_pilot_acceptance
      WHERE company_id = $1 AND branch_id = $2 AND wave_id = wave.id ORDER BY accepted_at DESC, id DESC LIMIT 1
    ) latest ON true
    ORDER BY wave.created_at DESC, wave.id DESC`, [...keys, cursor ?? null, worklistPageSize + 1, waveStatus ?? null, selectedWave ?? null,
    createdFrom ?? null, createdTo ?? null, ...(byConclusion ? [concludedFrom ?? null, concludedTo ?? null] : []),
    ...(byPendingAge || byReacceptanceAge ? [pendingDays ?? reacceptanceDays] : []),
    ...(byAcceptance ? [acceptedFrom ?? null, acceptedTo ?? null] : []),
    ...(byConfirmation ? [confirmedFrom ?? null, confirmedTo ?? null] : [])]);
  if (!rows[0].cursorFound) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');

  const blockerCounts = new Map();
  const entries = [];
  const scanned = rows[0].waveId ? rows.slice(0, worklistPageSize) : [];
  for (const { cursorFound, filteredCount, attestationId, ...wave } of scanned) {
    const readiness = await readPilotAcceptanceReadiness(client, actor, wave.waveId);
    if (blocker !== undefined && !readiness.blockers.includes(blocker)) continue;
    const status = wave.acceptanceId
      ? latestAcceptanceValidity({ attestationId }, readiness).status
      : readiness.status === 'READY' ? 'READY_FOR_ACCEPTANCE' : 'BLOCKED';
    if (acceptanceStatus !== undefined && status !== acceptanceStatus) continue;
    pageSummary[status]++;
    for (const code of new Set(readiness.blockers)) blockerCounts.set(code, (blockerCounts.get(code) ?? 0) + 1);
    entries.push({ ...wave, attestationId, status, blockers: readiness.blockers, latestConfirmedId: readiness.latestConfirmedId });
  }
  return { schemaVersion: 1,
    filters: Object.fromEntries(Object.entries({ waveStatus, waveId: selectedWave, createdFrom, createdTo, concludedFrom, concludedTo,
      acceptedFrom, acceptedTo, confirmedFrom, confirmedTo, minimumPendingDays: pendingDays, minimumReacceptanceDays: reacceptanceDays,
      blocker, acceptanceStatus
    }).filter(([, value]) => value !== undefined)),
    entries, filteredCount: rows[0].filteredCount, pageSummary, pageBlockers: Object.fromEntries(blockerCounts),
    ...(blocker === undefined && acceptanceStatus === undefined ? {} : { scannedCount: scanned.length }),
    nextCursor: rows.length > worklistPageSize ? scanned.at(-1).waveId : null };
}

// The caller reads readiness and saves the accepted snapshot in a repeatable-read transaction.
export async function recordPilotAcceptance(client, actor, waveId, { attestationId, reason } = {}) {
  const keys = scope(actor, waveId, pilotAcceptanceApprovers);
  if (typeof attestationId !== 'string' || attestationId.length !== 36 || !uuid.test(attestationId)) {
    fail(400, 'Informe a conferência confirmada que fundamenta o aceite.', 'INVALID_PILOT_ACCEPTANCE_ATTESTATION');
  }
  const explanation = reasonText(reason);
  const readiness = await readPilotAcceptanceReadiness(client, actor, waveId);
  if (readiness.status !== 'READY' || readiness.latestConfirmedId !== attestationId.toLowerCase()) {
    fail(409, 'Atualize a prontidão e use a conferência confirmada vigente para registrar o aceite.', 'PILOT_ACCEPTANCE_NOT_READY');
  }
  const { rows: [acceptance] } = await client.query(`INSERT INTO erp_rollout_pilot_acceptance
    (company_id, branch_id, wave_id, id, attestation_id, readiness, reason, accepted_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (attestation_id) DO NOTHING RETURNING ${acceptanceColumns}`,
  [...keys, randomUUID(), attestationId, readiness, explanation, actor.id]);
  if (!acceptance) fail(409, 'Esta conferência já fundamenta um aceite interno.', 'PILOT_ACCEPTANCE_ALREADY_RECORDED');
  return acceptance;
}

export async function listEvidenceAttestationWorklist(client, actor, {
  cursor, waveStatus, reviewStatus, waveId, minimumPendingDays, pendingFrom, pendingTo,
} = {}) {
  const keys = branchScope(actor);
  validateRolloutWaveStatus(waveStatus);
  if (reviewStatus !== undefined && !['PENDING', 'NONE'].includes(reviewStatus)) {
    fail(400, 'Informe uma situação válida para a revisão da conferência.', 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_REVIEW_STATUS');
  }
  if (waveId !== undefined && (typeof waveId !== 'string' || waveId.length !== 36 || !uuid.test(waveId))) {
    fail(400, 'Informe o UUID completo da onda de implantação.', 'INVALID_EVIDENCE_ATTESTATION_WORKLIST_WAVE_ID');
  }
  const pendingDays = typeof minimumPendingDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minimumPendingDays)
    ? Number(minimumPendingDays) : minimumPendingDays;
  if (pendingDays !== undefined && (!Number.isInteger(pendingDays) || pendingDays < 0 || pendingDays > 3650 || reviewStatus === 'NONE')) {
    fail(400, 'Informe de 0 a 3650 dias completos para consultar solicitações ainda em revisão.',
      'INVALID_EVIDENCE_ATTESTATION_WORKLIST_AGE');
  }
  const byPendingDate = pendingFrom !== undefined || pendingTo !== undefined;
  if ((pendingFrom !== undefined && !isBusinessDate(pendingFrom)) || (pendingTo !== undefined && !isBusinessDate(pendingTo))
    || (pendingFrom && pendingTo && pendingFrom > pendingTo) || (byPendingDate && reviewStatus === 'NONE')) {
    fail(400, 'Informe um intervalo válido em UTC para solicitações ainda em revisão.',
      'INVALID_EVIDENCE_ATTESTATION_WORKLIST_PENDING_RANGE');
  }
  const selectedWave = waveId?.toLowerCase();
  const pendingReview = reviewStatus === undefined ? null : reviewStatus === 'PENDING';
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor)) fail(400, 'Informe um cursor válido para a fila.', 'INVALID_EVIDENCE_ATTESTATION_CURSOR');
    const { rowCount } = await client.query(`SELECT 1 FROM erp_rollout_wave
      WHERE company_id = $1 AND branch_id = $2 AND id = $3`, [...keys, cursor]);
    if (!rowCount) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  }
  const { rows } = await client.query(`WITH page AS (
      SELECT wave.id, wave.name, wave.status, wave.created_at, pending.id AS pending_id,
        pending.created_by AS pending_created_by, pending.created_at AS pending_created_at
      FROM erp_rollout_wave wave LEFT JOIN erp_rollout_evidence_attestation pending
        ON pending.company_id = $1 AND pending.branch_id = $2 AND pending.wave_id = wave.id AND pending.status = 'PENDING'
      WHERE wave.company_id = $1 AND wave.branch_id = $2 AND ($5::text IS NULL OR wave.status = $5)
        AND ($6::uuid IS NULL OR wave.id = $6)
        AND ($7::boolean IS NULL OR (pending.id IS NOT NULL) = $7)
        AND ($8::integer IS NULL OR pending.created_at <= statement_timestamp() - $8 * interval '24 hours')
        AND ($9::date IS NULL OR pending.created_at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
        AND ($10::date IS NULL OR pending.created_at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($3::uuid IS NULL OR (wave.created_at, wave.id) < (
        SELECT anchor.created_at, anchor.id FROM erp_rollout_wave anchor
        WHERE anchor.company_id = $1 AND anchor.branch_id = $2 AND anchor.id = $3))
      ORDER BY wave.created_at DESC, wave.id DESC LIMIT $4
    ) SELECT wave.id AS "waveId", wave.name AS "waveName", wave.status AS "waveStatus",
      confirmed.id AS "attestationId", confirmed.bundle, wave.pending_id AS "pendingAttestationId",
      wave.pending_created_by AS "pendingCreatedBy"
      ${pendingDays === undefined && !byPendingDate ? '' : `, wave.pending_created_at AS "pendingCreatedAt",
      floor(extract(epoch FROM statement_timestamp() - wave.pending_created_at) / 86400)::integer AS "pendingDays"`}
    FROM page wave LEFT JOIN LATERAL (
      SELECT id, bundle FROM erp_rollout_evidence_attestation
      WHERE company_id = $1 AND branch_id = $2 AND wave_id = wave.id AND status = 'CONFIRMED'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) confirmed ON true
    ORDER BY wave.created_at DESC, wave.id DESC`,
  [...keys, cursor ?? null, worklistPageSize + 1, waveStatus ?? null, selectedWave ?? null, pendingReview, pendingDays ?? null,
    pendingFrom ?? null, pendingTo ?? null]);

  const entries = [];
  const page = rows.slice(0, worklistPageSize);
  const summary = {
    byStatus: { CURRENT: 0, OUTDATED: 0, INDETERMINATE: 0, NO_CONFIRMED_ATTESTATION: 0 },
    pendingReview: 0,
  };
  for (const { bundle, ...wave } of page) {
    if (wave.pendingAttestationId) summary.pendingReview++;
    if (!bundle) {
      summary.byStatus.NO_CONFIRMED_ATTESTATION++;
      entries.push({ ...wave, status: 'NO_CONFIRMED_ATTESTATION', changedSections: [], partialSections: [] });
      continue;
    }
    const frozen = { id: wave.attestationId, waveId: wave.waveId, status: 'CONFIRMED', bundle, gaps: bundle.gaps };
    const { status, changedSections, partialSections } = compareBundles(frozen, await getCutoverEvidenceBundle(client, actor, wave.waveId));
    summary.byStatus[status]++;
    if (status !== 'CURRENT' || wave.pendingAttestationId) entries.push({ ...wave, status, changedSections, partialSections });
  }
  const filters = Object.fromEntries(Object.entries({
    waveStatus, reviewStatus, waveId: selectedWave, minimumPendingDays: pendingDays, pendingFrom, pendingTo,
  }).filter(([, value]) => value !== undefined));
  return { entries, scannedCount: page.length, summary, nextCursor: rows.length > worklistPageSize ? page.at(-1).waveId : null,
    ...(Object.keys(filters).length ? { filters } : {}) };
}

export async function exportEvidenceAttestationWorklist(client, actor, filters) {
  const page = await listEvidenceAttestationWorklist(client, actor, filters);
  return { schemaVersion: 1, ...page };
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
