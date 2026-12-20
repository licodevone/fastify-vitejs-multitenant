import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { applyPurchaseAction } from '../procurement/index.mjs';
import { fail } from './errors.mjs';
import { branches, companies } from './organization.mjs';

async function transaction(pool, execute) {
  const client = await pool.connect();
  let discardClient;
  try {
    await client.query('BEGIN');
    const result = await execute(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { discardClient = rollbackError; }
    throw error;
  } finally {
    client.release(discardClient);
  }
}

export async function migrate(pool) {
  const migration = await readFile(new URL('./001-initial.sql', import.meta.url), 'utf8');
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(115180, 1)');
    await client.query('CREATE TABLE IF NOT EXISTS erp_migration (version integer PRIMARY KEY)');
    const current = await client.query('SELECT version FROM erp_migration WHERE version = 1');
    if (current.rowCount) return;
    await client.query(migration);
    for (const company of companies) {
      await client.query('INSERT INTO erp_company (id, name) VALUES ($1, $2)', [company.id, company.name]);
    }
    for (const branch of branches) {
      await client.query('INSERT INTO erp_branch (company_id, id, name, jurisdiction) VALUES ($1, $2, $3, $4)',
        [branch.companyId, branch.id, branch.name, branch.jurisdiction]);
    }
    await client.query('INSERT INTO erp_migration (version) VALUES (1)');
  });
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const fields = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`);
  return `{${fields.join(',')}}`;
}

async function reserveReference(client, purchase, action, payload) {
  const references = {
    invoice: [purchase.supplier, payload.invoiceId],
    pay: ['', payload.paymentId],
    reconcile: ['', payload.reference],
  };
  const reference = Object.hasOwn(references, action) ? references[action] : undefined;
  if (!reference || typeof reference[0] !== 'string' || typeof reference[1] !== 'string') return;
  const [issuer, externalId] = reference.map(value => value.normalize('NFC').trim().toLowerCase());
  const reserved = await client.query(
    `INSERT INTO erp_external_reference (company_id, kind, issuer, external_id, purchase_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [purchase.companyId, action, issuer, externalId, purchase.id],
  );
  if (!reserved.rowCount) fail(409, 'Esta referência já foi utilizada nesta empresa.', 'DUPLICATE_REFERENCE');
}

export function createPurchaseStore(pool) {
  return {
    async list(actor) {
      const { rows } = await pool.query(
        `SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2
         ORDER BY updated_at DESC, id DESC`,
        [actor.companyId, actor.branchId],
      );
      return rows.map(row => row.snapshot);
    },

    async get(actor, id) {
      const result = await pool.query(
        'SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3',
        [actor.companyId, actor.branchId, id],
      );
      if (!result.rowCount) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
      return result.rows[0].snapshot;
    },

    async mutate({ actor, id, action, payload, key }) {
      const fingerprint = stableJson({ id, action, payload });
      const requestKey = [actor.companyId, actor.branchId, actor.id, key];
      return transaction(pool, async client => {
        const reservation = await client.query(
          `INSERT INTO erp_action_request (company_id, branch_id, actor_id, request_key, fingerprint)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [...requestKey, fingerprint],
        );
        if (!reservation.rowCount) {
          const saved = (await client.query(
            `SELECT fingerprint, result FROM erp_action_request
             WHERE company_id = $1 AND branch_id = $2 AND actor_id = $3 AND request_key = $4`, requestKey,
          )).rows[0];
          if (saved.fingerprint !== fingerprint) fail(409, 'Esta chave já foi usada em outra operação.', 'IDEMPOTENCY_CONFLICT');
          return saved.result;
        }

        let previous = null;
        if (id) {
          const current = await client.query(
            `SELECT snapshot FROM erp_purchase
             WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
            [actor.companyId, actor.branchId, id],
          );
          if (!current.rowCount) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
          previous = current.rows[0].snapshot;
        }

        const purchase = await applyPurchaseAction(previous, action, { ...payload, ...(id ? {} : { id: randomUUID() }) }, actor);
        if (previous) {
          await client.query('UPDATE erp_purchase SET snapshot = $2, updated_at = clock_timestamp() WHERE id = $1',
            [purchase.id, purchase]);
        } else {
          await client.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
            [purchase.id, actor.companyId, actor.branchId, purchase]);
        }
        await reserveReference(client, purchase, action, payload);
        await client.query(
          'INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key) VALUES ($1, $2, $3, $4)',
          [purchase.id, actor.id, action, key],
        );
        await client.query(
          `UPDATE erp_action_request SET result = $5
           WHERE company_id = $1 AND branch_id = $2 AND actor_id = $3 AND request_key = $4`,
          [...requestKey, purchase],
        );
        return purchase;
      });
    },
  };
}
