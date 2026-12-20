import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { buildCrossBorderPreflight, listCrossBorderSources } from './cross-border.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { companyId: 'company', branchId: 'br', role: 'controller' };
const payload = { sourceKind: 'sales', sourceId: randomUUID(), businessDate: '2026-12-19' };

test('conferência transfronteiriça valida perfil e entrada antes da leitura', async () => {
  const db = { query: () => assert.fail('consulta antes da validação') };
  await assert.rejects(listCrossBorderSources(db, { ...actor, role: 'sales' }), { code: 'CROSS_BORDER_ACCESS_DENIED' });
  for (const patch of [{ sourceKind: 'invoice' }, { sourceId: 'x' }, { businessDate: '2026-02-30' }, { country: 'PT' }]) {
    await assert.rejects(buildCrossBorderPreflight(db, actor, { ...payload, ...patch }), { code: 'INVALID_CROSS_BORDER_PREFLIGHT' });
  }
});

test('conferência BR e PT deriva os dois lados do documento no escopo da filial', { skip: !testUrl }, async t => {
  const schema = `erp_corridor_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../master-data/008-partner-tax-country.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('company','Empresa'), ('foreign','Outra empresa');
    INSERT INTO erp_branch VALUES ('company','br','São Paulo','BR-SP'), ('company','pt','Lisboa','PT'),
      ('company','other','Outra filial','BR-MG'), ('foreign','br','Externa','BR-SP');
    INSERT INTO erp_accounting_policy VALUES ('company','America/Sao_Paulo');`);
  const portuguesePartner = randomUUID();
  const brazilianPartner = randomUUID();
  const foreignPartner = randomUUID();
  await db.query(`INSERT INTO erp_partner (id,company_id,name,tax_id,tax_country,kind) VALUES
    ($1,'company','Parceiro português','500000050','PT','both'),
    ($2,'company','Parceiro brasileiro','11222333000181','BR','both'),
    ($3,'foreign','Parceiro externo','500000050','PT','both')`, [portuguesePartner, brazilianPartner, foreignPartner]);
  const baseline = { currency: 'EUR', totalMinor: '9007199254740995', status: 'CONFIRMED',
    timeline: [{ action: 'create', occurredAt: '2026-12-20T01:00:00Z' }] };
  const saleSnapshot = { ...baseline, customerPartner: { id: portuguesePartner, version: 1 } };
  const docOther = randomUUID();
  const docForeign = randomUUID();
  const wrongPartner = randomUUID();
  await db.query(`INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES
    ($1,'company','br',$2), ($3,'company','other',$2), ($4,'foreign','br',$5), ($6,'company','br',$5)`,
  [payload.sourceId, saleSnapshot, docOther, docForeign, { ...baseline, customerPartner: { id: foreignPartner, version: 1 } }, wrongPartner]);
  const purchaseId = randomUUID();
  await db.query(`INSERT INTO erp_purchase (id,company_id,branch_id,snapshot) VALUES ($1,'company','pt',$2)`, [
    purchaseId, { ...baseline, status: 'APPROVED', supplierPartner: { id: brazilianPartner, version: 1 } },
  ]);

  const listed = await listCrossBorderSources(db, actor);
  assert.deepEqual(listed, { truncated: false, sources: [{ sourceId: payload.sourceId, sourceKind: 'sales', status: 'CONFIRMED',
    currency: 'EUR', partnerName: 'Parceiro português', partnerCountry: 'PT' }] });
  const checked = await buildCrossBorderPreflight(db, actor, payload);
  assert.equal(checked.ready, true);
  assert.equal(checked.source.totalMinor, '9007199254740995');
  assert.deepEqual(checked.endpoints, { origin: { country: 'BR', jurisdiction: 'BR-SP', timeZone: 'America/Sao_Paulo' },
    destination: { country: 'PT', jurisdiction: 'PT', timeZone: 'Europe/Lisbon' } });
  assert.equal('taxId' in checked.partner, false);
  assert.deepEqual((await buildCrossBorderPreflight(db, actor, { ...payload, businessDate: '2026-12-18' })).issues, [{ code: 'DATE_BEFORE_SOURCE' }]);
  const portugal = await buildCrossBorderPreflight(db, { ...actor, branchId: 'pt' }, {
    sourceKind: 'purchase', sourceId: purchaseId, businessDate: '2026-12-20',
  });
  assert.equal(portugal.ready, true);
  assert.equal(portugal.endpoints.origin.country, 'BR');
  assert.equal(portugal.endpoints.destination.country, 'PT');
  assert.equal(portugal.endpoints.destination.timeZone, 'Europe/Lisbon');
  for (const sourceId of [docOther, docForeign]) {
    await assert.rejects(buildCrossBorderPreflight(db, actor, { ...payload, sourceId }), { code: 'CROSS_BORDER_SOURCE_NOT_FOUND' });
  }
  const inaccessiblePartner = await buildCrossBorderPreflight(db, actor, { ...payload, sourceId: wrongPartner });
  assert.equal(inaccessiblePartner.partner, null);
  assert.ok(inaccessiblePartner.issues.some(issue => issue.code === 'PARTNER_UNAVAILABLE'));

  const saved = await db.query('SELECT snapshot, updated_at FROM erp_sales_order WHERE id = $1', [payload.sourceId]);
  await db.query('UPDATE erp_partner SET version = 2, active = false WHERE id = $1', [portuguesePartner]);
  const stale = await buildCrossBorderPreflight(db, actor, payload);
  assert.equal(stale.ready, false);
  assert.deepEqual(stale.issues.map(issue => issue.code), ['PARTNER_UNAVAILABLE', 'PARTNER_VERSION_CHANGED']);
  assert.deepEqual((await listCrossBorderSources(db, actor)).sources, []);
  assert.deepEqual((await db.query('SELECT snapshot, updated_at FROM erp_sales_order WHERE id = $1', [payload.sourceId])).rows, saved.rows);
});
