import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { compareIncomingNfe, compareIncomingNfeInternalTests, compareIncomingNfeWithCurrentPurchase, exportIncomingNfe, exportIncomingNfeRegistry, getIncomingNfe,
  listBranchIncomingNfeInternalTests, listIncomingNfe, listIncomingNfeInternalTests, listIncomingNfePage, readIncomingNfeCoverage, readIncomingNfeHomologationDossier, readIncomingNfeHomologationReadiness,
  readIncomingNfeInternalTestCoverage, readIncomingNfeInternalTestValidity, readIncomingNfeInternalTestValidityPage,
  recordIncomingNfeInternalTest, registerIncomingNfe, reviewIncomingNfeInternalTest } from './incoming-document.mjs';
import { parseNfePreview } from './nfe.mjs';

const issuer = 'ZZZZZZZZZZZZ00';
const recipient = 'AAAAAAAAAAAA00';
const accessKey = `352612${issuer}55${'0'.repeat(22)}`;
const xmlLine = (number, code = 'VALVE', quantity = '1.5000', total = '1.85') =>
  `<det nItem="${number}"><prod><cProd>${code}</cProd><xProd>Válvula</xProd><NCM>00000000</NCM><CFOP>0000</CFOP>
    <uCom>UN</uCom><qCom>${quantity}</qCom><vUnCom>1.2300000000</vUnCom><vProd>${total}</vProd></prod></det>`;
const xmlDocument = (details, environment = '2') =>
  `<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
    <NFe><infNFe Id="NFe${accessKey}" versao="4.00"><ide><mod>55</mod><nNF>123</nNF><serie>1</serie>
    <dhEmi>2026-12-20T10:00:00-03:00</dhEmi><tpAmb>${environment}</tpAmb></ide>
    <emit><CNPJ>${issuer}</CNPJ><xNome>Emitente sintético</xNome></emit>
    <dest><CNPJ>${recipient}</CNPJ><xNome>Destinatário sintético</xNome></dest>${details}</infNFe></NFe>
    <protNFe versao="4.00"><infProt><tpAmb>${environment}</tpAmb><chNFe>${accessKey}</chNFe>
    <nProt>000000000000000</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;
const purchase = { revision: 2, currency: 'BRL', items: [{ sku: 'VALVE', quantity: 3, unitPriceMinor: 123 }] };

test('confere quantidade por SKU e arredondamento por linha sem afirmar validade fiscal', () => {
  const comparison = compareIncomingNfe(parseNfePreview(xmlDocument(xmlLine(1) + xmlLine(2))), purchase,
    { issuerCnpj: 'ZZ.ZZZ.ZZZ/ZZZZ-00', recipientCnpj: recipient });
  assert.equal(comparison.status, 'MATCHES_ORDER_FIELDS');
  assert.equal(comparison.verification, 'unverified');
  assert.equal(comparison.purchaseRevision, 2);
  assert.equal(comparison.details.declaredProductTotalMinor, '370');
  assert.equal(comparison.quantities[0].declaredScaled4, '30000');
  assert.equal(comparison.recipient.status, 'MATCHES_OPERATOR_DECLARATION');
});

test('relata parcial, quantidades agregadas acima do pedido, divergência decimal e SKU desconhecido', () => {
  const partial = compareIncomingNfe(parseNfePreview(xmlDocument(xmlLine(1))), purchase);
  assert.equal(partial.status, 'PARTIAL_ORDER_QUANTITY');
  const mixed = compareIncomingNfe(parseNfePreview(xmlDocument(xmlLine(1, 'VALVE', '2', '2.46') +
    xmlLine(2, 'VALVE', '2', '2.50') + xmlLine(3, 'valve'))), purchase);
  assert.equal(mixed.quantities[0].status, 'EXCEEDS_ORDER');
  assert.equal(mixed.status, 'REVIEW_REQUIRED');
  assert.deepEqual(mixed.lines[1].issues, ['PRODUCT_TOTAL_MISMATCH']);
  assert.deepEqual(mixed.lines[2].issues, ['UNMAPPED_PRODUCT_CODE']);
});

test('rejeita vínculo com CNPJ esperado divergente e não compara preço em moeda estrangeira', () => {
  const preview = parseNfePreview(xmlDocument(xmlLine(1)));
  assert.throws(() => compareIncomingNfe(preview, purchase, { recipientCnpj: issuer }), { code: 'NFE_PARTY_MISMATCH' });
  assert.equal(compareIncomingNfe(preview, { ...purchase, currency: 'USD' }).lines[0].issues[0], 'CURRENCY_REVIEW_REQUIRED');
});

test('cadastro mestre no pedido prevalece sobre declaração do operador', () => {
  const preview = parseNfePreview(xmlDocument(xmlLine(1)));
  const linked = { ...purchase, supplierPartner: { taxId: issuer } };
  assert.deepEqual(compareIncomingNfe(preview, linked).issuer, { status: 'MATCHES_PARTNER_MASTER', expected: issuer });
  assert.throws(() => compareIncomingNfe(preview, linked, { issuerCnpj: recipient }), { code: 'NFE_PARTNER_DECLARATION_CONFLICT' });
  assert.throws(() => compareIncomingNfe(preview, { ...purchase, supplierPartner: { taxId: recipient } }), { code: 'NFE_PARTY_MISMATCH' });
});

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
test('pré-entrada PostgreSQL é isolada por filial, única por empresa e sem efeitos na compra', { skip: !databaseUrl }, async () => {
  const schema = `erp_nfe_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const db = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const actor = { id: 'fiscal-1', role: 'accounts', companyId: 'a', branchId: 'sp' };
  const other = { ...actor, branchId: 'mg' };
  const purchaseId = randomUUID();
  const otherId = randomUUID();
  const xml = xmlDocument(xmlLine(1) + xmlLine(2));
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await db.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../master-data/005-master-data.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('./006-incoming-nfe.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('./220-incoming-nfe-internal-tests.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('./229-incoming-nfe-internal-test-review.sql', import.meta.url), 'utf8'));
    await db.query("INSERT INTO erp_company VALUES ('a', 'Companhia A'); INSERT INTO erp_branch VALUES ('a', 'sp', 'Filial SP', 'BR-SP'), ('a', 'mg', 'Filial MG', 'BR-MG')");
    await db.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, 'a', 'sp', $3), ($2, 'a', 'mg', $3)", [purchaseId, otherId, purchase]);
    await assert.rejects(registerIncomingNfe(db, other, { purchaseId, xml }), { code: 'PURCHASE_NOT_FOUND' });
    await assert.rejects(registerIncomingNfe(db, actor, { purchaseId, xml: xmlDocument(xmlLine(1), '1') }), { code: 'NFE_DEMO_ENVIRONMENT_REQUIRED' });
    const results = await Promise.allSettled([registerIncomingNfe(db, actor, { purchaseId, xml }), registerIncomingNfe(db, actor, { purchaseId, xml })]);
    const [stored] = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    assert.ok(stored);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'NFE_DUPLICATE_ACCESS_KEY').length, 1);
    assert.equal(stored.provenance.xmlBytes, Buffer.byteLength(xml));
    assert.equal(stored.preview.verification, 'unverified');
    assert.deepEqual(await listIncomingNfe(db, actor, { purchaseId }), [stored]);
    const dossier = await exportIncomingNfe(db, actor, stored.id.toUpperCase());
    assert.deepEqual(dossier, { schemaVersion: 1, document: stored });
    assert.doesNotMatch(JSON.stringify(dossier), /<nfeProc/);
    await assert.rejects(exportIncomingNfe(db, other, stored.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(exportIncomingNfe(db, { ...actor, role: 'warehouse' }, stored.id), { code: 'FISCAL_ACCESS_DENIED' });
    await assert.rejects(exportIncomingNfe(db, actor, `${stored.id}\n`), { code: 'INVALID_ID' });
    assert.deepEqual(await listIncomingNfe(db, other), []);
    await assert.rejects(getIncomingNfe(db, other, stored.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(registerIncomingNfe(db, other, { purchaseId: otherId, xml }), { code: 'NFE_DUPLICATE_ACCESS_KEY' });
    await assert.rejects(listIncomingNfe(db, { ...actor, role: 'warehouse' }), { code: 'FISCAL_ACCESS_DENIED' });
    assert.deepEqual((await db.query('SELECT snapshot FROM erp_purchase WHERE id = $1', [purchaseId])).rows[0].snapshot, purchase);
    await db.query(`INSERT INTO erp_incoming_nfe
      (id, company_id, branch_id, purchase_id, access_key, preview, comparison, xml_bytes, source, imported_by, imported_at)
      SELECT gen_random_uuid(), 'a', 'sp', $1, lpad(seq::text, 44, '0'), $2,
        CASE seq WHEN 1 THEN '{"status":"REVIEW_REQUIRED","lines":[{"productCode":"OTHER","issues":["UNIT_PRICE_MISMATCH"]},{"productCode":"OTHER","issues":["UNIT_PRICE_MISMATCH"]},{"productCode":"VALVE","issues":[]}]}'
          WHEN 2 THEN '{"status":"REVIEW_REQUIRED","lines":[{"productCode":"VALVE","issues":[]}],"quantities":[{"sku":"VALVE","status":"EXCEEDS_ORDER"}]}'
          ELSE '{"status":"REVIEW_REQUIRED"}' END::jsonb, 1, 'manual-homologation-upload', 'fiscal-fixture', $3::timestamptz + interval '1 day'
      FROM generate_series(1, 101) seq`, [purchaseId, stored.preview, stored.provenance.importedAt]);
    assert.ok((await exportIncomingNfeRegistry(db, actor, { purchaseId })).truncated);
    const firstPage = await listIncomingNfePage(db, actor, { purchaseId, limit: '100' });
    assert.equal(firstPage.documents.length, 100);
    assert.equal(firstPage.filteredCount, '102');
    const summarySelection = { purchaseId, limit: '1', issueSummary: '1' };
    const summaryPage = await listIncomingNfePage(db, actor, summarySelection);
    assert.equal(summaryPage.filteredCount, '102');
    assert.deepEqual(summaryPage.issueCounts, {
      ZERO_QUANTITY: '0', UNMAPPED_PRODUCT_CODE: '0', CURRENCY_REVIEW_REQUIRED: '0',
      UNIT_PRICE_MISMATCH: '1', PRODUCT_TOTAL_MISMATCH: '0', EXCEEDS_ORDER: '1',
    });
    const summaryExport = await exportIncomingNfeRegistry(db, actor, { ...summarySelection, cursor: summaryPage.nextCursor });
    assert.deepEqual(summaryExport.issueCounts, summaryPage.issueCounts);
    assert.equal(summaryExport.filters.issueSummary, '1');
    assert.doesNotMatch(JSON.stringify(summaryExport), /accessKey|preview|provenance|issue_evidence|OTHER/);
    const valveSummary = await listIncomingNfePage(db, actor, { ...summarySelection, productCode: 'VALVE' });
    assert.equal(valveSummary.issueCounts.UNIT_PRICE_MISMATCH, '0');
    assert.equal(valveSummary.issueCounts.EXCEEDS_ORDER, '1');
    const isolatedSummary = await listIncomingNfePage(db, other, summarySelection);
    assert.ok(Object.values(isolatedSummary.issueCounts).every(count => count === '0'));
    await assert.rejects(listIncomingNfePage(null, actor, { issueSummary: '0' }), { code: 'INVALID_NFE_ISSUE_SUMMARY' });
    const issueSelection = { purchaseId, limit: '1', issue: 'UNIT_PRICE_MISMATCH' };
    const issuePage = await listIncomingNfePage(db, actor, issueSelection);
    assert.equal(issuePage.filteredCount, '1');
    assert.deepEqual(issuePage.documents[0].comparison.lines[0].issues, ['UNIT_PRICE_MISMATCH']);
    const issueExport = await exportIncomingNfeRegistry(db, actor, issueSelection);
    assert.deepEqual(issueExport.filters, { ...issueSelection, limit: 1 });
    assert.deepEqual(issueExport.documents.map(row => row.id), issuePage.documents.map(row => row.id));
    assert.doesNotMatch(JSON.stringify(issueExport), /accessKey|preview|provenance/);
    assert.equal((await listIncomingNfePage(db, actor, { ...issueSelection, issue: 'EXCEEDS_ORDER' })).filteredCount, '1');
    await assert.rejects(listIncomingNfePage(null, actor, { issue: 'UNKNOWN' }), { code: 'INVALID_NFE_COMPARISON_ISSUE' });
    const codeSelection = { purchaseId, productCode: ' VALVE ', limit: '1' };
    const codePage = await listIncomingNfePage(db, actor, codeSelection);
    assert.equal(codePage.filteredCount, '3');
    assert.equal(codePage.documents.length, 1);
    const nextCodeExport = await exportIncomingNfeRegistry(db, actor, { ...codeSelection, cursor: codePage.nextCursor });
    assert.deepEqual(nextCodeExport.filters, { ...codeSelection, productCode: 'VALVE', limit: 1, cursor: codePage.nextCursor });
    assert.equal(nextCodeExport.filteredCount, '3');
    assert.equal(nextCodeExport.documents.length, 1);
    assert.doesNotMatch(JSON.stringify(nextCodeExport), /accessKey|preview|comparison.*lines/);
    assert.equal((await listIncomingNfePage(db, actor, { ...issueSelection, productCode: 'VALVE' })).filteredCount, '0');
    assert.equal((await listIncomingNfePage(db, actor, { ...issueSelection, productCode: 'OTHER' })).filteredCount, '1');
    assert.equal((await listIncomingNfePage(db, actor, { ...codeSelection, issue: 'EXCEEDS_ORDER' })).filteredCount, '1');
    assert.equal((await listIncomingNfePage(db, actor, { ...codeSelection, productCode: 'OTHER', issue: 'EXCEEDS_ORDER' })).filteredCount, '0');
    assert.equal((await listIncomingNfePage(db, actor, { ...codeSelection, productCode: 'valve' })).filteredCount, '0');
    assert.equal((await listIncomingNfePage(db, other, codeSelection)).filteredCount, '0');
    await assert.rejects(listIncomingNfePage(null, actor, { productCode: ' ' }), { code: 'INVALID_NFE_PRODUCT_CODE' });
    assert.equal(firstPage.nextCursor, firstPage.documents.at(-1).id);
    const nextSelection = { purchaseId, cursor: firstPage.nextCursor.toUpperCase(), limit: 100 };
    const nextPage = await listIncomingNfePage(db, actor, nextSelection);
    assert.equal(nextPage.filteredCount, '102');
    assert.equal(nextPage.nextCursor, null);
    assert.equal(nextPage.documents.length, 2);
    assert.ok(nextPage.documents.every(row => !firstPage.documents.some(previous => previous.id === row.id)));
    assert.equal(nextPage.documents.at(-1).id, stored.id);
    const nextExport = await exportIncomingNfeRegistry(db, actor, nextSelection);
    assert.deepEqual(nextExport.documents.map(row => row.id), nextPage.documents.map(row => row.id));
    assert.deepEqual(nextExport.filters, { ...nextSelection, cursor: firstPage.nextCursor });
    assert.doesNotMatch(JSON.stringify(nextExport), /accessKey|preview|provenance|ZZZZZZZZZZZZ00|AAAAAAAAAAAA00/);
    assert.deepEqual(await listIncomingNfePage(db, actor, { ...nextSelection, comparisonStatus: 'MATCHES_ORDER_FIELDS' }), {
      documents: [stored], filteredCount: '1', nextCursor: null, truncated: false,
    });
    await assert.rejects(listIncomingNfePage(db, other, nextSelection), { code: 'INVALID_NFE_REGISTRY_CURSOR' });
    await assert.rejects(listIncomingNfePage(db, actor, { ...nextSelection, purchaseId: otherId }), { code: 'INVALID_NFE_REGISTRY_CURSOR' });
    await assert.rejects(listIncomingNfePage(null, actor, { limit: '101' }), { code: 'INVALID_NFE_REGISTRY_LIMIT' });
    const date = stored.provenance.importedAt.toISOString().slice(0, 10);
    const selection = { purchaseId: purchaseId.toUpperCase(), comparisonStatus: stored.comparison.status, from: date, to: date };
    assert.deepEqual(await listIncomingNfe(db, actor, selection), [stored]);
    const report = await exportIncomingNfeRegistry(db, actor, selection);
    assert.deepEqual(report, { schemaVersion: 1, filters: { ...selection, purchaseId }, truncated: false,
      documents: [{ id: stored.id, purchaseId, comparisonStatus: stored.comparison.status,
        purchaseRevision: stored.comparison.purchaseRevision, importedAt: stored.provenance.importedAt }] });
    assert.deepEqual((await exportIncomingNfeRegistry(db, other, selection)).documents, []);
    await assert.rejects(listIncomingNfe(null, actor, { comparisonStatus: 'INVALID' }), { code: 'INVALID_NFE_COMPARISON_STATUS' });
    await assert.rejects(exportIncomingNfeRegistry(null, actor, { from: '2027-02-01', to: '2027-01-01' }), { code: 'INVALID_NFE_IMPORT_WINDOW' });
    const original = await compareIncomingNfeWithCurrentPurchase(db, actor, stored.id);
    assert.equal(original.current.revision, purchase.revision);
    assert.equal(original.current.status, 'MATCHES_ORDER_FIELDS');
    assert.deepEqual(original.lines[0], { number: 1, productCode: 'VALVE', purchaseSku: 'VALVE', issues: [],
      declaredQuantity: '1.5000', declaredUnitPrice: '1.2300000000', declaredLineMinor: '185',
      orderUnitMinor: '123', expectedLineMinor: '185', recordedIssues: [] });
    const revised = { ...purchase, revision: 3, supplierPartner: { taxId: recipient },
      items: [{ sku: 'VALVE', quantity: 2, unitPriceMinor: 124 }],
      receipts: [{ status: 'RECORDED', items: [{ sku: 'VALVE', quantity: 2 }] },
        { status: 'REVERSED', items: [{ sku: 'VALVE', quantity: 1 }] }] };
    await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId, revised]);
    const compared = await compareIncomingNfeWithCurrentPurchase(db, { ...actor, role: 'controller' }, stored.id);
    assert.equal(compared.recorded.revision, 2);
    assert.deepEqual(compared.current, { revision: 3, status: 'REVIEW_REQUIRED', issuerStatus: 'NFE_PARTY_MISMATCH', currency: 'BRL' });
    assert.deepEqual(compared.lines[0].issues, ['UNIT_PRICE_MISMATCH', 'PRODUCT_TOTAL_MISMATCH']);
    assert.equal(compared.lines[0].orderUnitMinor, '124');
    assert.equal(compared.lines[0].expectedLineMinor, '186');
    assert.deepEqual(compared.quantities, [{ sku: 'VALVE', status: 'EXCEEDS_ORDER', declaredScaled4: '30000', orderedScaled4: '20000' }]);
    assert.doesNotMatch(JSON.stringify(compared), /<nfeProc|ZZZZZZZZZZZZ00|AAAAAAAAAAAA00|accessKey|provenance/);
    assert.deepEqual(await getIncomingNfe(db, actor, stored.id), stored);
    assert.deepEqual((await db.query('SELECT snapshot FROM erp_purchase WHERE id = $1', [purchaseId])).rows[0].snapshot, revised);
    await assert.rejects(compareIncomingNfeWithCurrentPurchase(db, other, stored.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(compareIncomingNfeWithCurrentPurchase(db, { ...actor, role: 'warehouse' }, stored.id), { code: 'FISCAL_ACCESS_DENIED' });
    await db.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('a', 'VALVE', 'Válvula', 'UN')");
    const empty = await readIncomingNfeCoverage(db, other, otherId);
    assert.equal(empty.documentCount, '0');
    assert.equal(empty.items[0].status, 'NO_DECLARATION');
    assert.deepEqual(empty.items[0].receipts, { status: 'NO_DECLARATION', receivedScaled4: '0', reversedScaled4: '0', differenceScaled4: null });
    await assert.rejects(readIncomingNfeCoverage(db, other, purchaseId), { code: 'PURCHASE_NOT_FOUND' });
    await assert.rejects(readIncomingNfeCoverage(db, { ...actor, role: 'warehouse' }, purchaseId), { code: 'FISCAL_ACCESS_DENIED' });
    await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId,
      { ...revised, supplierPartner: { taxId: issuer } }]);
    const upload = (details, suffix) => ({ purchaseId, xml: xmlDocument(details).replaceAll(accessKey, accessKey.slice(0, -1) + suffix) });
    await registerIncomingNfe(db, actor, upload(xmlLine(1, 'VALVE', '0.0001', '0.00') + xmlLine(2, 'UNKNOWN'), '1'));
    const matchedUnits = await readIncomingNfeCoverage(db, actor, purchaseId.toUpperCase());
    assert.equal(matchedUnits.revision, 3);
    assert.equal(matchedUnits.documentCount, '103');
    assert.deepEqual(matchedUnits.items[0], { sku: 'VALVE', unit: 'UN', status: 'EXCEEDS_ORDER', orderedScaled4: '20000',
      declaredScaled4: '3060001', differenceScaled4: '3040001', units: [{ unit: 'UN', quantityScaled4: '3060001', documentCount: '103' }],
      receipts: { status: 'DECLARED_ABOVE_RECEIVED', receivedScaled4: '20000', reversedScaled4: '10000', differenceScaled4: '3040001' } });
    assert.deepEqual(matchedUnits.unmapped, [{ productCode: 'UNKNOWN',
      units: [{ unit: 'UN', quantityScaled4: '15000', documentCount: '1' }] }]);
    await registerIncomingNfe(db, actor, upload(xmlLine(1).replace('<uCom>UN</uCom>', '<uCom>CX</uCom>'), '2'));
    const mixedUnits = await readIncomingNfeCoverage(db, actor, purchaseId);
    assert.equal(mixedUnits.items[0].status, 'UNIT_REVIEW_REQUIRED');
    assert.equal(mixedUnits.items[0].differenceScaled4, null);
    assert.deepEqual(mixedUnits.items[0].receipts, {
      status: 'UNIT_REVIEW_REQUIRED', receivedScaled4: '20000', reversedScaled4: '10000', differenceScaled4: null,
    });
    assert.deepEqual(mixedUnits.items[0].units.map(row => row.unit), ['CX', 'UN']);
    assert.doesNotMatch(JSON.stringify(mixedUnits), /accessKey|preview|issuer|provenance|<nfeProc/);
    await db.query(`UPDATE erp_incoming_nfe SET imported_at = CASE WHEN id = $1 THEN
      '2026-12-10T23:59:59Z'::timestamptz ELSE '2026-12-11T00:00:00Z'::timestamptz END
      WHERE purchase_id = $2`, [stored.id, purchaseId]);
    const timedReceipts = [
      { status: 'RECORDED', occurredAt: '2026-12-11T00:00:00Z', items: [{ sku: 'VALVE', quantity: 2 }] },
      { status: 'REVERSED', occurredAt: '2026-12-09T15:00:00Z', reversal: { occurredAt: '2026-12-11T00:00:00Z' },
        items: [{ sku: 'VALVE', quantity: 1 }] },
    ];
    const setReceiptHistory = receipts => db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1',
      [purchaseId, { ...revised, receipts }]);
    await setReceiptHistory(timedReceipts);
    const cutoff = { asOf: '2026-12-10' };
    const beforeReversal = await readIncomingNfeCoverage(db, actor, purchaseId, cutoff);
    assert.equal(beforeReversal.documentCount, '1');
    assert.equal(beforeReversal.asOf, cutoff.asOf);
    assert.equal(beforeReversal.orderAndUnitsBasis, 'CURRENT');
    assert.deepEqual(beforeReversal.items[0].receipts, { status: 'DECLARED_ABOVE_RECEIVED', receivedScaled4: '10000',
      reversedScaled4: '0', undatedScaled4: '0', differenceScaled4: '20000' });
    const afterReversal = await readIncomingNfeCoverage(db, actor, purchaseId, { asOf: '2026-12-11' });
    assert.equal(afterReversal.documentCount, '104');
    assert.deepEqual(afterReversal.items[0].receipts, { status: 'UNIT_REVIEW_REQUIRED', receivedScaled4: '20000',
      reversedScaled4: '10000', undatedScaled4: '0', differenceScaled4: null });
    await setReceiptHistory([...timedReceipts, { status: 'REVERSED', occurredAt: '2026-12-09T10:00:00Z',
      items: [{ sku: 'VALVE', quantity: 4 }] }]);
    const incomplete = await readIncomingNfeCoverage(db, actor, purchaseId, cutoff);
    assert.deepEqual(incomplete.items[0].receipts, { status: 'RECEIPT_HISTORY_INCOMPLETE', receivedScaled4: '10000',
      reversedScaled4: '0', undatedScaled4: '40000', differenceScaled4: null });
    await assert.rejects(readIncomingNfeCoverage(null, actor, purchaseId, { asOf: '2026-02-30' }), { code: 'INVALID_NFE_COVERAGE_CUTOFF' });

    await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId,
      { ...purchase, revision: 4, status: 'APPROVED', supplierPartner: { taxId: issuer } }]);
    const declared = await registerIncomingNfe(db, actor, { ...upload(xmlLine(1), '3'), recipientCnpj: recipient });
    const readiness = await readIncomingNfeHomologationReadiness(db, actor, declared.id);
    assert.equal(readiness.status, 'READY_FOR_INTERNAL_TEST');
    assert.equal(readiness.verification, 'unverified');
    assert.equal(readiness.purchaseRevision, 4);
    assert.ok(readiness.checks.every(check => check.passed));
    assert.deepEqual(readiness.units, [{ number: 1, sku: 'VALVE', declaredUnit: 'UN', catalogUnit: 'UN', status: 'MATCHES_CATALOG' }]);
    assert.doesNotMatch(JSON.stringify(readiness), /accessKey|preview|\bissuer\b|\brecipient\b|000000000000000|ZZZZZZZZZZZZ00|AAAAAAAAAAAA00|<nfeProc/);
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id)).records, []);
    const noRun = await readIncomingNfeInternalTestValidity(db, actor, declared.id);
    assert.equal(noRun.status, 'NO_TEST');
    assert.equal(noRun.latest, null);
    const coverageBeforeRun = await readIncomingNfeInternalTestCoverage(db, actor);
    assert.equal(coverageBeforeRun.noTestCount, coverageBeforeRun.documentCount);
    assert.equal(coverageBeforeRun.latestRecordedAt, null);
    const noTest = { outcome: 'NO_TEST', limit: '1' };
    const firstHistoricalPage = await readIncomingNfeInternalTestCoverage(db, actor, noTest);
    assert.equal(firstHistoricalPage.detail.entries.length, 1);
    assert.ok(firstHistoricalPage.detail.nextCursor);
    const nextHistoricalPage = await readIncomingNfeInternalTestCoverage(db, actor, { ...noTest, cursor: firstHistoricalPage.detail.nextCursor });
    assert.notEqual(nextHistoricalPage.detail.entries[0].documentId, firstHistoricalPage.detail.entries[0].documentId);
    assert.equal(nextHistoricalPage.noTestCount, coverageBeforeRun.noTestCount);
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, actor,
      { ...noTest, outcome: 'FAILED', cursor: firstHistoricalPage.detail.nextCursor }), { code: 'NFE_INTERNAL_TEST_COVERAGE_CURSOR_NOT_FOUND' });
    const emptyBranch = await readIncomingNfeInternalTestCoverage(db, other);
    assert.equal(emptyBranch.branchId, other.branchId);
    assert.equal(emptyBranch.documentCount, '0');
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, { ...actor, role: 'warehouse' }), { code: 'FISCAL_ACCESS_DENIED' });
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, actor, { asOf: '2026-02-30' }), { code: 'INVALID_NFE_INTERNAL_TEST_CUTOFF' });
    const readyForTest = await readIncomingNfeInternalTestValidityPage(db, actor, { limit: '1', triage: '1' });
    assert.equal(readyForTest.entries[0].documentId, declared.id);
    assert.equal(readyForTest.entries[0].nextAction, 'RUN_TEST');
    assert.equal(readyForTest.pageActions.RUN_TEST, 1);
    const runInput = { reference: 'ens-001', outcome: 'PASSED' };
    const attempted = await Promise.allSettled(Array.from({ length: 2 }, () => recordIncomingNfeInternalTest(db, actor, declared.id, runInput)));
    assert.equal(attempted.filter(run => run.status === 'fulfilled').length, 1);
    assert.equal(attempted.find(run => run.status === 'rejected').reason.code, 'NFE_INTERNAL_TEST_REFERENCE_EXISTS');
    const { record: firstRun, verification } = attempted.find(run => run.status === 'fulfilled').value;
    assert.equal(firstRun.reference, 'ENS-001');
    assert.equal(firstRun.outcome, 'PASSED');
    assert.equal(firstRun.recordedBy, actor.id);
    assert.deepEqual(firstRun.readiness, readiness);
    assert.equal(verification, 'unverified');
    assert.equal((await readIncomingNfeInternalTestValidity(db, actor, declared.id)).status, 'CURRENT_PASSED');
    const awaitingReview = await readIncomingNfeInternalTestValidityPage(db, actor, { limit: '1', triage: '1' });
    assert.equal(awaitingReview.entries[0].nextAction, 'REQUEST_REVIEW');
    assert.equal(awaitingReview.pageActions.REQUEST_REVIEW, 1);
    const reviewer = { ...actor, id: 'fiscal-controller', role: 'controller' };
    const reviewInput = { decision: 'confirm', reason: 'Resultado interno conferido' };
    const reviewSelection = { reviewActions: '1' };
    const reviewChoices = async (profile, documentId = declared.id) =>
      (await readIncomingNfeInternalTestValidity(db, profile, documentId, reviewSelection)).reviewActions;
    const blocked = blocker => ({ allowed: false, blocker });
    const permitted = { allowed: true, blocker: null };
    const denied = blocked('NFE_INTERNAL_TEST_REVIEW_DENIED');
    assert.deepEqual(await reviewChoices(actor), { confirm: denied, reject: denied });
    const segregated = blocked('NFE_INTERNAL_TEST_REVIEW_SEGREGATION');
    assert.deepEqual(await reviewChoices({ ...reviewer, id: actor.id }), { confirm: segregated, reject: segregated });
    assert.deepEqual(await reviewChoices(reviewer), { confirm: permitted, reject: permitted });
    await assert.rejects(readIncomingNfeInternalTestValidity(db, reviewer, declared.id, { reviewActions: '0' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_REVIEW_ACTIONS' });
    await assert.rejects(reviewChoices({ ...reviewer, branchId: other.branchId }), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(reviewIncomingNfeInternalTest(db, actor, declared.id, firstRun.id, reviewInput),
      { code: 'NFE_INTERNAL_TEST_REVIEW_DENIED' });
    await assert.rejects(reviewIncomingNfeInternalTest(db, { ...reviewer, id: actor.id }, declared.id, firstRun.id, reviewInput),
      { code: 'NFE_INTERNAL_TEST_REVIEW_SEGREGATION' });
    const { review: internalReview } = await reviewIncomingNfeInternalTest(db, reviewer, declared.id, firstRun.id, reviewInput);
    assert.deepEqual((await readIncomingNfeInternalTestValidity(db, actor, declared.id)).review, internalReview);
    const alreadyReviewed = blocked('NFE_INTERNAL_TEST_ALREADY_REVIEWED');
    assert.deepEqual(await reviewChoices(reviewer), { confirm: alreadyReviewed, reject: alreadyReviewed });
    const confirmedHandoff = await readIncomingNfeHomologationDossier(db, actor, declared.id, { handoff: '1' });
    assert.equal(confirmedHandoff.verification, 'unverified');
    assert.deepEqual(confirmedHandoff.handoff, { stage: 'EXTERNAL_VALIDATION_PENDING', internalAction: 'INTERNAL_REVIEW_CONFIRMED',
      blockingChecks: [], externalEvidencePending: ['PILOT_ESTABLISHMENT_AND_ACCESS', 'OFFICIAL_DOCUMENT_VALIDATION', 'ORIGINAL_DOCUMENT_CUSTODY'] });
    await assert.rejects(reviewIncomingNfeInternalTest(db, reviewer, declared.id, firstRun.id, reviewInput),
      { code: 'NFE_INTERNAL_TEST_ALREADY_REVIEWED' });
    await assert.rejects(db.query('DELETE FROM erp_incoming_nfe_internal_test_review WHERE test_id = $1', [firstRun.id]), { code: '55000' });
    const passedPage = await readIncomingNfeInternalTestValidityPage(db, actor, { limit: '1' });
    assert.deepEqual(passedPage.pageSummary, { NO_TEST: 0, CURRENT_PASSED: 1, CURRENT_FAILED: 0, OUTDATED: 0 });
    assert.equal(passedPage.nextCursor, declared.id);
    const nextValidityPage = await readIncomingNfeInternalTestValidityPage(db, actor, { limit: '1', cursor: passedPage.nextCursor });
    assert.deepEqual(nextValidityPage.pageSummary, { NO_TEST: 1, CURRENT_PASSED: 0, CURRENT_FAILED: 0, OUTDATED: 0 });
    assert.equal(nextValidityPage.filteredCount, passedPage.filteredCount);
    const completeTriage = await readIncomingNfeInternalTestValidityPage(db, actor, { limit: '1', triage: '1' });
    assert.equal(completeTriage.entries[0].nextAction, 'INTERNAL_REVIEW_CONFIRMED');
    assert.equal(completeTriage.pageActions.INTERNAL_REVIEW_CONFIRMED, 1);
    assert.equal(completeTriage.verification, 'unverified');
    assert.deepEqual(completeTriage.blockersByCheck, passedPage.blockersByCheck);
    const nextTriage = await readIncomingNfeInternalTestValidityPage(db, actor,
      { limit: '1', triage: '1', cursor: completeTriage.nextCursor });
    assert.equal(nextTriage.entries[0].nextAction, 'FIX_READINESS');
    assert.equal(nextTriage.pageActions.FIX_READINESS, 1);
    assert.equal(nextTriage.filteredCount, completeTriage.filteredCount);
    assert.doesNotMatch(JSON.stringify(passedPage), /ENS-001|recordedBy|accessKey|preview/);
    assert.equal((await readIncomingNfeInternalTestCoverage(db, actor)).passedCount, '1');
    const { record: failedRun } = await recordIncomingNfeInternalTest(db, actor, declared.id, { reference: 'ENS-002', outcome: 'FAILED' });
    assert.equal(failedRun.outcome, 'FAILED');
    assert.deepEqual(await reviewChoices(reviewer), {
      confirm: blocked('NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED'), reject: permitted,
    });
    const retestHandoff = await readIncomingNfeHomologationDossier(db, actor, declared.id, { handoff: '1' });
    assert.equal(retestHandoff.handoff.stage, 'INTERNAL_ACTION_PENDING');
    assert.equal(retestHandoff.handoff.internalAction, 'RETEST');
    const comparisonSelection = { from: firstRun.id.toUpperCase(), to: failedRun.id };
    const runComparison = await compareIncomingNfeInternalTests(db, actor, declared.id, comparisonSelection);
    assert.deepEqual(runComparison, { schemaVersion: 1, documentId: declared.id, verification: 'unverified',
      from: firstRun, to: failedRun, outcomeChanged: true, changedFields: [], checkChanges: [], unitChanges: [] });
    await assert.rejects(compareIncomingNfeInternalTests(db, other, declared.id, comparisonSelection), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(compareIncomingNfeInternalTests(db, actor, declared.id, { from: firstRun.id, to: firstRun.id.toUpperCase() }),
      { code: 'INVALID_NFE_INTERNAL_TEST_COMPARISON' });
    await assert.rejects(compareIncomingNfeInternalTests(db, actor, declared.id, { from: firstRun.id, to: randomUUID() }),
      { code: 'NFE_INTERNAL_TEST_NOT_FOUND' });
    const failedValidity = await readIncomingNfeInternalTestValidity(db, actor, declared.id);
    assert.equal(failedValidity.status, 'CURRENT_FAILED');
    assert.equal(failedValidity.review, undefined);
    await assert.rejects(reviewIncomingNfeInternalTest(db, reviewer, declared.id, firstRun.id, reviewInput),
      { code: 'NFE_INTERNAL_TEST_REVIEW_NOT_LATEST' });
    await assert.rejects(reviewIncomingNfeInternalTest(db, reviewer, declared.id, failedRun.id, reviewInput),
      { code: 'NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED' });
    assert.equal((await listIncomingNfeInternalTests(db, actor, declared.id, { outcome: 'PASSED' })).records[0].review.decision, 'confirm');
    assert.equal(failedValidity.latest.id, failedRun.id);
    assert.equal((await readIncomingNfeInternalTestValidityPage(db, actor)).entries[0].status, 'CURRENT_FAILED');
    assert.equal((await readIncomingNfeInternalTestValidityPage(db, actor, { triage: '1' })).entries[0].nextAction, 'RETEST');
    await assert.rejects(db.query('DELETE FROM erp_incoming_nfe_internal_test WHERE id = $1', [firstRun.id]), { code: '55000' });
    await assert.rejects(recordIncomingNfeInternalTest(db, other, declared.id, runInput), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(listIncomingNfeInternalTests(db, other, declared.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(listIncomingNfeInternalTests(db, actor, declared.id, { cursor: stored.id }), { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });
    await assert.rejects(recordIncomingNfeInternalTest(db, actor, declared.id, { ...runInput, outcome: 'AUTHORIZED' }),
      { code: 'INVALID_NFE_INTERNAL_TEST' });

    await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId,
      { ...purchase, revision: 5, status: 'APPROVED', supplierPartner: { taxId: recipient } }]);
    const wrongIssuer = await readIncomingNfeHomologationReadiness(db, actor, declared.id);
    assert.deepEqual(wrongIssuer.checks.filter(check => !check.passed).map(check => check.code), ['ISSUER_MASTER']);
    await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchaseId,
      { ...purchase, revision: 6, status: 'APPROVED', supplierPartner: { taxId: issuer } }]);
    const revisedValidity = await readIncomingNfeInternalTestValidity(db, actor, declared.id);
    assert.equal(revisedValidity.current.status, 'READY_FOR_INTERNAL_TEST');
    assert.equal(revisedValidity.status, 'OUTDATED');
    assert.deepEqual(revisedValidity.changedFields, ['purchaseRevision']);

    await db.query("UPDATE erp_product SET unit = 'CX' WHERE company_id = 'a' AND sku = 'VALVE'");
    const changed = await readIncomingNfeHomologationReadiness(db, actor, declared.id);
    assert.equal(changed.status, 'REVIEW_REQUIRED');
    assert.deepEqual(changed.checks.filter(check => !check.passed).map(check => check.code), ['COMMERCIAL_UNITS']);
    assert.equal(changed.units[0].status, 'UNIT_MISMATCH');
    const changedValidity = await readIncomingNfeInternalTestValidity(db, actor, declared.id);
    assert.equal(changedValidity.status, 'OUTDATED');
    const homologationDossier = await readIncomingNfeHomologationDossier(db, actor, declared.id);
    assert.deepEqual(homologationDossier.provenance, declared.provenance);
    assert.deepEqual(homologationDossier.internalTest, changedValidity);
    assert.deepEqual(homologationDossier.comparison, await compareIncomingNfeWithCurrentPurchase(db, actor, declared.id));
    assert.equal(homologationDossier.comparison.current.revision, homologationDossier.internalTest.current.purchaseRevision);
    assert.equal(homologationDossier.internalTest.latest.id, failedRun.id);
    const detailedValidity = await readIncomingNfeInternalTestValidity(db, actor, declared.id, { detail: '1' });
    assert.deepEqual(detailedValidity.changes, {
      fields: [
        { field: 'purchaseRevision', from: failedRun.readiness.purchaseRevision, to: 6 },
        { field: 'status', from: 'READY_FOR_INTERNAL_TEST', to: 'REVIEW_REQUIRED' },
      ],
      checks: [{ code: 'COMMERCIAL_UNITS', from: { code: 'COMMERCIAL_UNITS', passed: true },
        to: { code: 'COMMERCIAL_UNITS', passed: false } }],
      units: [{ number: changed.units[0].number, from: failedRun.readiness.units[0], to: changed.units[0] }],
    });
    assert.deepEqual(await readIncomingNfeHomologationDossier(db, actor, declared.id, { detail: '1' }),
      { ...homologationDossier, internalTest: detailedValidity });
    await assert.rejects(readIncomingNfeInternalTestValidity(db, actor, declared.id, { detail: '0' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_VALIDITY_DETAIL' });
    assert.deepEqual(await compareIncomingNfeInternalTests(db, actor, declared.id, comparisonSelection), runComparison);
    const historicalCoverage = await readIncomingNfeInternalTestCoverage(db, actor);
    const failures = await readIncomingNfeInternalTestCoverage(db, actor, { outcome: 'FAILED' });
    assert.deepEqual(failures.detail.entries.map(item => item.outcome), ['FAILED']);
    assert.equal(failures.failedCount, historicalCoverage.failedCount);
    assert.deepEqual((await readIncomingNfeInternalTestCoverage(db, actor, { outcome: 'FAILED', asOf: '2000-01-01' })).detail.entries, []);
    assert.deepEqual(historicalCoverage, { ...coverageBeforeRun,
      noTestCount: (BigInt(coverageBeforeRun.noTestCount) - 1n).toString(),
      failedCount: '1', latestRecordedAt: failedRun.recordedAt });
    const earlyCutoff = await readIncomingNfeInternalTestCoverage(db, actor, { asOf: '2000-01-01' });
    assert.deepEqual(earlyCutoff, { ...emptyBranch, branchId: actor.branchId, asOf: '2000-01-01' });
    assert.deepEqual(changedValidity.changedFields, ['purchaseRevision', 'status', 'checks', 'units']);
    const driftPage = await readIncomingNfeInternalTestValidityPage(db, actor, { purchaseId, limit: '1' });
    const blockers = changedValidity.current.checks.filter(check => !check.passed).map(check => check.code);
    assert.deepEqual(driftPage.entries[0], { documentId: declared.id, purchaseId, importedAt: declared.provenance.importedAt,
      status: 'OUTDATED', changedFields: changedValidity.changedFields, readinessStatus: 'REVIEW_REQUIRED', blockers,
      latest: { outcome: 'FAILED', recordedAt: failedRun.recordedAt } });
    assert.equal(driftPage.filters.purchaseId, purchaseId);
    assert.ok(blockers.includes('COMMERCIAL_UNITS'));
    assert.deepEqual(driftPage.blockersByCheck, Object.fromEntries(blockers.map(code => [code, 1])));
    assert.deepEqual((await readIncomingNfeInternalTestValidityPage(db, actor, { purchaseId: randomUUID() })).entries, []);
    assert.equal((await readIncomingNfeInternalTestValidityPage(db, other)).filteredCount, '0');
    await assert.rejects(readIncomingNfeInternalTestValidityPage(db, other, { cursor: declared.id }),
      { code: 'INVALID_NFE_REGISTRY_CURSOR' });
    assert.doesNotMatch(JSON.stringify(changedValidity), /accessKey|preview|ZZZZZZZZZZZZ00|000000000000000/);
    await assert.rejects(readIncomingNfeInternalTestValidity(db, other, declared.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(recordIncomingNfeInternalTest(db, actor, declared.id, { reference: 'ENS-003', outcome: 'PASSED' }),
      { code: 'NFE_INTERNAL_TEST_NOT_READY' });
    const historicRuns = await listIncomingNfeInternalTests(db, actor, declared.id);
    assert.deepEqual(historicRuns.records.map(row => row.id), [failedRun.id, firstRun.id]);
    assert.ok(historicRuns.records.every(row => row.readiness.purchaseRevision === 4));
    const earlierRun = await listIncomingNfeInternalTests(db, actor, declared.id, { cursor: failedRun.id });
    assert.deepEqual(earlierRun.records.map(row => row.id), [firstRun.id]);
    const failedHistory = await listIncomingNfeInternalTests(db, actor, declared.id, { outcome: 'FAILED' });
    assert.deepEqual(failedHistory.records.map(row => row.id), [failedRun.id]);
    assert.deepEqual(failedHistory.outcomeSummary, { passed: '1', failed: '1' });
    const failedDay = failedRun.recordedAt.toISOString().slice(0, 10);
    const selectedDay = await listIncomingNfeInternalTests(db, actor, declared.id, { recordedFrom: failedDay, recordedTo: failedDay });
    assert.ok(selectedDay.records.some(row => row.id === failedRun.id));
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id, { recordedTo: '2000-01-01' })).outcomeSummary,
      { passed: '0', failed: '0' });
    await assert.rejects(listIncomingNfeInternalTests(db, actor, declared.id, { outcome: 'FAILED', cursor: firstRun.id }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });

    const noProtocol = await registerIncomingNfe(db, actor, { purchaseId,
      xml: upload(xmlLine(1), '4').xml.replace('<nProt>000000000000000</nProt>', '') });
    const pending = await readIncomingNfeHomologationReadiness(db, actor, noProtocol.id);
    assert.deepEqual(pending.checks.filter(check => !check.passed).map(check => check.code),
      ['RECIPIENT_DECLARATION', 'COMMERCIAL_UNITS', 'DECLARED_PROTOCOL_NUMBER']);
    await db.query("UPDATE erp_product SET unit = $1 WHERE company_id = 'a' AND sku = 'VALVE'", [readiness.units[0].catalogUnit]);
    const { record: retest } = await recordIncomingNfeInternalTest(db, actor, declared.id, { reference: 'ENS-003', outcome: 'PASSED' });
    const revisedComparison = await compareIncomingNfeInternalTests(db, actor, declared.id, { from: failedRun.id, to: retest.id });
    assert.deepEqual(revisedComparison.changedFields, ['purchaseRevision']);
    assert.equal(revisedComparison.from.readiness.purchaseRevision, 4);
    assert.equal(revisedComparison.to.readiness.purchaseRevision, 6);
    const trail = await listBranchIncomingNfeInternalTests(db, actor, { limit: '2' });
    assert.deepEqual(trail.summary, { passed: '2', failed: '1' });
    assert.deepEqual(trail.entries.map(row => row.id), [retest.id, failedRun.id]);
    assert.equal(trail.entries[0].purchaseRevision, 6);
    assert.equal(trail.entries[0].readinessStatus, 'READY_FOR_INTERNAL_TEST');
    const tail = await listBranchIncomingNfeInternalTests(db, actor, { limit: '2', cursor: trail.nextCursor });
    assert.deepEqual(tail.entries.map(row => row.id), [firstRun.id]);
    assert.deepEqual(tail.summary, trail.summary);
    const failedTrail = await listBranchIncomingNfeInternalTests(db, actor, { outcome: 'FAILED' });
    assert.deepEqual(failedTrail.entries.map(row => row.id), [failedRun.id]);
    assert.deepEqual(failedTrail.summary, trail.summary);
    assert.doesNotMatch(JSON.stringify(trail), /accessKey|preview|declaredUnit|ZZZZZZZZZZZZ00/);
    const confirmedTrail = await listBranchIncomingNfeInternalTests(db, actor, { outcome: 'PASSED', reviewStatus: 'CONFIRMED' });
    assert.deepEqual(confirmedTrail.reviewSummary, { unreviewed: '2', confirmed: '1', rejected: '0' });
    assert.deepEqual(confirmedTrail.entries.map(row => [row.id, row.reviewStatus, row.reviewedAt]),
      [[firstRun.id, 'CONFIRMED', internalReview.reviewedAt]]);
    const unreviewedTrail = await listBranchIncomingNfeInternalTests(db, actor, { reviewStatus: 'UNREVIEWED', limit: 1 });
    assert.equal(unreviewedTrail.nextCursor, retest.id);
    assert.equal(unreviewedTrail.entries[0].reviewedAt, null);
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, actor,
      { reviewStatus: 'UNREVIEWED', limit: 1, cursor: unreviewedTrail.nextCursor })).entries.map(row => row.id), [failedRun.id]);
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, actor, { recordedTo: '2000-01-01' })).summary,
      { passed: '0', failed: '0' });
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, other)).entries, []);
    await assert.rejects(listBranchIncomingNfeInternalTests(db, actor, { outcome: 'FAILED', cursor: retest.id }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });
    const historicalTestId = randomUUID();
    const nextDayTestId = randomUUID();
    await db.query("UPDATE erp_incoming_nfe SET imported_at = '2001-01-01T00:00:00Z' WHERE id = $1", [declared.id]);
    await db.query(`INSERT INTO erp_incoming_nfe_internal_test
      (id, document_id, reference, outcome, readiness, recorded_by, recorded_at)
      SELECT fixture.id, document_id, fixture.reference, outcome, readiness, recorded_by, fixture.recorded_at
      FROM erp_incoming_nfe_internal_test
      CROSS JOIN (VALUES ($2::uuid, 'ENS-CORTE-01', '2001-01-01T23:59:59.999999Z'::timestamptz),
        ($3::uuid, 'ENS-CORTE-02', '2001-01-03T00:00:00Z'::timestamptz)) AS fixture(id, reference, recorded_at)
      WHERE erp_incoming_nfe_internal_test.id = $1`, [firstRun.id, historicalTestId, nextDayTestId]);
    await db.query(`INSERT INTO erp_incoming_nfe_internal_test_review (test_id, decision, reason, reviewed_by, reviewed_at)
      VALUES ($1, 'confirm', 'Teste de corte UTC', $2, '2001-01-02T00:00:00Z')`, [historicalTestId, reviewer.id]);
    const beforeMidnight = await listBranchIncomingNfeInternalTests(db, actor, { asOf: '2001-01-01', limit: 1 });
    assert.equal(beforeMidnight.filters.reviewStatus, 'ALL');
    assert.equal(beforeMidnight.filters.asOf, '2001-01-01');
    assert.deepEqual(beforeMidnight.summary, { passed: '1', failed: '0' });
    assert.deepEqual(beforeMidnight.reviewSummary, { unreviewed: '1', confirmed: '0', rejected: '0' });
    assert.deepEqual(beforeMidnight.entries.map(row => [row.id, row.reviewStatus, row.reviewedAt]), [[historicalTestId, 'UNREVIEWED', null]]);
    assert.equal(beforeMidnight.nextCursor, null);
    const reviewDates = { reviewedFrom: '2001-01-02', reviewedTo: '2001-01-02' };
    const historicalDocumentTests = await listIncomingNfeInternalTests(db, actor, declared.id, {
      asOf: '2001-01-01', reviewStatus: 'UNREVIEWED',
    });
    assert.deepEqual(historicalDocumentTests.records.map(row => [row.id, row.review]), [[historicalTestId, undefined]]);
    assert.deepEqual(historicalDocumentTests.outcomeSummary, { passed: '1', failed: '0' });
    assert.deepEqual(historicalDocumentTests.filters, { asOf: '2001-01-01', reviewStatus: 'UNREVIEWED' });
    const selectedTest = { testId: historicalTestId.toUpperCase(), asOf: '2001-01-01' };
    const selectedEvidence = await listIncomingNfeInternalTests(db, actor, declared.id, selectedTest);
    assert.deepEqual(selectedEvidence.records, historicalDocumentTests.records);
    assert.deepEqual(selectedEvidence.filters, { testId: historicalTestId, asOf: '2001-01-01' });
    assert.equal(selectedEvidence.verification, 'unverified');
    assert.equal(selectedEvidence.nextCursor, null);
    const reviewedEvidence = await listIncomingNfeInternalTests(db, actor, declared.id, { ...selectedTest, asOf: '2001-01-02' });
    assert.deepEqual(reviewedEvidence.records[0].review, { decision: 'confirm', reason: 'Teste de corte UTC',
      reviewedBy: reviewer.id, reviewedAt: '2001-01-02T00:00:00+00:00' });
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id, { ...selectedTest, testId: nextDayTestId })).records, []);
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id, { testId: stored.id })).records, []);
    await assert.rejects(listIncomingNfeInternalTests(db, other, declared.id, selectedTest), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(listIncomingNfeInternalTests(null, actor, declared.id, { testId: 'bad' }), { code: 'INVALID_ID' });
    const reviewedDocumentTests = await listIncomingNfeInternalTests(db, actor, declared.id, {
      ...reviewDates, asOf: '2001-01-02', reviewStatus: 'CONFIRMED',
    });
    assert.deepEqual(reviewedDocumentTests.records.map(row => [row.id, row.review.decision, row.review.reviewedBy]),
      [[historicalTestId, 'confirm', reviewer.id]]);
    assert.deepEqual(reviewedDocumentTests.outcomeSummary, { passed: '1', failed: '0' });
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id, { ...reviewDates, asOf: '2001-01-01' })).records, []);
    assert.deepEqual((await listIncomingNfeInternalTests(db, actor, declared.id, { ...reviewDates, outcome: 'FAILED' })).outcomeSummary,
      { passed: '1', failed: '0' });
    await assert.rejects(listIncomingNfeInternalTests(db, actor, declared.id, { ...reviewDates, cursor: nextDayTestId }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });
    await assert.rejects(listIncomingNfeInternalTests(db, other, declared.id, reviewDates), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(listIncomingNfeInternalTests(db, actor, declared.id, { reviewedTo: '2001-02-29' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_REVIEW_DATE_FILTER' });
    const reviewedInWindow = await listBranchIncomingNfeInternalTests(db, actor, reviewDates);
    assert.deepEqual(reviewedInWindow.entries.map(row => [row.id, row.reviewStatus]), [[historicalTestId, 'CONFIRMED']]);
    assert.deepEqual(reviewedInWindow.reviewSummary, { unreviewed: '0', confirmed: '1', rejected: '0' });
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, actor, { ...reviewDates, asOf: '2001-01-01' })).entries, []);
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, actor, { reviewedTo: '2001-01-01' })).entries, []);
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, other, reviewDates)).entries, []);
    await assert.rejects(listBranchIncomingNfeInternalTests(db, actor, { ...reviewDates, cursor: nextDayTestId }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });
    const justRecorded = await listBranchIncomingNfeInternalTests(db, actor, { asOf: '2001-01-01', minPendingReviewHours: '0' });
    assert.deepEqual(justRecorded.entries.map(row => [row.id, row.pendingReviewHours]), [[historicalTestId, '0']]);
    const timing = { asOf: '2001-01-03', minPendingReviewHours: '23' };
    const agedTrail = await listBranchIncomingNfeInternalTests(db, actor, timing);
    assert.deepEqual(agedTrail.entries.map(row => [row.id, row.pendingReviewHours]), [[nextDayTestId, '23']]);
    assert.equal(agedTrail.filteredPendingReviewCount, '1');
    assert.equal(agedTrail.filters.minPendingReviewHours, 23);
    const boundedTiming = { ...timing, maxPendingReviewHours: '23' };
    assert.deepEqual(await listBranchIncomingNfeInternalTests(db, actor, boundedTiming),
      { ...agedTrail, filters: { ...agedTrail.filters, maxPendingReviewHours: 23 } });
    const maximumOnly = await listBranchIncomingNfeInternalTests(db, actor, { asOf: timing.asOf, maxPendingReviewHours: '23' });
    assert.deepEqual(maximumOnly.entries, agedTrail.entries);
    assert.equal(maximumOnly.filteredPendingReviewCount, '1');
    assert.deepEqual(maximumOnly.summary, agedTrail.summary);
    assert.deepEqual(maximumOnly.reviewSummary, agedTrail.reviewSummary);
    const outsideMaximum = await listBranchIncomingNfeInternalTests(db, actor, { asOf: timing.asOf, maxPendingReviewHours: '22' });
    assert.deepEqual(outsideMaximum.entries, []);
    assert.equal(outsideMaximum.filteredPendingReviewCount, '0');
    await assert.rejects(listBranchIncomingNfeInternalTests(null, actor, { ...boundedTiming, maxPendingReviewHours: '22' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_REVIEW_WAIT' });
    await assert.rejects(listBranchIncomingNfeInternalTests(null, actor, { maxPendingReviewHours: '23\n' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_REVIEW_WAIT' });
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, actor, { ...timing, minPendingReviewHours: 24 })).entries, []);
    assert.deepEqual((await listBranchIncomingNfeInternalTests(db, other, timing)).entries, []);
    await assert.rejects(listBranchIncomingNfeInternalTests(null, actor, { minPendingReviewHours: '' }), { code: 'INVALID_NFE_INTERNAL_TEST_REVIEW_WAIT' });
    const pendingReviewPage = await listBranchIncomingNfeInternalTests(db, actor, { minPendingReviewHours: 0, limit: 1 });
    const pendingReviewNext = await listBranchIncomingNfeInternalTests(db, actor,
      { minPendingReviewHours: 0, limit: 1, cursor: pendingReviewPage.nextCursor });
    assert.notEqual(pendingReviewNext.entries[0].id, pendingReviewPage.entries[0].id);
    assert.equal(pendingReviewNext.filteredPendingReviewCount, pendingReviewPage.filteredPendingReviewCount);
    const afterMidnight = await listBranchIncomingNfeInternalTests(db, actor, { asOf: '2001-01-03', limit: 1 });
    assert.equal(afterMidnight.nextCursor, nextDayTestId);
    const historicalTail = await listBranchIncomingNfeInternalTests(db, actor, {
      asOf: '2001-01-03', limit: 1, cursor: afterMidnight.nextCursor });
    assert.deepEqual(historicalTail.entries.map(row => [row.id, row.reviewStatus]), [[historicalTestId, 'CONFIRMED']]);
    assert.deepEqual(historicalTail.reviewSummary, { unreviewed: '1', confirmed: '1', rejected: '0' });
    await assert.rejects(listBranchIncomingNfeInternalTests(db, actor, { asOf: '2001-01-01', cursor: nextDayTestId }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CURSOR' });
    const beforeReview = await readIncomingNfeInternalTestCoverage(db, actor, { asOf: '2001-01-01', reviewStatus: 'UNREVIEWED' });
    assert.deepEqual(beforeReview.reviewSummary, { noTest: '0', unreviewed: '1', confirmed: '0', rejected: '0' });
    assert.deepEqual(beforeReview.detail.entries.map(entry => [entry.documentId, entry.reviewStatus, entry.reviewedAt]),
      [[declared.id, 'UNREVIEWED', null]]);
    const afterReview = await readIncomingNfeInternalTestCoverage(db, actor, { asOf: '2001-01-02', reviewStatus: 'CONFIRMED', outcome: 'PASSED' });
    assert.deepEqual(afterReview.reviewSummary, { noTest: '0', unreviewed: '0', confirmed: '1', rejected: '0' });
    assert.deepEqual(afterReview.detail.entries.map(entry => [entry.documentId, entry.reviewStatus, entry.reviewedAt.toISOString()]),
      [[declared.id, 'CONFIRMED', '2001-01-02T00:00:00.000Z']]);
    const reviewWindow = { reviewedFrom: '2001-01-02', reviewedTo: '2001-01-02', limit: 1 };
    const datedCoverage = await readIncomingNfeInternalTestCoverage(db, actor, { ...reviewWindow, asOf: '2001-01-02' });
    assert.deepEqual(datedCoverage.detail, { ...afterReview.detail, outcome: null, filteredCount: '1' });
    assert.deepEqual(datedCoverage.reviewSummary, afterReview.reviewSummary);
    assert.equal(datedCoverage.reviewedFrom, reviewWindow.reviewedFrom);
    assert.equal(datedCoverage.reviewedTo, reviewWindow.reviewedTo);
    const beforeDatedCoverage = await readIncomingNfeInternalTestCoverage(db, actor, { ...reviewWindow, asOf: '2001-01-01' });
    assert.equal(beforeDatedCoverage.detail.filteredCount, '0');
    assert.deepEqual(beforeDatedCoverage.reviewSummary, beforeReview.reviewSummary);
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, actor, { ...reviewWindow, asOf: '2001-01-03', cursor: declared.id }),
      { code: 'NFE_INTERNAL_TEST_COVERAGE_CURSOR_NOT_FOUND' });
    const importedCohort = { asOf: '2001-01-02', importedFrom: '2001-01-01', importedTo: '2001-01-01',
      reviewStatus: 'CONFIRMED', outcome: 'PASSED', limit: 1 };
    const importedCoverage = await readIncomingNfeInternalTestCoverage(db, actor, importedCohort);
    assert.equal(importedCoverage.documentCount, '1');
    assert.equal(importedCoverage.passedCount, '1');
    assert.equal(importedCoverage.importedFrom, importedCohort.importedFrom);
    assert.equal(importedCoverage.importedTo, importedCohort.importedTo);
    assert.deepEqual(importedCoverage.detail, { ...afterReview.detail, filteredCount: '1' });
    const noCohortMatch = await readIncomingNfeInternalTestCoverage(db, actor, { ...importedCohort, outcome: 'FAILED' });
    assert.equal(noCohortMatch.documentCount, '1');
    assert.deepEqual(noCohortMatch.detail, { outcome: 'FAILED', filteredCount: '0', entries: [], nextCursor: null });
    assert.equal((await readIncomingNfeInternalTestCoverage(db, other, importedCohort)).detail.filteredCount, '0');
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, actor, { ...importedCohort,
      importedFrom: '2001-01-02', importedTo: '2001-01-02', cursor: declared.id }), { code: 'NFE_INTERNAL_TEST_COVERAGE_CURSOR_NOT_FOUND' });
    await assert.rejects(readIncomingNfeInternalTestCoverage(null, actor, { importedFrom: '2001-02-29' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_COVERAGE_IMPORT_RANGE' });
    await assert.rejects(readIncomingNfeInternalTestCoverage(null, actor, { importedFrom: '2001-01-02', importedTo: '2001-01-01' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_COVERAGE_IMPORT_RANGE' });
    const replaced = await readIncomingNfeInternalTestCoverage(db, actor, { asOf: '2001-01-03', reviewStatus: 'CONFIRMED' });
    assert.equal(replaced.reviewSummary.unreviewed, '1');
    assert.deepEqual(replaced.detail.entries, []);
    await assert.rejects(readIncomingNfeInternalTestCoverage(db, actor, {
      asOf: '2001-01-03', reviewStatus: 'CONFIRMED', cursor: declared.id }), { code: 'NFE_INTERNAL_TEST_COVERAGE_CURSOR_NOT_FOUND' });
    await assert.rejects(readIncomingNfeHomologationReadiness(db, other, declared.id), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(readIncomingNfeHomologationReadiness(db, { ...actor, role: 'warehouse' }, declared.id),
      { code: 'FISCAL_ACCESS_DENIED' });

    const historicalPeerId = randomUUID();
    await db.query(`INSERT INTO erp_incoming_nfe_internal_test
      (id, document_id, reference, outcome, readiness, recorded_by, recorded_at)
      SELECT $2, document_id, 'ENS-CORTE-COMPARACAO', outcome, readiness, recorded_by, '2001-01-01T12:00:00Z'
      FROM erp_incoming_nfe_internal_test WHERE id = $1`, [historicalTestId, historicalPeerId]);
    const comparisonAtCutoff = { from: historicalTestId, to: historicalPeerId, asOf: '2001-01-01' };
    const beforeDecision = await compareIncomingNfeInternalTests(db, actor, declared.id, comparisonAtCutoff);
    assert.equal(beforeDecision.asOf, comparisonAtCutoff.asOf);
    assert.equal(beforeDecision.from.id, historicalTestId);
    assert.equal(beforeDecision.to.id, historicalPeerId);
    assert.deepEqual([beforeDecision.from.review, beforeDecision.to.review], [null, null]);
    const afterDecision = await compareIncomingNfeInternalTests(db, actor, declared.id, { ...comparisonAtCutoff, asOf: '2001-01-02' });
    assert.equal(afterDecision.from.review.decision, 'confirm');
    assert.equal(afterDecision.from.review.reviewedBy, reviewer.id);
    assert.equal(new Date(afterDecision.from.review.reviewedAt).toISOString(), '2001-01-02T00:00:00.000Z');
    assert.deepEqual(afterDecision.checkChanges, beforeDecision.checkChanges);
    await assert.rejects(compareIncomingNfeInternalTests(db, actor, declared.id, { ...comparisonAtCutoff, to: nextDayTestId }),
      { code: 'NFE_INTERNAL_TEST_NOT_FOUND' });
    await assert.rejects(compareIncomingNfeInternalTests(db, other, declared.id, comparisonAtCutoff), { code: 'NFE_NOT_FOUND' });
    await assert.rejects(compareIncomingNfeInternalTests(null, actor, declared.id, { ...comparisonAtCutoff, asOf: '2001-02-29' }),
      { code: 'INVALID_NFE_INTERNAL_TEST_CUTOFF' });
  } finally {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
