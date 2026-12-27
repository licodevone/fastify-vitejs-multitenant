import { randomUUID } from 'node:crypto';
import { findActiveCustomer } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';

const roles = ['crm_agent', 'crm_manager'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailFormat = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;
const profileFields = ['name', 'jobTitle', 'workEmail'];
const pageSize = 50;
const metadataFields = `contact.id, contact.partner_id AS "partnerId", contact.active, contact.version,
  contact.created_at AS "createdAt", contact.updated_at AS "updatedAt"`;
const fields = `${metadataFields}, contact.name, contact.job_title AS "jobTitle",
  contact.work_email AS "workEmail", contact.created_by AS "createdBy"`;
const partnerJoin = `JOIN erp_partner partner ON partner.id = contact.partner_id AND partner.company_id = contact.company_id`;

function authorize(actor, allowed = roles) {
  if (!allowed.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso aos contatos comerciais.', 'CRM_CONTACT_ACCESS_DENIED');
  }
}

function scope(actor, id) {
  return [actor.companyId, actor.branchId, id];
}

function identifier(id, field) {
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(400, `Informe ${field} válido.`, 'CRM_CONTACT_INVALID_ID');
  }
  return id;
}

function text(value, field, limit, optional = false) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string') fail(400, `Informe ${field}.`, 'CRM_CONTACT_INVALID_FIELDS');
  const clean = value.trim().normalize('NFC');
  if (optional && !clean) return null;
  if (!clean || clean.length > limit || /\p{Cc}/u.test(clean)) {
    fail(400, `Informe ${field} com até ${limit} caracteres.`, 'CRM_CONTACT_INVALID_FIELDS');
  }
  return clean;
}

function validateKeys(payload, allowed) {
  if (Object.keys(payload).some(key => !allowed.includes(key))) {
    fail(400, 'A solicitação contém campos não aceitos para o contato comercial.', 'CRM_CONTACT_INVALID_FIELDS');
  }
}

function profile(payload) {
  const workEmail = text(payload.workEmail, 'o e-mail profissional', 254, true);
  if (workEmail && !emailFormat.test(workEmail)) {
    fail(400, 'Informe um endereço de e-mail profissional válido.', 'CRM_CONTACT_INVALID_EMAIL');
  }
  return {
    name: text(payload.name, 'o nome profissional', 120),
    jobTitle: text(payload.jobTitle, 'a função profissional', 100, true),
    workEmail,
  };
}

async function addEvent(client, actor, contact, action, reason, changedFields) {
  await client.query(
    `INSERT INTO erp_crm_contact_event (company_id, branch_id, contact_id, version, action, actor_id, reason, changed_fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [...scope(actor, contact.id), contact.version, action, actor.id, reason, changedFields],
  );
}

async function readContactPage(db, actor, selection, columns) {
  const { partnerId, cursor, status = 'ALL', name, limit } = selection ?? {};
  authorize(actor);
  const term = name === undefined ? null : text(name, 'um trecho do nome profissional', 120);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite de 1 a 100 contatos.', 'CRM_CONTACT_INVALID_LIMIT');
  }
  const filters = {
    partnerId: partnerId === undefined ? null : identifier(partnerId, 'um cliente').toLowerCase(),
    cursor: cursor === undefined ? null : identifier(cursor, 'um cursor').toLowerCase(),
    status,
    ...(term === null ? {} : { nameSearchApplied: true }),
    ...(limit === undefined ? {} : { limit: size }),
  };
  if (!['ALL', 'ACTIVE', 'INACTIVE'].includes(status)) {
    fail(400, 'Informe uma situação válida para filtrar os contatos comerciais.', 'CRM_CONTACT_INVALID_STATUS');
  }
  const active = status === 'ALL' ? null : status === 'ACTIVE';
  const { rows } = await db.query(
    `WITH filtered AS NOT MATERIALIZED (SELECT ${columns}
     FROM erp_crm_contact contact ${partnerJoin}
     WHERE contact.company_id = $1 AND contact.branch_id = $2 AND ($3::uuid IS NULL OR contact.partner_id = $3)
       AND ($5::boolean IS NULL OR contact.active = $5)
       AND ($7::text IS NULL OR strpos(lower(contact.name), lower($7)) > 0)
    ), page AS (
      SELECT * FROM filtered WHERE ($4::uuid IS NULL OR id > $4) ORDER BY id LIMIT $6
    ) SELECT page.*, counts.total FROM (
      SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total
    ) counts LEFT JOIN page ON true ORDER BY page.id`,
    [...scope(actor, filters.partnerId), filters.cursor, active, size + 1, term, limit !== undefined],
  );
  const contacts = rows[0].id ? rows.slice(0, size).map(({ total, ...contact }) => contact) : [];
  return { filters, contacts, nextCursor: rows.length > size ? contacts.at(-1).id : null,
    ...(limit === undefined ? {} : { total: rows[0].total }) };
}

export async function listContacts(db, actor, selection) {
  const { filters, ...page } = await readContactPage(db, actor, selection, `${fields}, partner.name AS "partnerName"`);
  return page;
}

export async function exportContactRegistry(db, actor, selection) {
  const registry = await readContactPage(db, actor, selection, metadataFields);
  return { schemaVersion: 1, ...registry };
}

export async function getContact(db, actor, id) {
  authorize(actor);
  const { rows: [contact] } = await db.query(
    `SELECT ${fields}, partner.name AS "partnerName",
       COALESCE((SELECT jsonb_agg(to_jsonb(history) ORDER BY history.version DESC)
         FROM (SELECT version, action, actor_id AS "actorId", reason, changed_fields AS "changedFields", occurred_at AS "occurredAt"
           FROM erp_crm_contact_event
           WHERE company_id = contact.company_id AND branch_id = contact.branch_id AND contact_id = contact.id
           ORDER BY version DESC LIMIT 100) history), '[]'::jsonb) AS history
     FROM erp_crm_contact contact ${partnerJoin}
     WHERE contact.company_id = $1 AND contact.branch_id = $2 AND contact.id = $3`,
    scope(actor, identifier(id, 'um contato')),
  );
  if (!contact) fail(404, 'Contato comercial não encontrado nesta filial.', 'CRM_CONTACT_NOT_FOUND');
  return { ...contact, historyTruncated: contact.version > contact.history.length };
}

export async function createContact(client, actor, payload) {
  authorize(actor, ['crm_agent']);
  validateKeys(payload, ['partnerId', ...profileFields]);
  const { name, jobTitle, workEmail } = profile(payload);
  const partner = await findActiveCustomer(client, actor, payload.partnerId);
  const { rows: [contact] } = await client.query(
    `INSERT INTO erp_crm_contact AS contact (id, company_id, branch_id, partner_id, name, job_title, work_email, created_by)
     VALUES ($3, $1, $2, $4, $5, $6, $7, $8) RETURNING ${fields}`,
    [...scope(actor, randomUUID()), partner.id, name, jobTitle, workEmail, actor.id],
  );
  await addEvent(client, actor, contact, 'create', null, []);
  return { ...contact, partnerName: partner.name };
}

export async function actOnContact(client, actor, id, action, payload) {
  authorize(actor);
  if (!['revise', 'deactivate', 'reactivate'].includes(action)) {
    fail(404, 'Ação de contato comercial não encontrada.', 'CRM_CONTACT_ACTION_NOT_FOUND');
  }
  const revise = action === 'revise';
  authorize(actor, revise ? ['crm_agent'] : ['crm_manager']);
  validateKeys(payload, revise ? ['version', 'reason', ...profileFields] : ['version', 'reason']);
  if (!Number.isInteger(payload.version) || payload.version < 1 || payload.version >= 2_147_483_647) {
    fail(400, 'Informe a versão atual do contato.', 'CRM_CONTACT_INVALID_VERSION');
  }
  const reason = text(payload.reason, 'a justificativa', 400);
  const contactScope = scope(actor, identifier(id, 'um contato'));
  const { rows: [current] } = await client.query(
    `SELECT ${fields}, partner.name AS "partnerName" FROM erp_crm_contact contact ${partnerJoin}
     WHERE contact.company_id = $1 AND contact.branch_id = $2 AND contact.id = $3 FOR UPDATE OF contact`, contactScope,
  );
  if (!current) fail(404, 'Contato comercial não encontrado nesta filial.', 'CRM_CONTACT_NOT_FOUND');
  if (current.version !== payload.version) fail(409, 'A versão do contato mudou. Recarregue o cadastro.', 'CRM_CONTACT_VERSION_CONFLICT');
  if (current.active !== (action !== 'reactivate')) {
    fail(409, 'O contato não está na situação necessária para esta ação.', 'CRM_CONTACT_INVALID_STATE');
  }
  const partner = action === 'deactivate' ? null : await findActiveCustomer(client, actor, current.partnerId);
  const next = revise ? profile({ ...current, ...payload }) : current;
  const changes = revise ? profileFields.filter(key => next[key] !== current[key]) : ['active'];
  if (!changes.length) fail(400, 'Altere ao menos um campo antes de registrar uma revisão.', 'CRM_CONTACT_NO_CHANGES');
  const { rows: [contact] } = await client.query(
    `UPDATE erp_crm_contact AS contact
     SET name = $4, job_title = $5, work_email = $6, active = $7, version = version + 1, updated_at = clock_timestamp()
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${fields}`,
    [...contactScope, next.name, next.jobTitle, next.workEmail, action !== 'deactivate'],
  );
  await addEvent(client, actor, contact, action, reason, changes);
  return { ...contact, partnerName: partner?.name ?? current.partnerName };
}
