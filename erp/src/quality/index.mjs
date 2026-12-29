import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { lockActiveQualitySpecification } from './specifications.mjs';

const readRoles = new Set(['quality_inspector', 'quality_manager', 'quality_operator']);
const treatmentActionRoles = {
  assign: new Set(['quality_manager']),
  resolve: new Set(['quality_manager', 'quality_operator']),
};
const inspectionLimit = 100;
const resolutionTargetStatuses = ['PENDING_ON_TIME', 'PENDING_OVERDUE', 'RESOLVED_ON_TIME', 'RESOLVED_LATE'];
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const cursorTimePattern = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/;
const inspectionColumns = (referenceAt = 'statement_timestamp()') => `i.id, i.company_id, i.branch_id, i.production_order_id, i.sku,
  i.produced_quantity, i.inspected_quantity, i.defective_quantity, i.result, i.observations, i.inspector_id, i.inspected_at,
  i.specification_id, i.specification_revision, i.min_sample_quantity, i.max_defective_quantity,
  t.status AS treatment_status, t.owner_id, t.action_plan, t.assigned_by, t.assigned_at,
  t.resolution, t.resolved_by, t.resolved_at,
  CASE WHEN t.status IN ('OPEN', 'ASSIGNED')
    THEN greatest(0, floor(extract(epoch FROM ${referenceAt} - i.inspected_at) / 86400))::int END AS pending_days,
  CASE WHEN t.status = 'ASSIGNED'
    THEN greatest(0, floor(extract(epoch FROM ${referenceAt} - t.assigned_at) / 86400))::int END AS assigned_days`;

const treatmentAtCutoff = `LEFT JOIN LATERAL (
       SELECT status, owner_id, action_plan, assigned_by, assigned_at, resolution, resolved_by, resolved_at
       FROM erp_quality_treatment WHERE clock.cutoff IS NULL AND inspection_id = i.id
       UNION ALL
       SELECT CASE latest.action WHEN 'OPEN' THEN 'OPEN' WHEN 'ASSIGN' THEN 'ASSIGNED' WHEN 'RESOLVE' THEN 'RESOLVED' END,
         assignment.owner_id, assignment.note, assignment.actor_id, assignment.occurred_at,
         CASE WHEN latest.action = 'RESOLVE' THEN latest.note END,
         CASE WHEN latest.action = 'RESOLVE' THEN latest.actor_id END,
         CASE WHEN latest.action = 'RESOLVE' THEN latest.occurred_at END
       FROM (
         SELECT id, action, note, actor_id, occurred_at FROM erp_quality_treatment_event
         WHERE inspection_id = i.id AND occurred_at < clock.cutoff
         ORDER BY occurred_at DESC, id DESC LIMIT 1
       ) latest LEFT JOIN LATERAL (
         SELECT owner_id, note, actor_id, occurred_at FROM erp_quality_treatment_event
         WHERE inspection_id = i.id AND action = 'ASSIGN' AND (occurred_at, id) <= (latest.occurred_at, latest.id)
         ORDER BY occurred_at DESC, id DESC LIMIT 1
       ) assignment ON latest.action IN ('ASSIGN', 'RESOLVE')
     ) t ON true`;

const reportingClock = parameter => `SELECT ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff,
  coalesce(((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') - interval '1 microsecond', statement_timestamp()) AS reference_at`;

function validateInspectionCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_QUALITY_INSPECTION_CUTOFF');
  }
}

function authorize(actor, roles = readRoles) {
  if (!roles.has(actor?.role) || !actor?.id || !actor?.companyId || !actor?.branchId) {
    fail(403, 'O perfil não tem autorização para esta ação de qualidade.', 'QUALITY_ACCESS_DENIED');
  }
}

function identifier(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_QUALITY_IDENTIFIER');
  return value;
}

function quantity(value, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail(400, 'Informe quantidades inteiras de inspeção válidas.', 'INVALID_INSPECTION_QUANTITY');
  }
  return value;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_QUALITY_INPUT');
  }
  return value.trim();
}

function inspection(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, productionOrderId: row.production_order_id, sku: row.sku,
    producedQuantity: Number(row.produced_quantity), inspectedQuantity: Number(row.inspected_quantity), defectiveQuantity: Number(row.defective_quantity),
    result: row.result, observations: row.observations, inspectorId: row.inspector_id, inspectedAt: row.inspected_at,
    specification: specificationSnapshot(row),
    ...(row.excess_defects == null ? {} : { excessDefects: row.excess_defects }),
    treatment: row.treatment_status === null ? null : {
      status: row.treatment_status, ownerId: row.owner_id, actionPlan: row.action_plan, assignedBy: row.assigned_by,
      assignedAt: row.assigned_at, resolution: row.resolution, resolvedBy: row.resolved_by, resolvedAt: row.resolved_at,
      pendingDays: row.pending_days, assignedDays: row.assigned_days,
      ...(row.assignment_count == null ? {} : { assignmentCount: row.assignment_count }),
      ...(row.resolution_hours == null ? {} : { resolutionHours: row.resolution_hours }),
      ...(row.resolution_target_status == null ? {} : { resolutionTargetStatus: row.resolution_target_status }),
    },
  };
}

function specificationSnapshot(row) {
  if (!row.specification_id) return null;
  return { id: row.specification_id, revision: row.specification_revision, minSampleQuantity: Number(row.min_sample_quantity),
    maxDefectiveQuantity: Number(row.max_defective_quantity) };
}

async function treatmentEvent(client, id, action, actorId, ownerId = null, note = null) {
  await client.query(
    `INSERT INTO erp_quality_treatment_event (inspection_id, action, actor_id, owner_id, note, occurred_at)
     SELECT i.id, $2, $3, $4, $5, CASE $2
       WHEN 'OPEN' THEN i.inspected_at WHEN 'ASSIGN' THEN t.assigned_at WHEN 'RESOLVE' THEN t.resolved_at END
     FROM erp_quality_inspection i JOIN erp_quality_treatment t ON t.inspection_id = i.id
     WHERE i.id = $1`, [id, action, actorId, ownerId, note],
  );
}

export async function getInspection(db, actor, id, { asOf } = {}) {
  authorize(actor);
  validateInspectionCutoff(asOf);
  const { rows: [row] } = await db.query(
    `WITH reporting_clock AS (${reportingClock('$4')})
     SELECT ${inspectionColumns('clock.reference_at')},
       coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id, 'ownerId', e.owner_id,
         'note', e.note, 'occurredAt', e.occurred_at) ORDER BY e.id)
       FROM erp_quality_treatment_event e WHERE e.inspection_id = i.id
         AND (clock.cutoff IS NULL OR e.occurred_at < clock.cutoff)), '[]'::jsonb) AS treatment_history
     FROM erp_quality_inspection i CROSS JOIN reporting_clock clock
     ${treatmentAtCutoff}
     WHERE i.id = $1 AND i.company_id = $2 AND i.branch_id = $3 AND (clock.cutoff IS NULL OR i.inspected_at < clock.cutoff)`,
    [identifier(id), actor.companyId, actor.branchId, asOf ?? null],
  );
  if (!row) fail(404, 'Inspeção não encontrada nesta filial.', 'QUALITY_INSPECTION_NOT_FOUND');
  return { ...inspection(row), treatmentHistory: row.treatment_history, ...(asOf === undefined ? {} : { asOf }) };
}

export async function verifyCorrectiveTreatment(db, actor, id, { asOf, treatmentActions } = {}) {
  const { id: inspectionId, result, treatment, inspectorId, treatmentHistory: events } = await getInspection(db, actor, id, { asOf });
  if (treatmentActions !== undefined && treatmentActions !== '1') {
    fail(400, 'Use treatmentActions=1 para consultar as ações corretivas disponíveis.', 'INVALID_QUALITY_TREATMENT_ACTIONS');
  }
  const issues = new Set();
  let expectedStatus = null;
  let assignment;
  let resolution;
  let assignmentCount = 0;
  let previousTime = -Infinity;

  for (const event of events) {
    const time = Date.parse(event.occurredAt);
    if (!Number.isFinite(time) || time < previousTime) issues.add('EVENT_TIME_OUT_OF_ORDER');
    previousTime = time;
    switch (event.action) {
      case 'OPEN':
        if (expectedStatus !== null) issues.add('UNEXPECTED_TRANSITION');
        if (event.actorId !== inspectorId) issues.add('OPENING_AUTHOR_MISMATCH');
        expectedStatus = 'OPEN';
        break;
      case 'ASSIGN':
        if (!['OPEN', 'ASSIGNED'].includes(expectedStatus)) issues.add('UNEXPECTED_TRANSITION');
        assignment = event;
        assignmentCount++;
        expectedStatus = 'ASSIGNED';
        break;
      case 'RESOLVE':
        if (expectedStatus !== 'ASSIGNED') issues.add('UNEXPECTED_TRANSITION');
        if (!assignment || event.actorId !== assignment.ownerId || event.ownerId !== assignment.ownerId) {
          issues.add('RESOLUTION_OWNER_MISMATCH');
        }
        resolution = event;
        expectedStatus = 'RESOLVED';
        break;
    }
  }

  const status = treatment?.status ?? null;
  if (Boolean(treatment) !== (result === 'FAIL')) issues.add('TREATMENT_RESULT_MISMATCH');
  if (status !== expectedStatus) issues.add('TREATMENT_STATUS_MISMATCH');
  if (assignment && (assignment.actorId !== treatment?.assignedBy || assignment.ownerId !== treatment?.ownerId
      || assignment.note !== treatment?.actionPlan || Date.parse(assignment.occurredAt) < Date.parse(treatment.assignedAt))) {
    issues.add('ASSIGNMENT_SNAPSHOT_MISMATCH');
  }
  if (resolution && (resolution.actorId !== treatment?.resolvedBy || resolution.note !== treatment?.resolution
      || Date.parse(resolution.occurredAt) < Date.parse(treatment.resolvedAt))) {
    issues.add('RESOLUTION_SNAPSHOT_MISMATCH');
  }
  const elapsedMinutes = (start, end) => {
    const elapsed = Date.parse(end?.occurredAt) - Date.parse(start?.occurredAt);
    return Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 60000) : null;
  };
  const report = { schemaVersion: 1, inspectionId, status, assignmentCount, issues: [...issues], events, ...(asOf === undefined ? {} : { asOf }),
    minutesToResolve: status === 'RESOLVED' && !issues.size ? elapsedMinutes(events[0], resolution) : null };
  if (treatmentActions === undefined) return report;
  return { ...report, treatmentActions: Object.fromEntries(Object.keys(treatmentActionRoles).map(action => {
    const blocker = asOf ? 'QUALITY_TREATMENT_HISTORICAL_READ_ONLY' : treatmentActionBlocker(actor, treatment, action);
    return [action, { allowed: blocker === null, blocker }];
  })) };
}

export async function compareInspectionSpecification(db, actor, id, { asOf } = {}) {
  authorize(actor);
  validateInspectionCutoff(asOf);
  const { rows: [row] } = await db.query(`WITH boundary AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
    SELECT i.id, i.sku, i.inspected_quantity, i.defective_quantity, i.result,
    i.specification_id, i.specification_revision, i.min_sample_quantity, i.max_defective_quantity,
    current_spec.id AS current_id, current_spec.revision AS current_revision,
    current_spec.min_sample_quantity AS current_minimum, current_spec.max_defective_quantity AS current_tolerance
    FROM erp_quality_inspection i CROSS JOIN boundary
    LEFT JOIN erp_quality_specification current_spec ON current_spec.company_id = i.company_id
      AND current_spec.branch_id = i.branch_id AND current_spec.sku = i.sku
      AND ((ends_at IS NULL AND current_spec.status = 'ACTIVE')
        OR (current_spec.activated_at < ends_at AND (current_spec.retired_at IS NULL OR current_spec.retired_at >= ends_at)))
    WHERE i.id = $1 AND i.company_id = $2 AND i.branch_id = $3 AND (ends_at IS NULL OR i.inspected_at < ends_at)`,
  [identifier(id), actor.companyId, actor.branchId, asOf ?? null]);
  if (!row) fail(404, 'Inspeção não encontrada nesta filial.', 'QUALITY_INSPECTION_NOT_FOUND');

  const recordedSpecification = specificationSnapshot(row);
  const currentSpecification = specificationSnapshot({
    specification_id: row.current_id, specification_revision: row.current_revision,
    min_sample_quantity: row.current_minimum, max_defective_quantity: row.current_tolerance,
  });
  const criteria = specification => ({ minSampleQuantity: specification?.minSampleQuantity ?? 1,
    maxDefectiveQuantity: specification?.maxDefectiveQuantity ?? 0 });
  const recordedCriteria = criteria(recordedSpecification);
  const currentCriteria = criteria(currentSpecification);
  const inspectedQuantity = Number(row.inspected_quantity);
  const defectiveQuantity = Number(row.defective_quantity);
  let simulatedResult = 'INSUFFICIENT_SAMPLE';
  if (inspectedQuantity >= currentCriteria.minSampleQuantity) {
    simulatedResult = defectiveQuantity <= currentCriteria.maxDefectiveQuantity ? 'PASS' : 'FAIL';
  }
  const comparison = recordedSpecification?.id === currentSpecification?.id ? 'UNCHANGED'
    : !recordedSpecification ? 'ACTIVATED' : !currentSpecification ? 'RETIRED' : 'REVISED';
  return { schemaVersion: 1, inspectionId: row.id, sku: row.sku, inspectedQuantity, defectiveQuantity, comparison,
    ...(asOf === undefined ? {} : { asOf }),
    recorded: { specificationId: recordedSpecification?.id ?? null, revision: recordedSpecification?.revision ?? null,
      ...recordedCriteria, result: row.result },
    current: { specificationId: currentSpecification?.id ?? null, revision: currentSpecification?.revision ?? null,
      ...currentCriteria, simulatedResult },
  };
}

export async function readInspectionSpecificationUsage(db, actor, { inspectedFrom, inspectedTo, sku, result, specification, asOf, offset = '0' } = {}) {
  authorize(actor);
  if (!isBusinessDate(inspectedFrom) || !isBusinessDate(inspectedTo) || inspectedFrom > inspectedTo
      || Date.parse(inspectedTo) - Date.parse(inspectedFrom) > 365 * 86_400_000) {
    fail(400, 'Informe um intervalo de até 366 dias de inspeção em UTC.', 'INVALID_QUALITY_INSPECTION_DATES');
  }
  validateInspectionCutoff(asOf);
  const selectedSku = inspectionSku(sku);
  validateInspectionResult(result);
  const criterion = inspectionCriterion(specification);
  const position = Number(offset);
  if (String(position) !== offset || !Number.isInteger(position) || position < 0 || position > 2147483647) {
    fail(400, 'Informe um deslocamento de página válido.', 'INVALID_QUALITY_USAGE_OFFSET');
  }
  const aggregates = `count(*)::text AS "inspectionCount", count(*) FILTER (WHERE result = 'FAIL')::text AS "failedInspectionCount",
    coalesce(sum(inspected_quantity), 0)::text AS "inspectedQuantity",
    coalesce(sum(defective_quantity), 0)::text AS "defectiveQuantity",
    count(*) FILTER (WHERE treatment_pending)::text AS "pendingTreatmentCount"`;
  const { rows: [report] } = await db.query(`WITH clock AS (
      SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
    ), selected AS (
      SELECT i.sku, i.specification_id, i.specification_revision, i.min_sample_quantity, i.max_defective_quantity,
        i.result, i.inspected_quantity, i.defective_quantity,
        CASE WHEN clock.cutoff IS NULL THEN t.status IN ('OPEN', 'ASSIGNED')
          ELSE latest.action IN ('OPEN', 'ASSIGN') END AS treatment_pending
      FROM erp_quality_inspection i CROSS JOIN clock
      LEFT JOIN erp_quality_treatment t ON clock.cutoff IS NULL AND t.inspection_id = i.id
      LEFT JOIN LATERAL (
        SELECT action FROM erp_quality_treatment_event
        WHERE inspection_id = i.id AND occurred_at < clock.cutoff
        ORDER BY occurred_at DESC, id DESC LIMIT 1
      ) latest ON true
      WHERE i.company_id = $1 AND i.branch_id = $2 AND ($3::text IS NULL OR i.sku = $3)
        AND i.inspected_at >= ($4::date::timestamp AT TIME ZONE 'UTC')
        AND i.inspected_at < (($5::date + 1)::timestamp AT TIME ZONE 'UTC')
        AND (clock.cutoff IS NULL OR i.inspected_at < clock.cutoff)
        AND ($8::text IS NULL OR i.result = $8)
        AND (NOT $9::boolean OR i.specification_id IS NULL)
        AND ($10::uuid IS NULL OR i.specification_id = $10)
    ), grouped AS (
      SELECT sku, specification_id AS "specificationId", specification_revision AS revision,
        coalesce(min_sample_quantity, 1)::text AS "minSampleQuantity",
        coalesce(max_defective_quantity, 0)::text AS "maxDefectiveQuantity", ${aggregates}
      FROM selected GROUP BY sku, specification_id, specification_revision, min_sample_quantity, max_defective_quantity
    ), page AS (
      SELECT * FROM grouped ORDER BY sku, revision NULLS FIRST, "specificationId", "minSampleQuantity", "maxDefectiveQuantity"
      OFFSET $6 LIMIT $7
    ), summary AS (
      SELECT ${aggregates}, (SELECT count(*)::text FROM grouped) AS "groupCount" FROM selected
    )
    SELECT to_jsonb(summary) AS summary, ARRAY(SELECT to_jsonb(page) FROM page ORDER BY sku, revision NULLS FIRST,
      "specificationId", "minSampleQuantity", "maxDefectiveQuantity") AS groups FROM summary`,
  [actor.companyId, actor.branchId, selectedSku ?? null, inspectedFrom, inspectedTo, position, inspectionLimit,
    result ?? null, criterion === 'DEFAULT', criterion === 'DEFAULT' ? null : criterion ?? null, asOf ?? null]);
  const next = position + report.groups.length;
  return { schemaVersion: 1, filters: { inspectedFrom, inspectedTo, sku: selectedSku ?? null, offset: position,
    ...(result === undefined ? {} : { result }), ...(criterion === undefined ? {} : { specification: criterion }),
    ...(asOf === undefined ? {} : { asOf }) },
    pageSize: inspectionLimit, ...report,
    nextOffset: BigInt(next) < BigInt(report.summary.groupCount) ? next : null };
}

function inspectionSku(sku) {
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120 || sku.includes('\0'))) {
    fail(400, 'Informe o SKU completo da inspeção.', 'INVALID_QUALITY_INSPECTION_SKU');
  }
  return sku?.trim();
}

function validateInspectionResult(result) {
  if (result !== undefined && !['PASS', 'FAIL'].includes(result)) {
    fail(400, 'Informe PASS ou FAIL para filtrar as inspeções por resultado.', 'INVALID_QUALITY_INSPECTION_RESULT');
  }
}

function inspectionCriterion(specification) {
  if (specification === undefined) return undefined;
  const criterion = typeof specification === 'string' ? specification.trim() : '';
  if (criterion.toUpperCase() === 'DEFAULT') return 'DEFAULT';
  if (criterion.length !== 36 || !uuidPattern.test(criterion)) {
    fail(400, 'Informe o UUID da revisão registrada ou DEFAULT para o critério padrão.', 'INVALID_QUALITY_INSPECTION_SPECIFICATION');
  }
  return criterion.toLowerCase();
}

async function readInspectionList(db, actor, {
  productionOrderId, inspectionId, result, sku, treatmentStatus, treatmentOwnerId, inspectedFrom, inspectedTo,
  pendingDays, assignedDays, assignedFrom, assignedTo, resolvedFrom, resolvedTo, limit, cursor, specification, sampleCoverage, assignmentScope,
  minExcessDefects, minResolutionHours, maxResolutionHours, targetResolutionHours, resolutionTargetStatus,
  minDefectRateBps, maxDefectRateBps, asOf,
} = {}) {
  authorize(actor);
  validateInspectionResult(result);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_QUALITY_INSPECTION_CUTOFF');
  }
  if (sampleCoverage !== undefined && !['AT_MINIMUM', 'ABOVE_MINIMUM'].includes(sampleCoverage)) {
    fail(400, 'Selecione um recorte válido de tamanho da amostra.', 'INVALID_QUALITY_SAMPLE_COVERAGE');
  }
  const minimumExcess = typeof minExcessDefects === 'string' && /^[1-9][0-9]{0,15}$/.test(minExcessDefects) ? Number(minExcessDefects) : null;
  if (minExcessDefects !== undefined && (!Number.isSafeInteger(minimumExcess) || String(minimumExcess) !== minExcessDefects)) {
    fail(400, 'Informe um mínimo inteiro positivo de unidades acima da tolerância.', 'INVALID_QUALITY_MIN_EXCESS_DEFECTS');
  }
  for (const bound of [minDefectRateBps, maxDefectRateBps]) {
    if (bound !== undefined && (typeof bound !== 'string' || !/^(?:0|[1-9][0-9]{0,4})$/.test(bound)
        || bound !== bound.trim() || Number(bound) > 10000)) {
      fail(400, 'Informe limites inteiros de 0 a 10000 pontos-base para a taxa de defeitos.', 'INVALID_QUALITY_DEFECT_RATE_RANGE');
    }
  }
  const minimumRate = minDefectRateBps === undefined ? null : Number(minDefectRateBps);
  const maximumRate = maxDefectRateBps === undefined ? null : Number(maxDefectRateBps);
  if (minimumRate !== null && maximumRate !== null && minimumRate > maximumRate) {
    fail(400, 'A taxa mínima deve ser menor ou igual à taxa máxima.', 'INVALID_QUALITY_DEFECT_RATE_RANGE');
  }
  if (treatmentStatus !== undefined && !['OPEN', 'ASSIGNED', 'RESOLVED'].includes(treatmentStatus)) {
    fail(400, 'Informe uma situação válida para filtrar o tratamento corretivo.', 'INVALID_QUALITY_TREATMENT_STATUS');
  }
  if (assignmentScope !== undefined && !['ALL', 'UNASSIGNED', 'ASSIGNED_ONCE', 'REASSIGNED'].includes(assignmentScope)) {
    fail(400, 'Selecione um histórico de atribuições válido.', 'INVALID_QUALITY_ASSIGNMENT_SCOPE');
  }
  const selectedSku = inspectionSku(sku);
  const criterion = inspectionCriterion(specification);
  const defaultCriteria = criterion === 'DEFAULT';
  if (treatmentOwnerId !== undefined && (typeof treatmentOwnerId !== 'string' || !treatmentOwnerId.trim()
      || treatmentOwnerId.trim().length > 120 || treatmentOwnerId.includes('\0'))) {
    fail(400, 'Informe a identificação completa do responsável pelo tratamento.', 'INVALID_QUALITY_TREATMENT_OWNER_FILTER');
  }
  if ((inspectedFrom !== undefined && !isBusinessDate(inspectedFrom)) || (inspectedTo !== undefined && !isBusinessDate(inspectedTo))
      || (inspectedFrom && inspectedTo && inspectedFrom > inspectedTo)) {
    fail(400, 'Informe um intervalo válido de datas de inspeção em UTC.', 'INVALID_QUALITY_INSPECTION_DATES');
  }
  if ((resolvedFrom !== undefined && !isBusinessDate(resolvedFrom)) || (resolvedTo !== undefined && !isBusinessDate(resolvedTo))
      || (resolvedFrom && resolvedTo && resolvedFrom > resolvedTo)) {
    fail(400, 'Informe um intervalo válido de datas de resolução em UTC.', 'INVALID_QUALITY_RESOLUTION_WINDOW');
  }
  for (const bound of [minResolutionHours, maxResolutionHours]) {
    if (bound !== undefined && (typeof bound !== 'string' || !/^(?:0|[1-9][0-9]{0,4})$/.test(bound)
        || bound.trim() !== bound || Number(bound) > 87600)) {
      fail(400, 'Informe limites inteiros entre 0 e 87600 horas completas até a resolução.', 'INVALID_QUALITY_RESOLUTION_HOURS');
    }
  }
  const minimumResolution = minResolutionHours === undefined ? null : Number(minResolutionHours);
  const maximumResolution = maxResolutionHours === undefined ? null : Number(maxResolutionHours);
  if (minimumResolution !== null && maximumResolution !== null && minimumResolution > maximumResolution) {
    fail(400, 'O mínimo de horas até a resolução deve ser menor ou igual ao máximo.', 'INVALID_QUALITY_RESOLUTION_HOURS');
  }
  const resolutionHoursTarget = targetResolutionHours === undefined ? null : Number(targetResolutionHours);
  if (resolutionHoursTarget !== null && (String(resolutionHoursTarget) !== targetResolutionHours
      || !Number.isInteger(resolutionHoursTarget) || resolutionHoursTarget < 1 || resolutionHoursTarget > 87600)) {
    fail(400, 'Informe uma meta de 1 a 87600 horas para a resolução.', 'INVALID_QUALITY_RESOLUTION_TARGET');
  }
  if (resolutionTargetStatus !== undefined
      && (resolutionHoursTarget === null || !resolutionTargetStatuses.includes(resolutionTargetStatus))) {
    fail(400, 'Informe uma meta de resolução e uma situação válida para o filtro.', 'INVALID_QUALITY_RESOLUTION_TARGET_STATUS');
  }
  if ((assignedFrom !== undefined && !isBusinessDate(assignedFrom)) || (assignedTo !== undefined && !isBusinessDate(assignedTo))
      || (assignedFrom && assignedTo && assignedFrom > assignedTo)) {
    fail(400, 'Informe um intervalo válido de datas de atribuição em UTC.', 'INVALID_QUALITY_ASSIGNMENT_WINDOW');
  }
  const minimumPendingDays = pendingDays === undefined ? null : Number(pendingDays);
  if (minimumPendingDays !== null && (String(minimumPendingDays) !== pendingDays || !Number.isInteger(minimumPendingDays)
      || minimumPendingDays < 0 || minimumPendingDays > 3650)) {
    fail(400, 'Informe uma idade mínima entre 0 e 3650 dias para o tratamento pendente.', 'INVALID_QUALITY_PENDING_DAYS');
  }
  const minimumAssignedDays = assignedDays === undefined ? null : Number(assignedDays);
  if (minimumAssignedDays !== null && (String(minimumAssignedDays) !== assignedDays || !Number.isInteger(minimumAssignedDays)
      || minimumAssignedDays < 0 || minimumAssignedDays > 3650)) {
    fail(400, 'Informe uma idade mínima entre 0 e 3650 dias para a atribuição atual.', 'INVALID_QUALITY_ASSIGNED_DAYS');
  }
  const pageSize = limit === undefined ? inspectionLimit : Number(limit);
  if (limit !== undefined && (String(pageSize) !== limit || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > inspectionLimit)) {
    fail(400, 'Informe um limite de 1 a 100 inspeções.', 'INVALID_QUALITY_INSPECTION_LIMIT');
  }
  let cursorAt = null;
  let cursorId = null;
  if (cursor !== undefined) {
    const parts = typeof cursor === 'string' && cursor.length === 64 ? cursor.split('|') : [];
    if (parts.length !== 2 || !cursorTimePattern.test(parts[0]) || !isBusinessDate(parts[0].slice(0, 10))
        || !uuidPattern.test(parts[1])) {
      fail(400, 'Informe um cursor válido para consultar as inspeções.', 'INVALID_QUALITY_INSPECTION_CURSOR');
    }
    cursorAt = parts[0];
    cursorId = parts[1].toLowerCase();
  }
  const paginated = limit !== undefined || cursor !== undefined;
  const filters = {
    productionOrderId: productionOrderId === undefined ? null : identifier(productionOrderId),
    result: result ?? null,
    ...(inspectionId === undefined ? {} : { inspectionId: identifier(inspectionId).toLowerCase() }),
    ...(selectedSku === undefined ? {} : { sku: selectedSku }),
    ...(criterion === undefined ? {} : { specification: criterion }),
    ...(sampleCoverage === undefined ? {} : { sampleCoverage }),
    ...(minimumExcess === null ? {} : { minExcessDefects: minimumExcess }),
    ...(minimumRate === null ? {} : { minDefectRateBps: minimumRate }),
    ...(maximumRate === null ? {} : { maxDefectRateBps: maximumRate }),
    ...(treatmentStatus === undefined ? {} : { treatmentStatus }),
    ...(treatmentOwnerId === undefined ? {} : { treatmentOwnerId: treatmentOwnerId.trim() }),
    ...(inspectedFrom === undefined ? {} : { inspectedFrom }),
    ...(inspectedTo === undefined ? {} : { inspectedTo }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(resolvedFrom === undefined ? {} : { resolvedFrom }),
    ...(resolvedTo === undefined ? {} : { resolvedTo }),
    ...(minimumResolution === null ? {} : { minResolutionHours: minimumResolution }),
    ...(maximumResolution === null ? {} : { maxResolutionHours: maximumResolution }),
    ...(resolutionHoursTarget === null ? {} : { targetResolutionHours: resolutionHoursTarget }),
    ...(resolutionTargetStatus === undefined ? {} : { resolutionTargetStatus }),
    ...(assignedFrom === undefined ? {} : { assignedFrom }),
    ...(assignedTo === undefined ? {} : { assignedTo }),
    ...(assignmentScope === undefined ? {} : { assignmentScope }),
    ...(minimumPendingDays === null ? {} : { pendingDays: minimumPendingDays }),
    ...(minimumAssignedDays === null ? {} : { assignedDays: minimumAssignedDays }),
    ...(paginated ? { limit: pageSize } : {}),
    ...(cursorAt ? { cursor: `${cursorAt}|${cursorId}` } : {}),
  };
  const { rows } = await db.query(
    `WITH reporting_clock AS (${reportingClock('$30')}), scoped AS (
     SELECT i.id, i.result, i.inspected_quantity, i.defective_quantity, i.inspected_at, t.status AS treatment_status,
       t.owner_id, t.action_plan, t.assigned_by, t.assigned_at, t.resolution, t.resolved_by, t.resolved_at,
       CASE WHEN $24::bigint IS NOT NULL THEN i.defective_quantity - coalesce(i.max_defective_quantity, 0) END AS excess_defects,
       timing.resolution_hours,
       CASE WHEN $26::int IS NOT NULL THEN CASE
         WHEN t.status = 'RESOLVED' AND t.resolved_at >= i.inspected_at THEN
           CASE WHEN t.resolved_at <= deadline.expires_at THEN 'RESOLVED_ON_TIME' ELSE 'RESOLVED_LATE' END
         WHEN t.status IN ('OPEN', 'ASSIGNED') THEN
           CASE WHEN clock.reference_at <= deadline.expires_at THEN 'PENDING_ON_TIME' ELSE 'PENDING_OVERDUE' END
       END END AS resolution_target_status
     FROM erp_quality_inspection i CROSS JOIN reporting_clock clock
     ${treatmentAtCutoff}
     CROSS JOIN LATERAL (SELECT CASE WHEN ($25::int IS NOT NULL OR $31::int IS NOT NULL)
       AND t.status = 'RESOLVED' AND t.resolved_at >= i.inspected_at
       THEN floor(extract(epoch FROM t.resolved_at - i.inspected_at) / 3600)::bigint END AS resolution_hours) timing
     CROSS JOIN LATERAL (SELECT i.inspected_at + $26::int * interval '1 hour' AS expires_at) deadline
     WHERE i.company_id = $1 AND i.branch_id = $2 AND ($3::uuid IS NULL OR i.production_order_id = $3)
       AND ($4::text IS NULL OR i.result = $4)
       AND ($6::text IS NULL OR i.sku = $6) AND ($7::text IS NULL OR t.status = $7)
       AND ($8::text IS NULL OR t.owner_id = $8)
       AND ($9::date IS NULL OR i.inspected_at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
       AND ($10::date IS NULL OR i.inspected_at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND (clock.cutoff IS NULL OR i.inspected_at < clock.cutoff)
       AND ($11::uuid IS NULL OR i.id = $11)
       AND ($14::int IS NULL OR (t.status IN ('OPEN', 'ASSIGNED')
         AND ($14 = 0 OR i.inspected_at <= clock.reference_at - $14 * interval '24 hours')))
       AND (NOT $15::boolean OR i.specification_id IS NULL)
       AND ($16::uuid IS NULL OR i.specification_id = $16)
       AND ($17::int IS NULL OR (t.status = 'ASSIGNED'
         AND ($17 = 0 OR t.assigned_at <= clock.reference_at - $17 * interval '24 hours')))
       AND ($18::date IS NULL OR t.resolved_at >= ($18::date::timestamp AT TIME ZONE 'UTC'))
       AND ($19::date IS NULL OR t.resolved_at < (($19::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($20::date IS NULL OR t.assigned_at >= ($20::date::timestamp AT TIME ZONE 'UTC'))
       AND ($21::date IS NULL OR t.assigned_at < (($21::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($22::text IS NULL
         OR ($22 = 'AT_MINIMUM' AND i.inspected_quantity = coalesce(i.min_sample_quantity, 1))
         OR ($22 = 'ABOVE_MINIMUM' AND i.inspected_quantity > coalesce(i.min_sample_quantity, 1)))
       AND ($24::bigint IS NULL OR i.defective_quantity - coalesce(i.max_defective_quantity, 0) >= $24)
       AND ($25::int IS NULL OR timing.resolution_hours >= $25)
       AND ($31::int IS NULL OR timing.resolution_hours <= $31)
       AND ($28::int IS NULL OR i.defective_quantity::numeric * 10000 >= i.inspected_quantity::numeric * $28)
       AND ($29::int IS NULL OR i.defective_quantity::numeric * 10000 <= i.inspected_quantity::numeric * $29)
    ), target_filtered AS (
      SELECT * FROM scoped WHERE $27::text IS NULL OR resolution_target_status = $27
    ), assignment_counts AS (
      SELECT e.inspection_id, count(*) AS assignments
      FROM erp_quality_treatment_event e JOIN target_filtered ON target_filtered.id = e.inspection_id
      CROSS JOIN reporting_clock clock
      WHERE $23::text IS NOT NULL AND e.action = 'ASSIGN' AND (clock.cutoff IS NULL OR e.occurred_at < clock.cutoff)
      GROUP BY e.inspection_id
    ), classified AS (
      SELECT target_filtered.*, CASE WHEN $23::text IS NOT NULL AND treatment_status IS NOT NULL
        THEN coalesce(assignments, 0) END AS assignment_count
      FROM target_filtered LEFT JOIN assignment_counts ON assignment_counts.inspection_id = target_filtered.id
    ), selected AS (
      SELECT * FROM classified
      WHERE $23::text IS NULL OR $23 = 'ALL'
        OR ($23 = 'UNASSIGNED' AND assignment_count = 0)
        OR ($23 = 'ASSIGNED_ONCE' AND assignment_count = 1)
        OR ($23 = 'REASSIGNED' AND assignment_count > 1)
    ), page AS (
      SELECT id, assignment_count::text, excess_defects::text, resolution_hours::text, resolution_target_status,
        treatment_status AS status, owner_id, action_plan, assigned_by, assigned_at, resolution, resolved_by, resolved_at
      FROM selected
      WHERE ($12::timestamptz IS NULL OR (inspected_at, id) < ($12::timestamptz, $13::uuid))
      ORDER BY inspected_at DESC, id DESC LIMIT $5
    ), totals AS (
      SELECT result, treatment_status AS "treatmentStatus", count(*)::text AS "inspectionCount",
        sum(inspected_quantity)::text AS "inspectedQuantity", sum(defective_quantity)::text AS "defectiveQuantity",
        sum(excess_defects)::text AS "excessDefects",
        max(resolution_hours)::text AS "maxResolutionHours",
        to_char(min(inspected_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "oldestInspectedAt"
      FROM selected GROUP BY result, treatment_status
    )
    SELECT ${inspectionColumns('clock.reference_at')}, report.summary, t.assignment_count, t.excess_defects, t.resolution_hours,
       t.resolution_target_status,
       CASE WHEN $26::int IS NOT NULL THEN (SELECT jsonb_build_object(
         'pendingOnTimeCount', count(*) FILTER (WHERE resolution_target_status = 'PENDING_ON_TIME')::text,
         'pendingOverdueCount', count(*) FILTER (WHERE resolution_target_status = 'PENDING_OVERDUE')::text,
         'resolvedOnTimeCount', count(*) FILTER (WHERE resolution_target_status = 'RESOLVED_ON_TIME')::text,
         'resolvedLateCount', count(*) FILTER (WHERE resolution_target_status = 'RESOLVED_LATE')::text
       ) FROM selected) END AS "resolutionTargetSummary",
       CASE WHEN $23::text IS NOT NULL THEN (SELECT jsonb_build_object(
         'unassignedCount', count(*) FILTER (WHERE assignment_count = 0)::text,
         'assignedOnceCount', count(*) FILTER (WHERE assignment_count = 1)::text,
         'reassignedCount', count(*) FILTER (WHERE assignment_count > 1)::text
       ) FROM classified) END AS "assignmentSummary",
       to_char(i.inspected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM (SELECT coalesce(jsonb_agg(to_jsonb(totals)
      - ARRAY_REMOVE(ARRAY[CASE WHEN $24::bigint IS NULL THEN 'excessDefects' END,
                           CASE WHEN $25::int IS NULL AND $31::int IS NULL THEN 'maxResolutionHours' END], NULL)
      ORDER BY result, "treatmentStatus"), '[]'::jsonb) summary FROM totals) report
    CROSS JOIN reporting_clock clock
    LEFT JOIN page t ON true LEFT JOIN erp_quality_inspection i ON i.id = t.id
    ORDER BY i.inspected_at DESC, i.id DESC`,
    [actor.companyId, actor.branchId, filters.productionOrderId, filters.result, pageSize + 1,
      filters.sku ?? null, filters.treatmentStatus ?? null, filters.treatmentOwnerId ?? null, inspectedFrom ?? null, inspectedTo ?? null,
      filters.inspectionId ?? null, cursorAt, cursorId, minimumPendingDays, defaultCriteria,
      defaultCriteria ? null : filters.specification ?? null, minimumAssignedDays, resolvedFrom ?? null, resolvedTo ?? null,
      assignedFrom ?? null, assignedTo ?? null, sampleCoverage ?? null, assignmentScope ?? null, minimumExcess, minimumResolution,
      resolutionHoursTarget, resolutionTargetStatus ?? null, minimumRate, maximumRate, asOf ?? null, maximumResolution],
  );
  const truncated = rows.length > pageSize;
  const last = rows[pageSize - 1];
  return { filters, inspections: rows[0].id ? rows.slice(0, pageSize).map(inspection) : [], truncated, summary: rows[0].summary,
    ...(assignmentScope === undefined ? {} : { assignmentSummary: rows[0].assignmentSummary }),
    ...(resolutionHoursTarget === null ? {} : { resolutionTargetSummary: rows[0].resolutionTargetSummary }),
    ...(paginated ? { nextCursor: truncated ? `${last.cursor_at}|${last.id}` : null } : {}) };
}

export async function listInspections(db, actor, selection) {
  const { inspections } = await readInspectionList(db, actor, selection);
  return inspections;
}

export async function listInspectionPage(db, actor, selection) {
  const { inspections, truncated, nextCursor, summary, assignmentSummary, resolutionTargetSummary } = await readInspectionList(db, actor, selection);
  return { inspections, summary, ...(assignmentSummary === undefined ? {} : { assignmentSummary }),
    ...(resolutionTargetSummary === undefined ? {} : { resolutionTargetSummary }),
    ...(nextCursor === undefined ? {} : { truncated, nextCursor }) };
}

export async function exportQualityInspections(db, actor, selection) {
  const registry = await readInspectionList(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

export async function listInspectableOrders(db, actor) {
  authorize(actor);
  const { rows } = await db.query(
    `SELECT po.id, po.sku, po.produced_quantity,
            spec.id AS specification_id, spec.revision AS specification_revision, spec.min_sample_quantity, spec.max_defective_quantity
     FROM erp_production_order po
     LEFT JOIN erp_quality_specification spec
       ON spec.company_id = po.company_id AND spec.branch_id = po.branch_id AND spec.sku = po.sku AND spec.status = 'ACTIVE'
     WHERE po.company_id = $1 AND po.branch_id = $2 AND po.status = 'COMPLETED'
       AND po.produced_quantity > 0 AND po.completed_by <> $3
       AND NOT EXISTS (SELECT 1 FROM erp_quality_inspection i WHERE i.production_order_id = po.id)
     ORDER BY po.id LIMIT 100`, [actor.companyId, actor.branchId, actor.id],
  );
  return rows.map(row => ({ id: row.id, sku: row.sku, producedQuantity: Number(row.produced_quantity), specification: specificationSnapshot(row) }));
}

async function evaluateInspection(client, actor, payload) {
  authorize(actor, new Set(['quality_inspector']));
  const productionOrderId = identifier(payload.productionOrderId);
  const inspected = quantity(payload.inspectedQuantity, 1);
  const defective = quantity(payload.defectiveQuantity, 0);
  if (defective > inspected) fail(400, 'A quantidade defeituosa excede a inspecionada.', 'INVALID_INSPECTION_QUANTITY');
  const observations = payload.observations === undefined || payload.observations === null
    ? null : text(payload.observations, 'as observações', 400);
  const { rows: [order] } = await client.query(
    `SELECT id, sku, status, produced_quantity, completed_by,
       EXISTS (SELECT 1 FROM erp_quality_inspection WHERE production_order_id = $1) AS already_inspected
     FROM erp_production_order
     WHERE id = $1 AND company_id = $2 AND branch_id = $3 FOR SHARE`, [productionOrderId, actor.companyId, actor.branchId],
  );
  if (!order) fail(404, 'Ordem de produção não encontrada nesta filial.', 'QUALITY_ORDER_NOT_FOUND');
  if (order.status !== 'COMPLETED') fail(409, 'A ordem precisa estar concluída para ser inspecionada.', 'QUALITY_ORDER_NOT_COMPLETED');
  if (order.completed_by === actor.id) fail(403, 'A inspeção exige um perfil independente de quem concluiu a produção.', 'QUALITY_INDEPENDENCE_REQUIRED');
  if (inspected > Number(order.produced_quantity)) fail(400, 'A quantidade inspecionada excede a produzida.', 'INVALID_INSPECTION_QUANTITY');
  const specification = await lockActiveQualitySpecification(client, actor, order.sku, payload.specificationId);
  if (specification && inspected < specification.minSampleQuantity) {
    fail(400, 'A quantidade inspecionada está abaixo da amostra mínima da especificação vigente.', 'QUALITY_SAMPLE_BELOW_MINIMUM');
  }
  if (order.already_inspected) fail(409, 'A ordem já tem uma inspeção de qualidade.', 'QUALITY_DUPLICATE_INSPECTION');
  return { order, specification, inspected, defective, observations };
}

export async function previewInspection(client, actor, payload) {
  const { order, specification, inspected, defective } = await evaluateInspection(client, actor, payload);
  const minSampleQuantity = specification?.minSampleQuantity ?? 1;
  const maxDefectiveQuantity = specification?.maxDefectiveQuantity ?? 0;
  const opensCorrectiveTreatment = defective > maxDefectiveQuantity;
  return { schemaVersion: 1, productionOrderId: order.id, sku: order.sku, producedQuantity: Number(order.produced_quantity),
    inspectedQuantity: inspected, defectiveQuantity: defective,
    specification: specification ? { id: specification.id, revision: specification.revision, minSampleQuantity, maxDefectiveQuantity } : null,
    minSampleQuantity, maxDefectiveQuantity,
    result: opensCorrectiveTreatment ? 'FAIL' : 'PASS', opensCorrectiveTreatment };
}

export async function recordInspection(client, actor, payload) {
  const { order, specification, inspected, defective, observations } = await evaluateInspection(client, actor, payload);
  const id = randomUUID();
  const { rowCount } = await client.query(
    `INSERT INTO erp_quality_inspection (id, company_id, branch_id, production_order_id, sku, produced_quantity,
                                         inspected_quantity, defective_quantity, inspector_id, observations,
                                         specification_id, specification_revision, min_sample_quantity, max_defective_quantity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (production_order_id) DO NOTHING`,
    [id, actor.companyId, actor.branchId, order.id, order.sku, order.produced_quantity, inspected, defective, actor.id, observations,
      specification?.id ?? null, specification?.revision ?? null, specification?.minSampleQuantity ?? null, specification?.maxDefectiveQuantity ?? null],
  );
  if (rowCount === 0) fail(409, 'A ordem já tem uma inspeção de qualidade.', 'QUALITY_DUPLICATE_INSPECTION');
  if (defective > (specification?.maxDefectiveQuantity ?? 0)) {
    await client.query("INSERT INTO erp_quality_treatment (inspection_id, status) VALUES ($1, 'OPEN')", [id]);
    await treatmentEvent(client, id, 'OPEN', actor.id);
  }
  return getInspection(client, actor, id);
}

async function lockTreatment(client, actor, id) {
  const { rows: [row] } = await client.query(
    `SELECT t.status, t.owner_id AS "ownerId" FROM erp_quality_treatment t JOIN erp_quality_inspection i ON i.id = t.inspection_id
     WHERE i.id = $1 AND i.company_id = $2 AND i.branch_id = $3 FOR UPDATE OF t`,
    [identifier(id), actor.companyId, actor.branchId],
  );
  if (!row) fail(404, 'Não foi encontrado tratamento corretivo para esta inspeção na filial.', 'QUALITY_TREATMENT_NOT_FOUND');
  return row;
}

function treatmentActionBlocker(actor, treatment, action) {
  if (!treatmentActionRoles[action].has(actor.role)) return 'QUALITY_ACCESS_DENIED';
  if (!treatment) return 'QUALITY_TREATMENT_NOT_FOUND';
  if (action === 'assign') return treatment.status === 'RESOLVED' ? 'QUALITY_TREATMENT_RESOLVED' : null;
  if (treatment.status !== 'ASSIGNED') return 'QUALITY_TREATMENT_NOT_ASSIGNED';
  return treatment.ownerId === actor.id ? null : 'QUALITY_TREATMENT_OWNER_REQUIRED';
}

export async function assignCorrectiveTreatment(client, actor, { inspectionId, ownerId, actionPlan }) {
  authorize(actor, treatmentActionRoles.assign);
  ownerId = text(ownerId, 'a identificação do responsável', 120);
  actionPlan = text(actionPlan, 'o plano de ação', 400);
  const treatment = await lockTreatment(client, actor, inspectionId);
  const blocker = treatmentActionBlocker(actor, treatment, 'assign');
  if (blocker) fail(409, 'O tratamento corretivo já está resolvido.', blocker);
  await client.query(
    `UPDATE erp_quality_treatment SET status = 'ASSIGNED', owner_id = $2, action_plan = $3,
       assigned_by = $4, assigned_at = clock_timestamp() WHERE inspection_id = $1`,
    [inspectionId, ownerId, actionPlan, actor.id],
  );
  await treatmentEvent(client, inspectionId, 'ASSIGN', actor.id, ownerId, actionPlan);
  return getInspection(client, actor, inspectionId);
}

export async function resolveCorrectiveTreatment(client, actor, { inspectionId, resolution }) {
  authorize(actor, treatmentActionRoles.resolve);
  resolution = text(resolution, 'a evidência da resolução', 400);
  const treatment = await lockTreatment(client, actor, inspectionId);
  const blocker = treatmentActionBlocker(actor, treatment, 'resolve');
  if (blocker === 'QUALITY_TREATMENT_NOT_ASSIGNED') fail(409, 'O tratamento precisa estar atribuído e pendente de resolução.', blocker);
  if (blocker === 'QUALITY_TREATMENT_OWNER_REQUIRED') fail(403, 'Somente o responsável atribuído pode resolver o tratamento.', blocker);
  await client.query(
    `UPDATE erp_quality_treatment SET status = 'RESOLVED', resolution = $2, resolved_by = $3,
       resolved_at = clock_timestamp() WHERE inspection_id = $1`, [inspectionId, resolution, actor.id],
  );
  await treatmentEvent(client, inspectionId, 'RESOLVE', actor.id, actor.id, resolution);
  return getInspection(client, actor, inspectionId);
}
