import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { comparePartnerVersions, compareProductVersions, createPartner, createProduct, exportPartnerDossier, exportPartnerRegistry, exportProductDossier, exportProductRegistry,
  listPartners, listProducts, revisePartner, reviseProduct } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

async function setupCatalog(t) {
  const schema = `erp_catalog_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './005-master-data.sql', './008-partner-tax-country.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query("INSERT INTO erp_company VALUES ('co', 'Empresa'), ('other', 'Outra empresa')");
  return db;
}

test('confere a versão vigente dos produtos antes da paginação e dentro da empresa', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  const actor = { id: 'cadastro', role: 'master_data', companyId: 'co' };
  const other = { ...actor, companyId: 'other' };
  for (const sku of ['P-01', 'P-02', 'P-03']) await createProduct(db, actor, { sku, name: 'Peça', unit: 'UN' });
  await createProduct(db, other, { sku: 'P-02', name: 'Peça', unit: 'UN' });
  await reviseProduct(db, other, 'P-02', { version: 1, name: 'Peça da outra empresa' });
  await db.query(`UPDATE erp_product SET version = 2 WHERE company_id = 'co' AND sku = 'P-02';
    UPDATE erp_product SET name = 'Peça renomeada fora da trilha' WHERE company_id = 'co' AND sku = 'P-03'`);

  const filters = { auditCoverage: '1', limit: '1', unit: 'un' };
  const first = await listProducts(db, actor, null, filters);
  assert.equal(first.products[0].auditStatus, 'MATCHED');
  assert.equal(first.total, '3');
  assert.equal(first.nextCursor, 'P-01');
  assert.deepEqual(first.auditSummary, { matched: '1', missing: '1', divergent: '1' });
  const next = await listProducts(db, actor, first.nextCursor, filters);
  assert.equal(next.products[0].auditStatus, 'MISSING');
  assert.deepEqual(next.auditSummary, first.auditSummary);
  assert.deepEqual(await exportProductRegistry(db, actor, { ...filters, cursor: first.nextCursor }), {
    schemaVersion: 1, filters: { ...filters, limit: 1, cursor: first.nextCursor }, ...next,
  });
  const divergent = await listProducts(db, actor, null, { auditStatus: 'DIVERGENT', limit: '1' });
  assert.equal(divergent.total, '1');
  assert.equal(divergent.products[0].sku, 'P-03');
  assert.deepEqual(divergent.auditSummary, { matched: '0', missing: '0', divergent: '1' });
  assert.deepEqual((await listProducts(db, other, null, filters)).auditSummary, { matched: '1', missing: '0', divergent: '0' });
  await assert.rejects(listProducts(db, actor, null, { auditCoverage: '0' }), { code: 'INVALID_CATALOG_AUDIT_COVERAGE' });
  await assert.rejects(listProducts(db, actor, null, { auditStatus: 'UNKNOWN' }), { code: 'INVALID_CATALOG_AUDIT_STATUS' });
  await db.query(`UPDATE erp_master_change SET occurred_at = CASE entity_id WHEN 'P-01' THEN '2000-01-01T23:59:59.999999Z'::timestamptz
    ELSE '2000-01-02T00:00:00Z'::timestamptz END WHERE company_id = 'co' AND entity = 'product'`);
  const auditWindow = { auditFrom: '2000-01-01', auditTo: '2000-01-01' };
  const dated = await listProducts(db, actor, null, auditWindow);
  assert.equal(dated.total, '1');
  assert.equal(dated.nextCursor, null);
  assert.deepEqual(dated.auditSummary, { matched: '1', missing: '0', divergent: '0' });
  assert.deepEqual(dated.products.map(row => [row.sku, row.auditRecordedAt.toISOString()]), [['P-01', '2000-01-01T23:59:59.999Z']]);
  assert.deepEqual(await exportProductRegistry(db, actor, auditWindow), {
    schemaVersion: 1, filters: { cursor: null, ...auditWindow }, ...dated,
  });
  assert.deepEqual((await listProducts(db, actor, null, { auditFrom: '2000-01-02', auditTo: '2000-01-02' })).products.map(row => row.sku), ['P-03']);
  await assert.rejects(listProducts(null, actor, null, { auditFrom: '2000-02-30' }), { code: 'INVALID_CATALOG_AUDIT_WINDOW' });
  await db.query(`UPDATE erp_master_change SET occurred_at = CASE entity_id WHEN 'P-01' THEN statement_timestamp() - interval '60 hours'
    ELSE statement_timestamp() - interval '36 hours' END WHERE company_id = 'co' AND entity = 'product'`);
  const aging = { minAuditAgeDays: '2' };
  const aged = await listProducts(db, actor, null, aging);
  assert.equal(aged.total, '1');
  assert.deepEqual(aged.products.map(row => [row.sku, row.auditAgeDays]), [['P-01', 2]]);
  assert.deepEqual(aged.auditSummary, { matched: '1', missing: '0', divergent: '0' });
  assert.deepEqual(await exportProductRegistry(db, actor, aging), { schemaVersion: 1, filters: { cursor: null, minAuditAgeDays: 2 }, ...aged });
  assert.equal((await listProducts(db, other, null, aging)).total, '0');
  const bounded = { minAuditAgeDays: '1', maxAuditAgeDays: '2', limit: '1', unit: 'un' };
  const boundedFirst = await listProducts(db, actor, null, bounded);
  assert.equal(boundedFirst.nextCursor, 'P-01');
  assert.equal(boundedFirst.total, '2');
  assert.deepEqual(boundedFirst.auditSummary, { matched: '1', missing: '0', divergent: '1' });
  const boundedLast = await listProducts(db, actor, boundedFirst.nextCursor, bounded);
  assert.deepEqual(boundedLast.products.map(row => [row.sku, row.auditAgeDays]), [['P-03', 1]]);
  assert.equal(boundedLast.total, '2');
  assert.deepEqual(boundedLast.auditSummary, boundedFirst.auditSummary);
  assert.deepEqual(await exportProductRegistry(db, actor, { ...bounded, cursor: boundedFirst.nextCursor }), {
    schemaVersion: 1, filters: { ...bounded, cursor: boundedFirst.nextCursor, limit: 1, minAuditAgeDays: 1, maxAuditAgeDays: 2 }, ...boundedLast,
  });
  assert.equal((await listProducts(db, actor, null, { maxAuditAgeDays: 0 })).total, '0');
  await assert.rejects(listProducts(null, actor, null, { minAuditAgeDays: '2', maxAuditAgeDays: '1' }),
    { code: 'INVALID_CATALOG_AUDIT_AGE' });
});

test('confere metadados de parceiros por versão e empresa sem expor dados fiscais na exportação', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  const actor = { id: 'cadastro', role: 'master_data', companyId: 'co' };
  const matched = await createPartner(db, actor, { name: 'Fornecedor reservado', taxId: '04.252.011/0001-10', kind: 'supplier' });
  const missingId = 'a0000000-0000-4000-8000-000000000102';
  const divergentId = 'a0000000-0000-4000-8000-000000000103';
  await db.query(`INSERT INTO erp_partner (company_id, id, name, tax_id, tax_country, kind, version)
      VALUES ('co', $1, 'Fornecedor reservado ausente', '501964843', 'PT', 'supplier', 2),
        ('co', $2, 'Fornecedor reservado divergente', '501442600', 'PT', 'supplier', 2)`, [missingId, divergentId]);
  await db.query(`INSERT INTO erp_master_change (company_id, entity, entity_id, version, actor_id, after_snapshot)
      VALUES ('other', 'partner', $1, 2, 'cadastro', $2),
        ('co', 'partner', $1, 1, 'cadastro', $2),
        ('co', 'partner', $3, 2, 'cadastro', $4)`,
    [missingId, { id: missingId, taxCountry: 'PT', kind: 'supplier', active: true, version: 2 },
      divergentId, { id: divergentId, taxCountry: 'PT', kind: 'both', active: true, version: 2 }]);

  const selection = { name: 'FORNECEDOR RESERVADO', limit: '1', auditCoverage: '1' };
  const first = await listPartners(db, actor, null, selection);
  assert.equal(first.total, '3');
  assert.deepEqual(first.auditSummary, { matched: '1', missing: '1', divergent: '1' });
  const second = await listPartners(db, actor, first.nextCursor, selection);
  assert.deepEqual(second.auditSummary, first.auditSummary);
  const divergent = await exportPartnerRegistry(db, actor, { ...selection, auditStatus: 'DIVERGENT' });
  assert.deepEqual(divergent, {
    schemaVersion: 1, filters: { cursor: null, nameSearchApplied: true, limit: 1, auditCoverage: '1', auditStatus: 'DIVERGENT' },
    partners: [{ id: divergentId, taxCountry: 'PT', kind: 'supplier', active: true, version: 2, auditStatus: 'DIVERGENT' }],
    auditSummary: { matched: '0', missing: '0', divergent: '1' }, nextCursor: null, total: '1',
  });
  assert.deepEqual((await listPartners(db, actor, null, { auditStatus: 'MATCHED' })).partners,
    [{ ...matched, auditStatus: 'MATCHED' }]);
  assert.deepEqual((await listPartners(db, actor, null, { auditStatus: 'MISSING' })).partners.map(row => row.id), [missingId]);
  await assert.rejects(exportPartnerRegistry(db, actor, { auditCoverage: '0' }), { code: 'INVALID_CATALOG_AUDIT_COVERAGE' });
  await assert.rejects(listPartners(db, actor, null, { auditStatus: 'UNKNOWN' }), { code: 'INVALID_CATALOG_AUDIT_STATUS' });
  await db.query(`UPDATE erp_master_change SET occurred_at = '2000-01-02T00:00:00Z' WHERE company_id = 'co' AND entity_id = $1`, [divergentId]);
  const auditWindow = { auditFrom: '2000-01-02', auditTo: '2000-01-02', auditStatus: 'DIVERGENT' };
  const historical = await exportPartnerRegistry(db, actor, { ...selection, ...auditWindow });
  assert.deepEqual(historical.partners, [{ ...divergent.partners[0], auditRecordedAt: new Date('2000-01-02T00:00:00Z') }]);
  assert.deepEqual(historical.filters, { ...divergent.filters, ...auditWindow });
  assert.equal(historical.total, '1');
  assert.deepEqual(historical.auditSummary, divergent.auditSummary);
  const aged = await exportPartnerRegistry(db, actor, { ...selection, minAuditAgeDays: '2' });
  assert.equal(aged.total, '1');
  assert.equal(aged.filters.minAuditAgeDays, 2);
  assert.deepEqual(aged.partners.map(row => [row.id, row.auditRecordedAt, row.auditAgeDays > 2]),
    [[divergentId, new Date('2000-01-02T00:00:00Z'), true]]);
  assert.doesNotMatch(JSON.stringify(aged), /Fornecedor reservado|501442600/);
  const recent = await exportPartnerRegistry(db, actor, { ...selection, maxAuditAgeDays: '0' });
  assert.equal(recent.filters.maxAuditAgeDays, 0);
  assert.equal(recent.total, '1');
  assert.deepEqual(recent.auditSummary, { matched: '1', missing: '0', divergent: '0' });
  assert.deepEqual(recent.partners.map(row => [row.id, row.auditAgeDays]), [[matched.id, 0]]);
  assert.doesNotMatch(JSON.stringify(recent), /Fornecedor reservado|04252011000110/);
  await assert.rejects(listPartners(null, actor, null, { minAuditAgeDays: '36501' }), { code: 'INVALID_CATALOG_AUDIT_AGE' });
  await assert.rejects(exportPartnerRegistry(null, actor, { maxAuditAgeDays: '1.5' }), { code: 'INVALID_CATALOG_AUDIT_AGE' });
  await assert.rejects(listPartners(null, actor, null, { auditFrom: '2000-01-03', auditTo: '2000-01-02' }),
    { code: 'INVALID_CATALOG_AUDIT_WINDOW' });
});

test('exporta a página do cadastro de produtos com o mesmo cursor e escopo da empresa', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  await db.query(`
    INSERT INTO erp_product (company_id, sku, name, unit, active, version)
    SELECT 'co', 'ITEM-' || lpad(i::text, 3, '0'), 'Produto ' || i, 'UN', i <> 101, 2
    FROM generate_series(1, 101) AS items(i);
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('other', 'ITEM-001', 'Outro produto', 'UN');
  `);
  const actor = { companyId: 'co' };
  const initial = await listProducts(db, actor);
  assert.equal(initial.products.length, 100);
  assert.equal(initial.nextCursor, 'ITEM-100');
  assert.deepEqual(await exportProductRegistry(db, actor), { schemaVersion: 1, filters: { cursor: null }, ...initial });

  const cursor = initial.nextCursor;
  const final = await listProducts(db, actor, cursor);
  assert.deepEqual(final, {
    products: [{ sku: 'ITEM-101', name: 'Produto 101', unit: 'UN', active: false, version: 2 }],
    nextCursor: null,
  });
  assert.deepEqual(await exportProductRegistry(db, actor, { cursor }), { schemaVersion: 1, filters: { cursor }, ...final });
  const filters = { sku: 'ITEM-101', name: ' produto 101 ', active: 'false' };
  assert.deepEqual(await listProducts(db, actor, null, filters), final);
  assert.deepEqual(await exportProductRegistry(db, actor, filters), {
    schemaVersion: 1, filters: { cursor: null, sku: 'ITEM-101', name: 'produto 101', active: false }, ...final,
  });
  assert.deepEqual((await listProducts(db, actor, 'ITEM-101', filters)).products, []);
  assert.deepEqual((await listProducts(db, { companyId: 'other' }, null, filters)).products, []);
  assert.deepEqual((await listProducts(db, actor, null, { name: '%' })).products, []);
  const counted = await listProducts(db, actor, 'ITEM-099', { unit: ' un ', active: 'true', limit: '1' });
  assert.deepEqual(counted.products.map(row => row.sku), ['ITEM-100']);
  assert.equal(counted.total, '100');
  assert.deepEqual(await exportProductRegistry(db, actor, { unit: 'un', active: 'true', limit: '1', cursor: 'ITEM-099' }), {
    schemaVersion: 1, filters: { cursor: 'ITEM-099', unit: 'un', active: true, limit: 1 }, ...counted,
  });
  assert.deepEqual(await listProducts(db, actor, 'ITEM-101', { unit: 'UN', limit: '1' }), { products: [], nextCursor: null, total: '101' });
  assert.deepEqual(await listProducts(db, actor, null, { unit: 'U', limit: '1' }), { products: [], nextCursor: null, total: '0' });
  await assert.rejects(listProducts(db, actor, null, { limit: '101' }), { code: 'INVALID_CATALOG_PRODUCT_LIMIT' });
  await assert.rejects(listProducts(db, actor, null, { active: 'not-a-boolean' }), { code: 'INVALID_CATALOG_ACTIVE' });
  assert.equal((await exportProductRegistry(db, { companyId: 'other' })).products[0].name, 'Outro produto');
  await assert.rejects(exportProductRegistry(db, actor, { cursor: 'inválido' }), { code: 'INVALID_SKU' });
});

test('exporta apenas metadados da página de parceiros no escopo da empresa', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  await db.query(`
    INSERT INTO erp_partner (id, company_id, name, tax_id, tax_country, kind, active, version)
    SELECT ('a0000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
      'co', 'Parceiro ' || i, lpad(i::text, 9, '0'), 'PT', 'supplier', i <> 101, 2
    FROM generate_series(1, 101) AS partners(i);
    INSERT INTO erp_partner (id, company_id, name, tax_id, kind)
    VALUES ('f0000000-0000-4000-8000-000000000001', 'other', 'Outro parceiro', '00000000000001', 'customer');
  `);
  const actor = { companyId: 'co' };
  const first = await listPartners(db, actor);
  assert.equal(first.partners.length, 100);
  assert.equal(first.nextCursor, 'a0000000-0000-4000-8000-000000000100');
  assert.equal(first.partners[0].name, 'Parceiro 1');
  assert.equal(first.partners[0].taxId, '000000001');
  assert.deepEqual(await exportPartnerRegistry(db, actor), {
    schemaVersion: 1, filters: { cursor: null }, nextCursor: first.nextCursor,
    partners: first.partners.map(({ id, taxCountry, kind, active, version }) => ({ id, taxCountry, kind, active, version })),
  });

  assert.deepEqual(await exportPartnerRegistry(db, actor, { cursor: first.nextCursor.toUpperCase() }), {
    schemaVersion: 1, filters: { cursor: first.nextCursor }, nextCursor: null,
    partners: [{ id: 'a0000000-0000-4000-8000-000000000101', taxCountry: 'PT', kind: 'supplier', active: false, version: 2 }],
  });
  assert.deepEqual((await exportPartnerRegistry(db, { companyId: 'other' })).partners,
    [{ id: 'f0000000-0000-4000-8000-000000000001', taxCountry: 'BR', kind: 'customer', active: true, version: 1 }]);
  const id = 'a0000000-0000-4000-8000-000000000101';
  const filters = { id: id.toUpperCase(), taxCountry: 'PT', kind: 'supplier', active: 'false' };
  const selected = await listPartners(db, actor, null, filters);
  assert.deepEqual(selected.partners.map(row => row.id), [id]);
  assert.deepEqual(await exportPartnerRegistry(db, actor, filters), {
    schemaVersion: 1, filters: { cursor: null, id, taxCountry: 'PT', kind: 'supplier', active: false }, nextCursor: null,
    partners: [{ id, taxCountry: 'PT', kind: 'supplier', active: false, version: 2 }],
  });
  assert.deepEqual((await listPartners(db, actor, id, filters)).partners, []);
  assert.deepEqual((await listPartners(db, actor, null, { ...filters, kind: 'customer' })).partners, []);
  assert.deepEqual((await listPartners(db, { companyId: 'other' }, null, filters)).partners, []);
  const nameFilters = { name: ' PARCEIRO 1 ', taxCountry: 'PT', limit: '2' };
  const named = await listPartners(db, actor, null, nameFilters);
  assert.deepEqual(named.partners.map(row => row.name), ['Parceiro 1', 'Parceiro 10']);
  assert.equal(named.total, '13');
  const namedExport = await exportPartnerRegistry(db, actor, { ...nameFilters, cursor: named.nextCursor });
  assert.deepEqual(namedExport.filters, { cursor: named.nextCursor, taxCountry: 'PT', limit: 2, nameSearchApplied: true });
  assert.equal(namedExport.total, named.total);
  assert.equal(namedExport.partners.length, 2);
  assert.ok(namedExport.partners.every(row => !Object.hasOwn(row, 'name') && !Object.hasOwn(row, 'taxId')));
  assert.deepEqual(await listPartners(db, actor, null, { name: '%', limit: '1' }), { partners: [], nextCursor: null, total: '0' });
  await assert.rejects(listPartners(null, actor, null, { limit: '101' }), { code: 'INVALID_CATALOG_PARTNER_LIMIT' });
  await assert.rejects(exportPartnerRegistry(db, actor, { id: 'inválido' }), { code: 'INVALID_CATALOG_PARTNER_ID' });
  await assert.rejects(exportPartnerRegistry(db, actor, { cursor: 'inválido' }), { code: 'INVALID_CURSOR' });
});

test('dossiês guardam autoria e versões no escopo da empresa, com metadados minimizados para parceiro', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  const master = { companyId: 'co', id: 'catalog-owner', role: 'master_data' };
  const reviewer = { ...master, id: 'controller', role: 'controller' };
  const partner = await createPartner(db, master, { name: 'Nome fiscal original', taxId: '04.252.011/0001-10', kind: 'supplier' });
  await revisePartner(db, master, partner.id, { version: 1, name: 'Nome fiscal revisado', kind: 'both', active: false });
  const dossier = await exportPartnerDossier(db, reviewer, partner.id.toUpperCase());
  assert.deepEqual(dossier.partner, { id: partner.id, taxCountry: 'BR', kind: 'both', active: false, version: 2 });
  assert.deepEqual(dossier.history.map(({ version, actorId }) => [version, actorId]), [[2, master.id], [1, master.id]]);
  assert.equal(dossier.history[1].before, null);
  assert.deepEqual(dossier.history[0].after, dossier.partner);
  assert.ok(!JSON.stringify(dossier).includes('taxId'));
  assert.ok(!JSON.stringify(dossier).includes('Nome fiscal'));
  assert.equal(dossier.historyTruncated, false);
  await assert.rejects(exportPartnerDossier(db, { ...reviewer, companyId: 'other' }, partner.id), { code: 'PARTNER_NOT_FOUND' });
  await assert.rejects(exportPartnerDossier(db, { ...reviewer, role: 'requester' }, partner.id), { code: 'MASTER_DATA_ACCESS_DENIED' });
  const partnerComparison = await comparePartnerVersions(db, reviewer, partner.id.toUpperCase(), { fromVersion: 1, toVersion: 2 });
  assert.equal(partnerComparison.partnerId, partner.id);
  assert.equal(partnerComparison.nameChanged, true);
  assert.deepEqual(partnerComparison.before.partner, dossier.history[1].after);
  assert.deepEqual(partnerComparison.after.partner, dossier.history[0].after);
  assert.deepEqual(partnerComparison.changes, [
    { field: 'kind', before: 'supplier', after: 'both' }, { field: 'active', before: true, after: false },
  ]);
  assert.doesNotMatch(JSON.stringify(partnerComparison), /Nome fiscal|04252011000110|taxId/);
  await assert.rejects(comparePartnerVersions(db, { ...reviewer, companyId: 'other' }, partner.id, { fromVersion: 1, toVersion: 2 }),
    { code: 'PARTNER_NOT_FOUND' });
  await assert.rejects(comparePartnerVersions(db, reviewer, partner.id, { fromVersion: 1, toVersion: 3 }), { code: 'PARTNER_VERSION_NOT_FOUND' });

  const product = await createProduct(db, master, { sku: 'ITEM/01', name: 'Produto inicial', unit: 'UN' });
  const revised = await reviseProduct(db, master, product.sku, { version: 1, name: 'Produto revisado' });
  await createProduct(db, { ...master, companyId: 'other' }, { sku: product.sku, name: 'Produto de outra empresa', unit: 'UN' });
  const productDossier = await exportProductDossier(db, master, product.sku);
  assert.deepEqual(productDossier.product, revised);
  assert.deepEqual(productDossier.history[0].before, product);
  assert.deepEqual(productDossier.history[0].after, revised);
  assert.equal(productDossier.history.length, 2);
  assert.equal((await exportProductDossier(db, { ...master, companyId: 'other' }, product.sku)).history.length, 1);
  const inactive = await reviseProduct(db, master, product.sku, { version: 2, active: false });
  const comparison = await compareProductVersions(db, reviewer, product.sku, { fromVersion: '1', toVersion: '3' });
  assert.equal(comparison.currentVersion, 3);
  assert.deepEqual(comparison.before.product, product);
  assert.deepEqual(comparison.after.product, inactive);
  assert.deepEqual(comparison.changes, [
    { field: 'name', before: 'Produto inicial', after: 'Produto revisado' },
    { field: 'active', before: true, after: false },
  ]);
  await assert.rejects(compareProductVersions(db, { ...reviewer, companyId: 'other' }, product.sku, { fromVersion: 1, toVersion: 2 }),
    { code: 'PRODUCT_VERSION_NOT_FOUND' });
  await assert.rejects(compareProductVersions(null, reviewer, product.sku, { fromVersion: 3, toVersion: 1 }),
    { code: 'INVALID_PRODUCT_COMPARISON_VERSION' });

  await db.query(`UPDATE erp_master_change SET occurred_at = CASE version
      WHEN 1 THEN '2000-01-01T23:59:59.999999Z'::timestamptz ELSE '2000-01-02T00:00:00Z'::timestamptz END
    WHERE company_id = 'co' AND (
      (entity = 'partner' AND entity_id = $1) OR (entity = 'product' AND entity_id = $2))`, [partner.id, product.sku]);
  const cutoff = { asOf: '2000-01-01' };
  const historicalPartner = await exportPartnerDossier(db, reviewer, partner.id, cutoff);
  assert.deepEqual(historicalPartner.partner, { id: partner.id, taxCountry: 'BR', kind: 'supplier', active: true, version: 1 });
  assert.deepEqual(historicalPartner.history.map(row => row.version), [1]);
  assert.equal(historicalPartner.asOf, cutoff.asOf);
  assert.doesNotMatch(JSON.stringify(historicalPartner), /Nome fiscal|04252011000110|taxId/);
  const historicalProduct = await exportProductDossier(db, reviewer, product.sku, cutoff);
  assert.deepEqual(historicalProduct.product, product);
  assert.deepEqual(historicalProduct.history.map(row => row.version), [1]);
  assert.equal(historicalProduct.asOf, cutoff.asOf);
  assert.deepEqual((await exportProductDossier(db, reviewer, product.sku, { asOf: '2000-01-02' })).product, inactive);
  await assert.rejects(exportProductDossier(db, { ...reviewer, companyId: 'other' }, product.sku, cutoff),
    { code: 'MASTER_DATA_CUTOFF_VERSION_NOT_FOUND' });
  await assert.rejects(exportPartnerDossier(db, reviewer, partner.id, { asOf: '1999-12-31' }),
    { code: 'MASTER_DATA_CUTOFF_VERSION_NOT_FOUND' });
  await assert.rejects(exportProductDossier(null, reviewer, product.sku, { asOf: '2000-02-30' }),
    { code: 'INVALID_MASTER_DATA_DOSSIER_CUTOFF' });
});
