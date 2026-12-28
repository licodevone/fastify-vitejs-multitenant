import { randomUUID } from 'node:crypto';
import { LocalizationRegistry } from '../localization/index.mjs';
import { fail } from '../platform/errors.mjs';

const maker = 'tax_rule_maker';
const checker = 'tax_rule_checker';
const readers = new Set([maker, checker, 'controller', 'accounting_manager']);
const capability = 'taxDetermination';
const countryFormat = /^[A-Z]{2}$/;
const jurisdictionFormat = /^[A-Z]{2}(?:-[A-Z0-9]{1,12}){0,4}$/;
const ruleKeyFormat = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const dateFormat = /^[1-9]\d{3}-\d{2}-\d{2}$/;
const quantityFormat = /^(?:0|[1-9]\d{0,29})$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const pageSize = 100;
const scopeFields = ['country', 'jurisdiction', 'capability', 'operation', 'regime'];
const fields = `revision.id, rule.rule_key AS "ruleKey", revision.version, rule.country, rule.jurisdiction, rule.capability,
  rule.operation, rule.regime, to_char(revision.effective_from, 'YYYY-MM-DD') AS "effectiveFrom",
  to_char(revision.effective_until, 'YYYY-MM-DD') AS "effectiveUntil",
  revision.source_reference AS "sourceReference", revision.source_kind AS "sourceKind", revision.environment,
  revision.rate_basis_points AS "rateBasisPoints", revision.status, revision.created_by AS "createdBy",
  revision.created_at AS "createdAt", revision.reviewed_by AS "reviewedBy", revision.reviewed_at AS "reviewedAt",
  revision.review_reason AS "reviewReason"`;

function allowRead(actor) {
  if (!readers.has(actor?.role)) fail(403, 'Perfil sem acesso às regras tributárias sintéticas.', 'TAX_RULE_ACCESS_DENIED');
}

function shape(input, required, optional = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || required.some(key => !Object.hasOwn(input, key))
      || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key))) {
    fail(400, 'Use apenas os campos previstos na simulação de homologação.', 'INVALID_TAX_RULE_INPUT');
  }
}

function text(value, name, limit) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > limit || /[\u0000-\u001F\u007F]/.test(normalized)) {
    fail(400, `Informe ${name} com até ${limit} caracteres.`, 'INVALID_TAX_RULE_INPUT');
  }
  return normalized;
}

function date(value) {
  if (typeof value !== 'string' || !dateFormat.test(value)
     || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    fail(400, 'Informe uma data válida no formato AAAA-MM-DD.', 'INVALID_TAX_RULE_DATE');
  }
  return value;
}

function key(value) {
  if (typeof value !== 'string' || !ruleKeyFormat.test(value)) fail(400, 'Código de regra inválido.', 'INVALID_TAX_RULE_KEY');
  return value;
}

function dimensions(input) {
  const { country, jurisdiction } = input;
  if (typeof country !== 'string' || !countryFormat.test(country)
    || typeof jurisdiction !== 'string' || !jurisdictionFormat.test(jurisdiction)
    || (jurisdiction !== country && !jurisdiction.startsWith(country + '-'))) {
    fail(400, 'Informe a jurisdição e o país correspondentes.', 'INVALID_TAX_RULE_JURISDICTION');
  }
  if (input.capability !== capability) fail(400, 'O piloto suporta apenas simulação de determinação tributária.', 'INVALID_TAX_RULE_CAPABILITY');
  return { country, jurisdiction, capability, operation: text(input.operation, 'a operação', 80), regime: text(input.regime, 'o regime', 80) };
}

function validateId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Versão de regra não encontrada.', 'TAX_RULE_VERSION_NOT_FOUND');
  return id;
}

export async function createTaxRule(client, actor, input) {
  if (actor.role !== maker) fail(403, 'Somente o registrador pode propor regras.', 'TAX_RULE_ACCESS_DENIED');
  shape(input, [...scopeFields, 'ruleKey', 'effectiveFrom', 'sourceReference', 'rateBasisPoints'], ['effectiveUntil']);
  const ruleKey = key(input.ruleKey);
  const scope = dimensions(input);
  const effectiveFrom = date(input.effectiveFrom);
  const effectiveUntil = input.effectiveUntil == null ? null : date(input.effectiveUntil);
  if (effectiveUntil !== null && effectiveUntil <= effectiveFrom) {
    fail(400, 'A data final exclusiva deve ser posterior ao começo da vigência.', 'INVALID_TAX_RULE_DATE');
  }
  if (!Number.isInteger(input.rateBasisPoints) || input.rateBasisPoints < 0 || input.rateBasisPoints > 10000) {
    fail(400, 'Informe a alíquota hipotética em pontos-base inteiros entre 0 e 10.000.', 'INVALID_TAX_RULE_RATE');
  }
  const source = text(input.sourceReference, 'a referência sintética', 400);
  const values = [actor.companyId, ruleKey];
  await client.query(
    `INSERT INTO erp_tax_rule (company_id, rule_key, country, jurisdiction, capability, operation, regime)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [...values, scope.country, scope.jurisdiction, scope.capability, scope.operation, scope.regime],
  );
  const { rows: [registered] } = await client.query(
    'SELECT country, jurisdiction, capability, operation, regime FROM erp_tax_rule WHERE company_id = $1 AND rule_key = $2 FOR UPDATE',
    values,
  );
  if (scopeFields.some(field => scope[field] !== registered[field])) {
    fail(409, 'Use outro código para uma jurisdição, capacidade, operação ou regime diferente.', 'IMMUTABLE_TAX_RULE_SCOPE');
  }
  const { rows: [previous] } = await client.query(
    'SELECT version, status FROM erp_tax_rule_version WHERE company_id = $1 AND rule_key = $2 ORDER BY version DESC LIMIT 1',
    values,
  );
  if (previous?.status === 'PENDING') fail(409, 'Já existe uma versão aguardando revisão.', 'TAX_RULE_PENDING_VERSION');
  const { rows: [version] } = await client.query(
    `WITH revision AS (
       INSERT INTO erp_tax_rule_version (company_id, rule_key, id, version, effective_from, effective_until,
                                         source_reference, rate_basis_points, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *
     )
     SELECT ${fields} FROM revision JOIN erp_tax_rule rule USING (company_id, rule_key)`,
    [...values, randomUUID(), (previous?.version ?? 0) + 1, effectiveFrom, effectiveUntil, source, input.rateBasisPoints, actor.id],
  );
  return version;
}

export async function reviewTaxRule(client, actor, id, input) {
  if (actor.role !== checker) fail(403, 'Somente o revisor pode decidir uma regra.', 'TAX_RULE_ACCESS_DENIED');
  shape(input, ['decision', 'reason']);
  if (!['approve', 'reject'].includes(input.decision)) fail(400, 'Informe uma decisão válida.', 'INVALID_TAX_RULE_DECISION');
  const reason = text(input.reason, 'a justificativa da revisão', 400);
  const values = [actor.companyId, validateId(id)];
  const { rows: [previous] } = await client.query(
    'SELECT status, created_by FROM erp_tax_rule_version WHERE company_id = $1 AND id = $2 FOR UPDATE', values,
  );
  if (!previous) fail(404, 'Versão de regra não encontrada.', 'TAX_RULE_VERSION_NOT_FOUND');
  if (previous.created_by === actor.id) fail(403, 'O registrador não pode revisar a própria regra.', 'TAX_RULE_SEGREGATION_REQUIRED');
  if (previous.status !== 'PENDING') fail(409, 'A regra já foi revisada.', 'TAX_RULE_ALREADY_REVIEWED');
  const { rows: [version] } = await client.query(
    `WITH revision AS (
       UPDATE erp_tax_rule_version SET status = $3, reviewed_by = $4, reviewed_at = GREATEST(clock_timestamp(), created_at),
         review_reason = $5 WHERE company_id = $1 AND id = $2 RETURNING *
     )
     SELECT ${fields} FROM revision JOIN erp_tax_rule rule USING (company_id, rule_key)`,
    [...values, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reason],
  );
  return version;
}

export async function listTaxRules(db, actor, { ruleKey = null, cursor = null, status } = {}) {
  allowRead(actor);
  if (cursor !== null && (typeof cursor !== 'string' || !uuid.test(cursor))) fail(400, 'Cursor inválido.', 'INVALID_CURSOR');
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Situação da revisão inválida.', 'TAX_RULE_INVALID_STATUS');
  }
  const { rows } = await db.query(
    `SELECT ${fields} FROM erp_tax_rule_version revision JOIN erp_tax_rule rule USING (company_id, rule_key)
     WHERE revision.company_id = $1 AND ($2::text IS NULL OR revision.rule_key = $2)
       AND ($3::uuid IS NULL OR revision.id > $3) AND ($4::text IS NULL OR revision.status = $4)
     ORDER BY revision.id LIMIT $5`,
    [actor.companyId, ruleKey === null ? null : key(ruleKey), cursor, status ?? null, pageSize + 1],
  );
  return { rules: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? rows[pageSize - 1].id : null };
}

export async function exportTaxRules(db, actor, { ruleKey = null, cursor = null, status } = {}) {
  const page = await listTaxRules(db, actor, { ruleKey, cursor, status });
  const filters = { ruleKey, cursor: cursor?.toLowerCase() ?? null };
  if (status !== undefined) filters.status = status;
  return { schemaVersion: 1, filters, ...page };
}

function validateBaseMinor(baseMinor) {
  if (typeof baseMinor !== 'string' || baseMinor.length > 30 || baseMinor.trim() !== baseMinor || !quantityFormat.test(baseMinor)) {
    fail(400, 'Informe a base em unidades mínimas, como inteiro textual não negativo de até 30 dígitos.', 'INVALID_TAX_RULE_BASE');
  }
}

function calculateTaxMinor(baseMinor, rateBasisPoints) {
  return (BigInt(baseMinor) * BigInt(rateBasisPoints) + 5000n) / 10000n;
}

function validityRelation(previous, current) {
  if (previous.effectiveUntil && previous.effectiveUntil <= current.effectiveFrom) {
    return previous.effectiveUntil === current.effectiveFrom ? 'CONTIGUOUS_AFTER' : 'GAP_AFTER';
  }
  if (current.effectiveUntil && current.effectiveUntil <= previous.effectiveFrom) {
    return current.effectiveUntil === previous.effectiveFrom ? 'CONTIGUOUS_BEFORE' : 'GAP_BEFORE';
  }
  return 'OVERLAP';
}

export async function compareTaxRuleVersion(db, actor, id, { baseMinor, baselineVersion } = {}) {
  allowRead(actor);
  if (baseMinor !== undefined) validateBaseMinor(baseMinor);
  const requestedBaseline = typeof baselineVersion === 'string' ? Number(baselineVersion) : null;
  if (baselineVersion !== undefined && (!Number.isInteger(requestedBaseline) || requestedBaseline < 1
      || requestedBaseline > 2147483647 || String(requestedBaseline) !== baselineVersion)) {
    fail(400, 'Informe um número de versão de referência válido.', 'INVALID_TAX_RULE_BASELINE_VERSION');
  }
  const { rows: [version, baseline] } = await db.query(
    `WITH target AS (
      SELECT * FROM erp_tax_rule_version WHERE company_id = $1 AND id = $2
    ), comparison AS (
      SELECT * FROM target
      UNION ALL
      SELECT previous.* FROM target CROSS JOIN LATERAL (
        SELECT * FROM erp_tax_rule_version
        WHERE company_id = target.company_id AND rule_key = target.rule_key
          AND version < target.version AND status = 'APPROVED'
          AND ($3::integer IS NULL OR version = $3::integer)
        ORDER BY version DESC LIMIT 1
      ) previous
    )
    SELECT ${fields} FROM comparison revision JOIN erp_tax_rule rule USING (company_id, rule_key)
    ORDER BY revision.version DESC`,
    [actor.companyId, validateId(id), requestedBaseline],
  );
  if (!version) fail(404, 'Versão de regra não encontrada.', 'TAX_RULE_VERSION_NOT_FOUND');
  if (baselineVersion !== undefined && !baseline) {
    fail(404, 'A versão de referência deve ser anterior, aprovada e pertencer à mesma regra.', 'TAX_RULE_BASELINE_NOT_FOUND');
  }
  const changedFields = ['rateBasisPoints', 'effectiveFrom', 'effectiveUntil', 'sourceReference'];
  const changes = baseline ? changedFields.filter(field => version[field] !== baseline[field]) : [];
  let impact = null;
  if (baseMinor !== undefined) {
    const currentTaxMinor = calculateTaxMinor(baseMinor, version.rateBasisPoints);
    const previousTaxMinor = baseline ? calculateTaxMinor(baseMinor, baseline.rateBasisPoints) : null;
    impact = { baseMinor, currentTaxMinor: currentTaxMinor.toString(), previousTaxMinor: previousTaxMinor?.toString() ?? null,
      differenceMinor: previousTaxMinor === null ? null : (currentTaxMinor - previousTaxMinor).toString() };
  }
  return { schemaVersion: 1, version, baseline: baseline ?? null, changes,
    validityRelation: baseline ? validityRelation(baseline, version) : null, impact };
}

export async function simulateTaxRule(db, actor, id, input) {
  allowRead(actor);
  shape(input, [...scopeFields, 'taxDate', 'baseMinor']);
  const scope = dimensions(input);
  const taxDate = date(input.taxDate);
  validateBaseMinor(input.baseMinor);
  const { rows: [version] } = await db.query(
    `SELECT ${fields} FROM erp_tax_rule_version revision JOIN erp_tax_rule rule USING (company_id, rule_key)
     WHERE revision.company_id = $1 AND revision.id = $2 AND revision.status = 'APPROVED'`,
    [actor.companyId, validateId(id)],
  );
  if (!version) fail(404, 'Versão aprovada indisponível para simulação.', 'TAX_RULE_VERSION_NOT_FOUND');

  const registry = new LocalizationRegistry({ rules: [{
    id: version.ruleKey, version: String(version.version), country: version.country, jurisdictions: [version.jurisdiction],
    capability: version.capability, operation: version.operation, regime: version.regime, entityId: actor.companyId,
    effectiveFrom: version.effectiveFrom, effectiveUntil: version.effectiveUntil, layoutVersion: 'hypothetical-basis-points-1',
    source: { kind: 'synthetic', reference: version.sourceReference }, environment: 'sandbox', lifecycle: 'approved',
    review: { approvedBy: version.reviewedBy, approvedOn: version.reviewedAt.toISOString().slice(0, 10) },
    rateBasisPoints: version.rateBasisPoints,
    apply: ({ baseMinor }) => ({ baseMinor, rateBasisPoints: version.rateBasisPoints, synthetic: true,
      taxMinor: calculateTaxMinor(baseMinor, version.rateBasisPoints).toString() }),
  }] });
  const trace = await registry.execute({
    country: scope.country, jurisdictions: [scope.jurisdiction], capability: scope.capability, operation: scope.operation,
    regime: scope.regime, entityId: actor.companyId, environment: 'sandbox', taxDate,
  }, { baseMinor: input.baseMinor }, {
    simulation: true, simulationRule: { id: version.ruleKey, version: String(version.version) },
  });
  return { ...trace, ruleVersionId: version.id };
}
