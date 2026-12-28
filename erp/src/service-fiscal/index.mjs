import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isValidBrazilianCnpj, normalizeBrazilianCnpj } from '../localization/brasil.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const models = ['NATIONAL_SANDBOX', 'MUNICIPAL_SANDBOX'];
const draftLimit = 100;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta operação fiscal de serviços.', 'SERVICE_FISCAL_ACCESS_DENIED');
}

function only(payload, keys) {
  if (Object.keys(payload).some(key => !keys.includes(key))) {
    fail(400, 'Use somente os campos previstos na simulação fiscal de serviços.', 'INVALID_SERVICE_FISCAL_FIELDS');
  }
}

function label(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_SERVICE_FISCAL_FIELD');
  }
  return value.trim().normalize('NFC');
}

function id(value, code) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(404, 'Registro fiscal de serviços não encontrado.', code);
  return value;
}

function profileRow(row) {
  return { id: row.id, municipalityCode: row.municipality_code, municipalityName: row.municipality_name,
    authorityLabel: row.authority_label, integrationModel: row.integration_model, version: row.version,
    createdBy: row.created_by, createdAt: new Date(row.created_at).toISOString(), ...(row.current === undefined ? {} : { current: row.current }) };
}

function draftRow(row, profile) {
  return { id: row.id, reference: row.reference, description: row.description, performedOn: row.performed_text,
    amountMinor: Number(row.amount_minor), profile, customer: row.customer_snapshot, currency: row.currency,
    environment: row.environment, verification: row.verification, status: row.status,
    createdBy: row.created_by, createdAt: row.created_at, reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at,
    reviewReason: row.review_reason, cancelledBy: row.cancelled_by, cancelledAt: row.cancelled_at, cancellationReason: row.cancellation_reason };
}

const currentProfileAt = (condition = '') => `NOT EXISTS (SELECT 1 FROM erp_service_fiscal_profile newer
  WHERE newer.company_id = profile.company_id AND newer.branch_id = profile.branch_id
    AND newer.municipality_code = profile.municipality_code AND newer.version > profile.version
    ${condition}
)`;
const isCurrentProfile = currentProfileAt();
const profiles = `SELECT profile.*, ${isCurrentProfile} AS current FROM erp_service_fiscal_profile profile`;
const draftSource = `FROM erp_service_fiscal_draft draft JOIN erp_service_fiscal_profile profile
  ON profile.company_id = draft.company_id AND profile.branch_id = draft.branch_id AND profile.id = draft.profile_id`;
const draftColumns = `draft.*, to_char(draft.performed_on, 'YYYY-MM-DD') AS performed_text, to_jsonb(profile) AS source_profile`;
const draftMetadataColumns = `draft.id, draft.status, to_char(draft.performed_on, 'YYYY-MM-DD') AS "performedOn",
  profile.municipality_code AS "municipalityCode", profile.version AS "profileVersion", profile.integration_model AS "integrationModel",
  draft.environment, draft.verification, draft.created_at AS "createdAt", draft.reviewed_at AS "reviewedAt", draft.cancelled_at AS "cancelledAt"`;

async function lockMunicipality(client, actor, municipalityCode) {
  await client.query('SELECT pg_advisory_xact_lock(115180, hashtext($1))',
    [`service-fiscal:${actor.companyId}:${actor.branchId}:${municipalityCode}`]);
}

async function currentProfile(client, actor, profileId) {
  const scope = [actor.companyId, actor.branchId, id(profileId, 'SERVICE_FISCAL_PROFILE_NOT_FOUND')];
  const { rows: [initial] } = await client.query(
    'SELECT municipality_code FROM erp_service_fiscal_profile WHERE company_id = $1 AND branch_id = $2 AND id = $3', scope,
  );
  if (!initial) fail(404, 'Perfil municipal não encontrado na filial.', 'SERVICE_FISCAL_PROFILE_NOT_FOUND');
  await lockMunicipality(client, actor, initial.municipality_code);
  const { rows: [profile] } = await client.query(
    `${profiles} WHERE profile.company_id = $1 AND profile.branch_id = $2 AND profile.id = $3`, scope,
  );
  if (!profile.current) fail(409, 'Existe outra versão de perfil municipal. Use o perfil mais recente.', 'SERVICE_FISCAL_PROFILE_STALE');
  return profile;
}

function customerSnapshot(customer) {
  if (!customer || !isValidBrazilianCnpj(customer.tax_id)) return null;
  return { id: customer.id, name: customer.name, taxId: normalizeBrazilianCnpj(customer.tax_id), version: customer.version };
}

async function readCustomer(client, actor, customerId) {
  const { rows: [customer] } = await client.query(
    `SELECT id, name, tax_id, version FROM erp_partner WHERE company_id = $1 AND id = $2 AND active
       AND kind IN ('customer', 'both') FOR SHARE`, [actor.companyId, id(customerId, 'SERVICE_FISCAL_CUSTOMER_NOT_FOUND')],
  );
  const snapshot = customerSnapshot(customer);
  if (!snapshot) {
    fail(409, 'Selecione um cliente empresarial ativo com CNPJ válido no cadastro da empresa.', 'SERVICE_FISCAL_CUSTOMER_UNAVAILABLE');
  }
  return snapshot;
}

async function listServiceFiscalProfiles(db, scope) {
  const { rows } = await db.query(
    `${profiles} WHERE profile.company_id = $1 AND profile.branch_id = $2
     ORDER BY profile.municipality_code, profile.version DESC LIMIT 100`, scope,
  );
  return rows.map(profileRow);
}

function draftRegistrySelection(actor, { status, municipalityCode, integrationModel, profileState, performedFrom, performedTo, asOf, limit, cursor, summary } = {}) {
  authorize(actor, ['billing', 'fiscal_reviewer']);
  if (status !== undefined && !['DRAFT', 'READY', 'CANCELLED'].includes(status)) {
    fail(400, 'Informe uma situação válida para a preparação fiscal de serviços.', 'INVALID_SERVICE_FISCAL_STATUS');
  }
  if (profileState !== undefined && !['CURRENT', 'SUPERSEDED'].includes(profileState)) {
    fail(400, 'Informe uma situação válida para a versão do perfil municipal.', 'INVALID_SERVICE_FISCAL_DRAFT_PROFILE_STATE');
  }
  if ((municipalityCode !== undefined && (typeof municipalityCode !== 'string' || municipalityCode.length !== 7
      || !/^[0-9]{7}$/.test(municipalityCode))) || (integrationModel !== undefined && !models.includes(integrationModel))) {
    fail(400, 'Informe um código de município ou modelo de teste válido.', 'INVALID_SERVICE_FISCAL_DRAFT_PROFILE_FILTER');
  }
  if ((performedFrom !== undefined && !isBusinessDate(performedFrom)) || (performedTo !== undefined && !isBusinessDate(performedTo))
      || (performedFrom && performedTo && performedFrom > performedTo)) {
    fail(400, 'Informe um intervalo válido de datas de prestação.', 'INVALID_SERVICE_FISCAL_DRAFT_DATE_RANGE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_SERVICE_FISCAL_DRAFT_CUTOFF');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para incluir o resumo das preparações.', 'INVALID_SERVICE_FISCAL_DRAFT_SUMMARY');
  }
  const size = limit === undefined ? draftLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > draftLimit) {
    fail(400, 'Informe um limite de 1 a 100 preparações.', 'INVALID_SERVICE_FISCAL_DRAFT_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as preparações de serviço.', 'INVALID_SERVICE_FISCAL_DRAFT_CURSOR');
  }
  const filters = { status: status ?? null,
    ...Object.fromEntries(Object.entries({ municipalityCode, integrationModel, profileState, performedFrom, performedTo, asOf, summary,
      limit: limit === undefined ? undefined : size, cursor: cursor?.toLowerCase() })
      .filter(([, value]) => value !== undefined)) };
  return { scope: [actor.companyId, actor.branchId], filters, size, paged: limit !== undefined || cursor !== undefined || asOf !== undefined };
}

async function readDraftRegistry(db, projection, { scope, filters, size, paged }) {
  const { status, municipalityCode, integrationModel, profileState, performedFrom, performedTo, asOf, cursor, summary } = filters;
  const profileIsCurrent = currentProfileAt('AND (ends_at IS NULL OR newer.created_at < ends_at)');
  const { rows } = await db.query(
    `WITH cutoff AS (
      SELECT (($12::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), anchor AS (
      SELECT id, created_at FROM erp_service_fiscal_draft CROSS JOIN cutoff WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid
        AND (ends_at IS NULL OR created_at < ends_at)
    ), filtered AS NOT MATERIALIZED (
      SELECT ${projection}, draft.created_at AS page_created_at, lifecycle.status_at_cutoff,
        draft.reviewed_at >= ends_at AS review_after_cutoff, draft.cancelled_at >= ends_at AS cancellation_after_cutoff,
        profile.integration_model AS summary_model,
        CASE WHEN $13::boolean THEN CASE WHEN (${profileIsCurrent}) THEN 'CURRENT' ELSE 'SUPERSEDED' END END AS summary_profile_state
      ${draftSource} CROSS JOIN cutoff
      CROSS JOIN LATERAL (SELECT CASE WHEN ends_at IS NULL THEN draft.status
        WHEN draft.cancelled_at < ends_at THEN 'CANCELLED'
        WHEN draft.reviewed_at < ends_at THEN 'READY' ELSE 'DRAFT' END AS status_at_cutoff) lifecycle
      WHERE draft.company_id = $1 AND draft.branch_id = $2
        AND (ends_at IS NULL OR draft.created_at < ends_at)
        AND ($3::text IS NULL OR lifecycle.status_at_cutoff = $3)
        AND ($5::text IS NULL OR profile.municipality_code = $5)
        AND ($6::text IS NULL OR profile.integration_model = $6)
        AND ($7::date IS NULL OR draft.performed_on >= $7)
        AND ($8::date IS NULL OR draft.performed_on <= $8)
        AND ($11::boolean IS NULL OR $11 = (${profileIsCurrent}))
    ), page AS (
      SELECT * FROM filtered WHERE $9::uuid IS NULL OR (page_created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY page_created_at DESC, id DESC LIMIT $4
    ) SELECT page.*, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found,
      CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS filtered_count,
      CASE WHEN $13::boolean THEN COALESCE((
        SELECT jsonb_agg(jsonb_build_object('status', status_at_cutoff, 'integrationModel', summary_model,
          'profileState', summary_profile_state, 'count', group_count)
          ORDER BY status_at_cutoff, summary_model, summary_profile_state)
        FROM (SELECT status_at_cutoff, summary_model, summary_profile_state, count(*)::text AS group_count
          FROM filtered GROUP BY status_at_cutoff, summary_model, summary_profile_state) groups
      ), '[]'::jsonb) END AS summary_groups
    FROM (SELECT 1) meta LEFT JOIN page ON true ORDER BY page_created_at DESC, id DESC`,
    [...scope, status, size + 1, municipalityCode ?? null, integrationModel ?? null, performedFrom ?? null, performedTo ?? null,
      cursor ?? null, paged, profileState === undefined ? null : profileState === 'CURRENT', asOf ?? null, summary === '1'],
  );
  if (!rows[0].cursor_found) fail(400, 'Use um cursor da empresa e filial consultadas.', 'INVALID_SERVICE_FISCAL_DRAFT_CURSOR');
  const page = rows[0].id ? rows.slice(0, size) : [];
  const truncated = rows.length > size;
  return { rows: page.map(({ page_created_at, cursor_found, filtered_count, status_at_cutoff, review_after_cutoff,
    cancellation_after_cutoff, summary_model, summary_profile_state, summary_groups, ...draft }) => ({
      ...draft, status: status_at_cutoff,
      ...(review_after_cutoff ? (projection === draftColumns
        ? { reviewed_at: null, reviewed_by: null, review_reason: null } : { reviewedAt: null }) : {}),
      ...(cancellation_after_cutoff ? (projection === draftColumns
        ? { cancelled_at: null, cancelled_by: null, cancellation_reason: null } : { cancelledAt: null }) : {}),
    })), truncated,
    metadata: {
      ...(paged ? { filteredCount: rows[0].filtered_count, nextCursor: truncated ? page.at(-1).id : null } : {}),
      ...(summary === '1' ? { summary: rows[0].summary_groups } : {}),
    } };
}

export async function listServiceFiscalRegistry(db, actor, selection) {
  const query = draftRegistrySelection(actor, selection);
  const available = await listServiceFiscalProfiles(db, query.scope);
  const { rows, metadata } = await readDraftRegistry(db, draftColumns, query);
  const { profileState, asOf } = query.filters;
  return { profiles: available, drafts: rows.map(row => ({ ...draftRow(row, profileRow(row.source_profile)),
    ...(profileState === undefined ? {} : { profileState }) })), ...metadata, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportServiceFiscalDrafts(db, actor, selection) {
  const query = draftRegistrySelection(actor, selection);
  const { rows, truncated, metadata } = await readDraftRegistry(db, draftMetadataColumns, query);
  const { profileState } = query.filters;
  const drafts = profileState === undefined ? rows : rows.map(row => ({ ...row, profileState }));
  return { schemaVersion: 1, filters: query.filters, drafts, truncated, ...metadata };
}

export async function getServiceFiscalDraftDossier(db, actor, draftId) {
  authorize(actor, ['billing', 'fiscal_reviewer']);
  const { rows: [row] } = await db.query(`SELECT ${draftMetadataColumns}, profile.id AS "profileId",
    draft.created_by AS "createdBy", draft.reviewed_by AS "reviewedBy", draft.cancelled_by AS "cancelledBy"
    ${draftSource} WHERE draft.company_id = $1 AND draft.branch_id = $2 AND draft.id = $3`,
  [actor.companyId, actor.branchId, id(draftId, 'SERVICE_FISCAL_DRAFT_NOT_FOUND')]);
  if (!row) fail(404, 'Preparação fiscal de serviços não encontrada na filial.', 'SERVICE_FISCAL_DRAFT_NOT_FOUND');
  const { createdBy, reviewedBy, cancelledBy, createdAt, reviewedAt, cancelledAt, ...draft } = row;
  const events = [{ action: 'PREPARED', actorId: createdBy, occurredAt: createdAt.toISOString() }];
  if (reviewedAt) events.push({ action: 'REVIEWED', actorId: reviewedBy, occurredAt: reviewedAt.toISOString() });
  if (cancelledAt) events.push({ action: 'CANCELLED', actorId: cancelledBy, occurredAt: cancelledAt.toISOString() });
  return { schemaVersion: 1, draft, events };
}

export async function inspectServiceFiscalDraft(db, actor, draftId) {
  authorize(actor, ['billing', 'fiscal_reviewer']);
  const { rows: [row] } = await db.query(`SELECT draft.id, draft.status, draft.environment, draft.verification,
    draft.created_by, draft.customer_snapshot, profile.municipality_code, profile.version AS profile_version,
    latest.version AS current_profile_version, to_jsonb(customer) AS current_customer
    ${draftSource}
    JOIN LATERAL (
      SELECT version FROM erp_service_fiscal_profile
      WHERE company_id = draft.company_id AND branch_id = draft.branch_id AND municipality_code = profile.municipality_code
      ORDER BY version DESC LIMIT 1
    ) latest ON TRUE
    LEFT JOIN LATERAL (
      SELECT id, name, tax_id, version FROM erp_partner
      WHERE company_id = draft.company_id AND id = (draft.customer_snapshot->>'id')::uuid
        AND active AND kind IN ('customer', 'both')
    ) customer ON TRUE
    WHERE draft.company_id = $1 AND draft.branch_id = $2 AND draft.id = $3`,
  [actor.companyId, actor.branchId, id(draftId, 'SERVICE_FISCAL_DRAFT_NOT_FOUND')]);
  if (!row) fail(404, 'Preparação fiscal de serviços não encontrada na filial.', 'SERVICE_FISCAL_DRAFT_NOT_FOUND');
  const currentCustomer = customerSnapshot(row.current_customer);
  const profileStatus = row.profile_version === row.current_profile_version ? 'CURRENT' : 'STALE';
  const customerStatus = !currentCustomer ? 'UNAVAILABLE' : isDeepStrictEqual(currentCustomer, row.customer_snapshot) ? 'CURRENT' : 'CHANGED';
  return {
    schemaVersion: 1, draftId: row.id, status: row.status, environment: row.environment, verification: row.verification,
    municipalProfile: { municipalityCode: row.municipality_code, recordedVersion: row.profile_version,
      currentVersion: row.current_profile_version, status: profileStatus },
    customer: { recordedVersion: row.customer_snapshot.version, currentVersion: currentCustomer?.version ?? null, status: customerStatus },
    canReview: row.status === 'DRAFT' && actor.role === 'fiscal_reviewer' && actor.id !== row.created_by
      && profileStatus === 'CURRENT' && customerStatus === 'CURRENT',
  };
}

export async function exportServiceFiscalProfiles(db, actor) {
  authorize(actor, ['billing', 'fiscal_reviewer']);
  const available = await listServiceFiscalProfiles(db, [actor.companyId, actor.branchId]);
  return { schemaVersion: 1, profiles: available.map(({ id, municipalityCode, municipalityName, authorityLabel, integrationModel, version, current }) => ({
    id, municipalityCode, municipalityName, authorityLabel, integrationModel, version, current,
  })) };
}

export async function createServiceFiscalProfile(client, actor, payload) {
  authorize(actor, ['fiscal_reviewer']);
  only(payload, ['municipalityCode', 'municipalityName', 'authorityLabel', 'integrationModel']);
  const { municipalityCode, municipalityName, authorityLabel, integrationModel } = payload;
  if (typeof municipalityCode !== 'string' || !/^[0-9]{7}$/.test(municipalityCode) || !models.includes(integrationModel)) {
    fail(400, 'Informe um código municipal de sete dígitos e um modelo de simulação válido.', 'INVALID_SERVICE_FISCAL_PROFILE');
  }
  await lockMunicipality(client, actor, municipalityCode);
  const { rows: [profile] } = await client.query(
    `INSERT INTO erp_service_fiscal_profile (id, company_id, branch_id, municipality_code, municipality_name,
       authority_label, integration_model, version, created_by)
     SELECT $4, $1, $2, $3, $5, $6, $7, COALESCE(MAX(version), 0) + 1, $8
     FROM erp_service_fiscal_profile WHERE company_id = $1 AND branch_id = $2 AND municipality_code = $3 RETURNING *`,
    [actor.companyId, actor.branchId, municipalityCode, randomUUID(), label(municipalityName, 120, 'o nome do município'),
      label(authorityLabel, 120, 'o rótulo da autoridade de referência'), integrationModel, actor.id],
  );
  return profileRow({ ...profile, current: true });
}

export async function createServiceFiscalDraft(client, actor, payload) {
  authorize(actor, ['billing']);
  only(payload, ['profileId', 'customerId', 'reference', 'description', 'performedOn', 'amountMinor']);
  const { profileId, customerId, performedOn, amountMinor } = payload;
  const reference = label(payload.reference, 80, 'a referência interna');
  const description = label(payload.description, 400, 'a descrição do serviço simulado');
  if (!isBusinessDate(performedOn) || !Number.isSafeInteger(amountMinor) || amountMinor < 1) {
    fail(400, 'Informe a data e o valor positivo do serviço em unidades monetárias mínimas.', 'INVALID_SERVICE_FISCAL_AMOUNT_OR_DATE');
  }
  const profile = await currentProfile(client, actor, profileId);
  const customer = await readCustomer(client, actor, customerId);
  const { rows: [draft] } = await client.query(
    `INSERT INTO erp_service_fiscal_draft (id, company_id, branch_id, profile_id, customer_snapshot, reference, description,
       performed_on, amount_minor, currency, environment, verification, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'BRL', 'sandbox', 'unverified', 'DRAFT', $10)
     ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING
     RETURNING *, to_char(performed_on, 'YYYY-MM-DD') AS performed_text`,
    [randomUUID(), actor.companyId, actor.branchId, profile.id, customer, reference, description, performedOn, amountMinor, actor.id],
  );
  if (!draft) fail(409, 'Já existe uma preparação de serviços com essa referência na filial.', 'SERVICE_FISCAL_DUPLICATE_REFERENCE');
  const { current: _current, ...frozenProfile } = profile;
  return draftRow(draft, profileRow(frozenProfile));
}

export async function actOnServiceFiscalDraft(client, actor, draftId, action, payload) {
  authorize(actor, ['fiscal_reviewer']);
  only(payload, ['reason']);
  if (!['ready', 'cancel'].includes(action)) fail(400, 'Ação fiscal de serviços inválida.', 'INVALID_SERVICE_FISCAL_ACTION');
  const reason = label(payload.reason, 400, 'a justificativa');
  const scope = [actor.companyId, actor.branchId, id(draftId, 'SERVICE_FISCAL_DRAFT_NOT_FOUND')];
  if (action === 'ready') {
    const { rows: [source] } = await client.query(
      'SELECT profile_id FROM erp_service_fiscal_draft WHERE company_id = $1 AND branch_id = $2 AND id = $3', scope,
    );
    if (!source) fail(404, 'Preparação fiscal de serviços não encontrada na filial.', 'SERVICE_FISCAL_DRAFT_NOT_FOUND');
    await currentProfile(client, actor, source.profile_id);
  }
  const { rows: [draft] } = await client.query(
    `SELECT ${draftColumns} ${draftSource} WHERE draft.company_id = $1 AND draft.branch_id = $2 AND draft.id = $3 FOR UPDATE OF draft`, scope,
  );
  if (!draft) fail(404, 'Preparação fiscal de serviços não encontrada na filial.', 'SERVICE_FISCAL_DRAFT_NOT_FOUND');
  if (draft.created_by === actor.id) fail(403, 'Quem preparou o serviço não pode decidir sobre ele.', 'SERVICE_FISCAL_SEGREGATION');
  if (action === 'cancel') {
    if (draft.status === 'CANCELLED') fail(409, 'A preparação de serviços já foi arquivada.', 'SERVICE_FISCAL_INVALID_STATE');
    const { rows: [cancelled] } = await client.query(
      `UPDATE erp_service_fiscal_draft SET status = 'CANCELLED', cancelled_by = $4, cancelled_at = clock_timestamp(),
       cancellation_reason = $5 WHERE company_id = $1 AND branch_id = $2 AND id = $3
       RETURNING *, to_char(performed_on, 'YYYY-MM-DD') AS performed_text`, [...scope, actor.id, reason],
    );
    return draftRow(cancelled, profileRow(draft.source_profile));
  }

  if (draft.status !== 'DRAFT') fail(409, 'Apenas rascunhos podem ser conferidos.', 'SERVICE_FISCAL_INVALID_STATE');
  const customer = await readCustomer(client, actor, draft.customer_snapshot.id);
  if (!isDeepStrictEqual(customer, draft.customer_snapshot)) {
    fail(409, 'O cadastro do cliente mudou. Arquive o rascunho e faça outra preparação.', 'SERVICE_FISCAL_CUSTOMER_STALE');
  }
  const { rows: [ready] } = await client.query(
    `UPDATE erp_service_fiscal_draft SET status = 'READY', reviewed_by = $4, reviewed_at = clock_timestamp(), review_reason = $5
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *, to_char(performed_on, 'YYYY-MM-DD') AS performed_text`,
    [...scope, actor.id, reason],
  );
  return draftRow(ready, profileRow(draft.source_profile));
}
