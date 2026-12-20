import { createPartner, createProduct, normalizePartnerDraft, normalizeProductDraft } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';
import { recordMasterImportBatch } from './reconciliation.mjs';

const definitions = {
  partners: { fields: ['name', 'taxId', 'taxCountry', 'kind'], normalize: normalizePartnerDraft, key: 'taxId',
    duplicate: 'DUPLICATE_PARTNER', create: createPartner },
  products: { fields: ['sku', 'name', 'unit'], normalize: normalizeProductDraft, key: 'sku',
    duplicate: 'DUPLICATE_PRODUCT', create: createProduct },
};
const maximumRows = 100;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowError(code, message) { return { code, message }; }

function inputGroups(actor, payload) {
  if (actor.role !== 'master_data') fail(403, 'Perfil sem permissão para importar cadastros.', 'MASTER_DATA_ACCESS_DENIED');
  if (!isObject(payload) || Object.keys(payload).some(key => !Object.hasOwn(definitions, key))) {
    fail(400, 'Envie um objeto com as coleções partners ou products.', 'INVALID_MASTER_IMPORT');
  }
  const groups = Object.keys(definitions).map(collection => {
    const input = Object.hasOwn(payload, collection) ? payload[collection] : [];
    if (!Array.isArray(input)) fail(400, `A coleção ${collection} deve ser uma lista.`, 'INVALID_MASTER_IMPORT');
    return [collection, input];
  });
  const count = groups.reduce((total, [, input]) => total + input.length, 0);
  if (count === 0 || count > maximumRows) {
    fail(400, `Envie um lote de 1 a ${maximumRows} linhas.`, 'INVALID_MASTER_IMPORT_SIZE');
  }
  return groups;
}

function normalizeRows(groups) {
  const rows = [];
  for (const [collection, inputs] of groups) {
    const definition = definitions[collection];
    for (const [index, value] of inputs.entries()) {
      const row = { collection, row: index + 1, key: null, issues: [] };
      rows.push(row);
      if (!isObject(value) || Object.keys(value).some(field => !definition.fields.includes(field))) {
        row.issues.push(rowError('INVALID_IMPORT_ROW', 'Linha inválida ou campo fora do leiaute de importação.'));
        continue;
      }
      try {
        const draft = definition.normalize(value);
        row.key = draft[definition.key];
        row.draft = draft;
      } catch (error) {
        if (error.statusCode !== 400) throw error;
        row.issues.push(rowError(error.code, error.message));
      }
    }
  }
  return rows;
}

function report(rows) {
  return {
    ready: rows.every(row => row.issues.length === 0),
    total: rows.length,
    rows: rows.map(({ collection, row, key, issues }) => ({ collection, row, key, issues })),
  };
}

async function inspectImport(db, actor, payload) {
  const rows = normalizeRows(inputGroups(actor, payload));
  const index = { partners: new Map(), products: new Map() };
  for (const row of rows) {
    if (row.key === null) continue;
    const siblings = index[row.collection].get(row.key) ?? [];
    siblings.push(row);
    index[row.collection].set(row.key, siblings);
  }
  for (const group of Object.values(index)) {
    for (const siblings of group.values()) {
      if (siblings.length > 1) {
        for (const row of siblings) row.issues.push(rowError('DUPLICATE_IMPORT_KEY', 'A chave se repete no lote.'));
      }
    }
  }

  if (index.partners.size || index.products.size) {
    const { rows: existing } = await db.query(
      `SELECT 'partners' AS collection, tax_id AS key FROM erp_partner WHERE company_id = $1 AND tax_id = ANY($2::text[])
       UNION ALL
       SELECT 'products' AS collection, sku AS key FROM erp_product WHERE company_id = $1 AND sku = ANY($3::text[])`,
      [actor.companyId, [...index.partners.keys()], [...index.products.keys()]],
    );
    for (const { collection, key } of existing) {
      const issue = rowError(definitions[collection].duplicate, 'A chave já está cadastrada na empresa.');
      for (const row of index[collection].get(key)) row.issues.push(issue);
    }
  }
  return rows;
}

export async function previewMasterImport(db, actor, payload) {
  return report(await inspectImport(db, actor, payload));
}

function failImport(rows, statusCode, code) {
  throw Object.assign(new Error('O lote contém erros e não foi importado.'), { statusCode, code, details: report(rows) });
}

export async function applyMasterImport(client, actor, payload) {
  const rows = await inspectImport(client, actor, payload);
  if (rows.some(row => row.issues.length)) {
    const conflictOnly = rows.every(row => row.issues.every(issue => issue.code === definitions[row.collection].duplicate));
    failImport(rows, conflictOnly ? 409 : 422, conflictOnly ? 'MASTER_IMPORT_CONFLICT' : 'INVALID_MASTER_IMPORT_ROWS');
  }
  const created = new Map();
  const ordered = [...rows].sort((a, b) => {
    const first = `${a.collection}:${a.key}`;
    const second = `${b.collection}:${b.key}`;
    return first < second ? -1 : first > second ? 1 : 0;
  });
  for (const { collection, row, draft, key } of ordered) {
    const definition = definitions[collection];
    try {
      const record = await definition.create(client, actor, draft);
      created.set(`${collection}:${key}`, { collection, row, record });
    } catch (error) {
      if (error.code !== definition.duplicate) throw error;
      const original = rows.find(item => item.collection === collection && item.row === row);
      original.issues.push(rowError(definition.duplicate, 'A chave passou a existir durante a importação.'));
      failImport(rows, 409, 'MASTER_IMPORT_CONFLICT');
    }
  }
  const records = rows.map(row => created.get(`${row.collection}:${row.key}`));
  const batchId = await recordMasterImportBatch(client, actor, records);
  return { batchId, total: rows.length, created: records };
}
