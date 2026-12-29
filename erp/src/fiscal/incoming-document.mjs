import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizeBrazilianCnpj } from '../localization/brasil.mjs';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { parseNfePreview } from './nfe.mjs';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const selectColumns = 'id, purchase_id, access_key, preview, comparison, xml_bytes, source, imported_by, imported_at';

function requireRole(actor) {
  if (!['accounts', 'controller'].includes(actor?.role) || !actor?.companyId || !actor?.branchId || !actor?.id) {
    fail(403, 'O perfil não pode acessar a pré-entrada fiscal.', 'FISCAL_ACCESS_DENIED');
  }
}

function checkId(id) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(400, 'Informe um identificador válido.', 'INVALID_ID');
}

function scaled(value, digits) {
  const [whole, fractional = ''] = value.split('.');
  return BigInt(whole + fractional.padEnd(digits, '0'));
}

function checkParty(party, declaration, field, partnerTaxId) {
  const hasDeclaration = declaration !== undefined && declaration !== null && declaration !== '';
  const declared = hasDeclaration ? normalizeBrazilianCnpj(declaration) : null;
  if (hasDeclaration && declared === null) fail(400, `Informe o CNPJ esperado do ${field} no formato numérico ou alfanumérico.`, 'INVALID_EXPECTED_CNPJ');
  const hasPartner = partnerTaxId !== undefined && partnerTaxId !== null;
  const master = hasPartner ? normalizeBrazilianCnpj(partnerTaxId) : null;
  if (hasPartner && master === null) fail(409, 'O CNPJ mestre vinculado à compra precisa ser corrigido.', 'INVALID_PARTNER_CNPJ');
  if (master && declared && declared !== master) fail(422, 'O CNPJ informado pelo operador diverge do cadastro vinculado à compra.', 'NFE_PARTNER_DECLARATION_CONFLICT');
  const expected = master ?? declared;
  if (expected === null) return { status: 'NOT_DECLARED' };
  if (party.identifier.type !== 'CNPJ' || normalizeBrazilianCnpj(party.identifier.value) !== expected) {
    fail(422, `O CNPJ declarado no XML diverge do CNPJ esperado do ${field}.`, 'NFE_PARTY_MISMATCH');
  }
  return { status: master ? 'MATCHES_PARTNER_MASTER' : 'MATCHES_OPERATOR_DECLARATION', expected };
}

export function compareIncomingNfe(preview, purchase, { issuerCnpj, recipientCnpj } = {}) {
  if (purchase.supplierPartner?.taxCountry && purchase.supplierPartner.taxCountry !== 'BR') {
    fail(422, 'A pré-entrada brasileira do piloto exige fornecedor cadastrado no Brasil.', 'NFE_FOREIGN_SUPPLIER');
  }
  const issuer = checkParty(preview.issuer, issuerCnpj, 'emitente', purchase.supplierPartner?.taxId);
  const recipient = checkParty(preview.recipient, recipientCnpj, 'destinatário');
  const { comparison } = compareOrderFields(preview, purchase);
  return { ...comparison, issuer, recipient };
}

function compareOrderFields(preview, purchase) {
  const purchaseLines = new Map(purchase.items.map(item => [item.sku, item]));
  const totalsByProduct = new Map();
  let declaredProductTotalMinor = 0n;

  const evidence = preview.items.map(item => {
    const quantity = scaled(item.quantity, 4);
    const lineTotal = scaled(item.productTotal, 2);
    const xmlUnit = scaled(item.unitPrice, 10);
    const purchaseLine = purchaseLines.get(item.productCode);
    let orderUnitMinor = null;
    let expectedLineMinor = null;
    declaredProductTotalMinor += lineTotal;
    totalsByProduct.set(item.productCode, (totalsByProduct.get(item.productCode) ?? 0n) + quantity);
    const issues = [];
    if (quantity === 0n) issues.push('ZERO_QUANTITY');
    if (!purchaseLine) {
      issues.push('UNMAPPED_PRODUCT_CODE');
    } else if (purchase.currency !== 'BRL') {
      issues.push('CURRENCY_REVIEW_REQUIRED');
    } else {
      const purchaseUnitMinor = BigInt(purchaseLine.unitPriceMinor);
      const expected = (quantity * purchaseUnitMinor + 5000n) / 10000n;
      orderUnitMinor = String(purchaseUnitMinor);
      expectedLineMinor = String(expected);
      if (xmlUnit !== purchaseUnitMinor * 100000000n) issues.push('UNIT_PRICE_MISMATCH');
      if (expected !== lineTotal) issues.push('PRODUCT_TOTAL_MISMATCH');
    }
    return { number: item.number, productCode: item.productCode, purchaseSku: purchaseLine?.sku ?? null, issues,
      declaredQuantity: item.quantity, declaredUnitPrice: item.unitPrice, declaredLineMinor: String(lineTotal),
      orderUnitMinor, expectedLineMinor };
  });
  const lines = evidence.map(({ number, productCode, purchaseSku, issues }) => ({ number, productCode, purchaseSku, issues }));

  const quantities = purchase.items.map(({ sku, quantity }) => {
    const declared = totalsByProduct.get(sku) ?? 0n;
    const ordered = BigInt(quantity) * 10000n;
    const status = declared > ordered ? 'EXCEEDS_ORDER' : declared < ordered ? 'BELOW_ORDER' : 'MATCHES_ORDER';
    return { sku, status, declaredScaled4: String(declared), orderedScaled4: String(ordered) };
  });
  const mismatch = lines.some(line => line.issues.length) || quantities.some(line => line.status === 'EXCEEDS_ORDER');
  const partial = quantities.some(line => line.status === 'BELOW_ORDER');
  const comparison = {
    verification: 'unverified',
    status: mismatch ? 'REVIEW_REQUIRED' : partial ? 'PARTIAL_ORDER_QUANTITY' : 'MATCHES_ORDER_FIELDS',
    purchaseRevision: purchase.revision ?? null,
    details: { reference: 'CURRENT_PURCHASE_SNAPSHOT', mapping: 'EXACT_PRODUCT_CODE_TO_SKU', declaredProductTotalMinor: String(declaredProductTotalMinor) },
    lines, quantities,
  };
  return { comparison, evidence };
}

function toDocument(row) {
  return {
    id: row.id, purchaseId: row.purchase_id, accessKey: row.access_key, preview: row.preview, comparison: row.comparison,
    provenance: { source: row.source, xmlBytes: row.xml_bytes, importedBy: row.imported_by, importedAt: row.imported_at },
  };
}

export async function registerIncomingNfe(client, actor, { purchaseId, xml, issuerCnpj, recipientCnpj }) {
  requireRole(actor);
  checkId(purchaseId);
  const preview = parseNfePreview(xml);
  if (preview.environment !== '2') {
    fail(422, 'A pré-entrada do piloto aceita somente documentos com ambiente de homologação declarado.', 'NFE_DEMO_ENVIRONMENT_REQUIRED');
  }

  const scope = [actor.companyId, actor.branchId];
  const purchase = await client.query(
    'SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE',
    [...scope, purchaseId],
  );
  if (purchase.rowCount === 0) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
  const comparison = compareIncomingNfe(preview, purchase.rows[0].snapshot, { issuerCnpj, recipientCnpj });
  const xmlBytes = typeof xml === 'string' ? Buffer.byteLength(xml, 'utf8') : xml.byteLength;
  const inserted = await client.query(
    `INSERT INTO erp_incoming_nfe (id, company_id, branch_id, purchase_id, access_key, preview, comparison, xml_bytes, source, imported_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'manual-homologation-upload', $9)
     ON CONFLICT (company_id, access_key) DO NOTHING RETURNING ${selectColumns}`,
    [randomUUID(), ...scope, purchaseId, preview.accessKey, preview, comparison, xmlBytes, actor.id],
  );
  if (inserted.rowCount === 0) fail(409, 'Já existe pré-entrada para a chave informada nesta empresa.', 'NFE_DUPLICATE_ACCESS_KEY');
  return toDocument(inserted.rows[0]);
}

export async function getIncomingNfe(pool, actor, id) {
  requireRole(actor);
  checkId(id);
  const result = await pool.query(
    `SELECT ${selectColumns} FROM erp_incoming_nfe WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [actor.companyId, actor.branchId, id],
  );
  if (result.rowCount === 0) fail(404, 'Pré-entrada fiscal não encontrada.', 'NFE_NOT_FOUND');
  return toDocument(result.rows[0]);
}

export async function exportIncomingNfe(pool, actor, id) {
  return { schemaVersion: 1, document: await getIncomingNfe(pool, actor, id) };
}

function checkCurrentIssuer(preview, purchase, recordedIssuer) {
  if (purchase.supplierPartner?.taxCountry && purchase.supplierPartner.taxCountry !== 'BR') return 'NFE_FOREIGN_SUPPLIER';
  const declaration = recordedIssuer.status === 'MATCHES_OPERATOR_DECLARATION' ? recordedIssuer.expected : null;
  try {
    return checkParty(preview.issuer, declaration, 'emitente', purchase.supplierPartner?.taxId).status;
  } catch (error) {
    if (!['INVALID_EXPECTED_CNPJ', 'INVALID_PARTNER_CNPJ', 'NFE_PARTNER_DECLARATION_CONFLICT', 'NFE_PARTY_MISMATCH'].includes(error.code)) throw error;
    return error.code;
  }
}

async function readIncomingNfePurchaseContext(db, actor, id) {
  requireRole(actor);
  checkId(id);
  const { rows: [row] } = await db.query(`SELECT incoming.id, incoming.purchase_id, incoming.preview, incoming.comparison,
      incoming.source, incoming.xml_bytes, incoming.imported_by, incoming.imported_at,
      purchase.snapshot FROM erp_incoming_nfe incoming LEFT JOIN erp_purchase purchase
        ON (purchase.company_id, purchase.branch_id, purchase.id) = (incoming.company_id, incoming.branch_id, incoming.purchase_id)
      WHERE incoming.company_id = $1 AND incoming.branch_id = $2 AND incoming.id = $3`, [actor.companyId, actor.branchId, id]);
  if (!row) fail(404, 'Pré-entrada fiscal não encontrada.', 'NFE_NOT_FOUND');
  return row;
}

function purchaseComparison(row) {
  const { preview, comparison, snapshot } = row;
  const report = { schemaVersion: 1, verification: 'unverified', documentId: row.id, purchaseId: row.purchase_id,
    recorded: { revision: comparison.purchaseRevision ?? null, status: comparison.status, issuerStatus: comparison.issuer?.status ?? null } };
  if (!snapshot) return { ...report, current: null, lines: [], quantities: [] };
  const { comparison: { purchaseRevision, status, quantities }, evidence } = compareOrderFields(preview, snapshot);
  const issuerStatus = checkCurrentIssuer(preview, snapshot, comparison.issuer ?? {});
  const recordedIssues = new Map((comparison.lines ?? []).map(line => [line.number, line.issues]));
  return { ...report, current: { revision: purchaseRevision, status: issuerStatus.startsWith('NFE_') || issuerStatus === 'INVALID_PARTNER_CNPJ'
    ? 'REVIEW_REQUIRED' : status, issuerStatus, currency: snapshot.currency },
    lines: evidence.map(line => ({ ...line, recordedIssues: recordedIssues.get(line.number) ?? [] })), quantities };
}

export async function compareIncomingNfeWithCurrentPurchase(db, actor, id) {
  return purchaseComparison(await readIncomingNfePurchaseContext(db, actor, id));
}

export async function readIncomingNfeHomologationReadiness(db, actor, id) {
  const row = await readIncomingNfePurchaseContext(db, actor, id);
  return buildIncomingNfeHomologationReadiness(db, actor, row, purchaseComparison(row));
}

async function buildIncomingNfeHomologationReadiness(db, actor, row, report) {
  const { preview, comparison, snapshot } = row;
  const { rows: products } = await db.query(`SELECT sku, unit, active FROM erp_product
    WHERE company_id = $1 AND sku = ANY($2::text[])`, [actor.companyId, report.lines.map(line => line.purchaseSku).filter(Boolean)]);
  const catalogBySku = new Map(products.map(product => [product.sku, product]));
  const comparedByNumber = new Map(report.lines.map(line => [line.number, line]));
  const units = preview.items.map(({ number, unit }) => {
    const sku = comparedByNumber.get(number)?.purchaseSku ?? null;
    const product = catalogBySku.get(sku);
    const status = !sku ? 'UNMAPPED_PRODUCT_CODE' : !product ? 'PRODUCT_UNAVAILABLE'
      : !product.active ? 'PRODUCT_INACTIVE' : product.unit !== unit ? 'UNIT_MISMATCH' : 'MATCHES_CATALOG';
    return { number, sku, declaredUnit: unit, catalogUnit: product?.unit ?? null, status };
  });
  const checks = [
    { code: 'TEST_ENVIRONMENT', passed: preview.environment === '2' },
    { code: 'PURCHASE_APPROVED', passed: ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(snapshot?.status) },
    { code: 'PURCHASE_FIELDS', passed: Boolean(report.current) && report.lines.every(line => !line.issues.length)
      && report.quantities.every(line => line.status !== 'EXCEEDS_ORDER') },
    { code: 'ISSUER_MASTER', passed: report.current?.issuerStatus === 'MATCHES_PARTNER_MASTER' },
    { code: 'RECIPIENT_DECLARATION', passed: comparison.recipient?.status === 'MATCHES_OPERATOR_DECLARATION' },
    { code: 'COMMERCIAL_UNITS', passed: units.every(line => line.status === 'MATCHES_CATALOG') },
    { code: 'DECLARED_PROTOCOL_NUMBER', passed: Boolean(preview.protocol?.number) },
  ];
  return {
    schemaVersion: 1, verification: 'unverified', documentId: report.documentId, purchaseId: report.purchaseId,
    purchaseRevision: report.current?.revision ?? null, purchaseStatus: snapshot?.status ?? null,
    status: checks.every(check => check.passed) ? 'READY_FOR_INTERNAL_TEST' : 'REVIEW_REQUIRED', checks, units,
  };
}

const internalTestColumns = `id, reference, outcome, readiness, recorded_by AS "recordedBy", recorded_at AS "recordedAt"`;
const internalTestLimit = 50;
const internalReviewFields = `decision, reason, reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`;
const internalReviewProjection = cutoff => `(SELECT to_jsonb(review) FROM (
  SELECT ${internalReviewFields} FROM erp_incoming_nfe_internal_test_review WHERE test_id = test.id
    AND reviewed_at < ${cutoff}
) review) AS review`;
const readinessFields = ['purchaseRevision', 'purchaseStatus', 'status', 'checks', 'units'];

export async function recordIncomingNfeInternalTest(db, actor, id, input) {
  requireRole(actor);
  const reference = typeof input.reference === 'string' ? input.reference.trim().toUpperCase() : '';
  if (Object.keys(input).some(key => !['reference', 'outcome'].includes(key))
    || !/^[A-Z][A-Z0-9._/-]{2,79}$/.test(reference) || !['PASSED', 'FAILED'].includes(input.outcome)) {
    fail(400, 'Informe uma referência interna do ensaio e o resultado aprovado ou reprovado.', 'INVALID_NFE_INTERNAL_TEST');
  }
  const readiness = await readIncomingNfeHomologationReadiness(db, actor, id);
  if (readiness.status !== 'READY_FOR_INTERNAL_TEST') {
    fail(409, 'Resolva as pendências da pré-conferência antes de registrar o ensaio interno.', 'NFE_INTERNAL_TEST_NOT_READY');
  }
  const { rows: [record] } = await db.query(`INSERT INTO erp_incoming_nfe_internal_test
    (id, document_id, reference, outcome, readiness, recorded_by) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (document_id, reference) DO NOTHING RETURNING ${internalTestColumns}`,
  [randomUUID(), readiness.documentId, reference, input.outcome, readiness, actor.id]);
  if (!record) fail(409, 'A referência do ensaio já foi registrada nesta pré-entrada.', 'NFE_INTERNAL_TEST_REFERENCE_EXISTS');
  return { schemaVersion: 1, documentId: readiness.documentId, verification: 'unverified', record };
}

function validateInternalTestReviewSelection({ reviewStatus, reviewedFrom, reviewedTo, asOf }) {
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de parecer em UTC.', 'INVALID_NFE_INTERNAL_TEST_REVIEW_DATE_FILTER');
  }
  if (reviewStatus !== undefined && !['ALL', 'UNREVIEWED', 'CONFIRMED', 'REJECTED'].includes(reviewStatus)) {
    fail(400, 'Selecione um status de parecer válido.', 'INVALID_NFE_INTERNAL_TEST_REVIEW_FILTER');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_NFE_INTERNAL_TEST_CUTOFF');
  }
}

export async function listIncomingNfeInternalTests(db, actor, id, {
  cursor, outcome, recordedFrom, recordedTo, reviewStatus, reviewedFrom, reviewedTo, asOf, testId,
} = {}) {
  requireRole(actor);
  checkId(id);
  if (testId !== undefined) checkId(testId);
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o histórico de ensaios.', 'INVALID_NFE_INTERNAL_TEST_CURSOR');
  }
  if (outcome !== undefined && !['PASSED', 'FAILED'].includes(outcome)) {
    fail(400, 'Selecione o resultado aprovado ou reprovado.', 'INVALID_NFE_INTERNAL_TEST_OUTCOME_FILTER');
  }
  if ((recordedFrom !== undefined && !isBusinessDate(recordedFrom)) || (recordedTo !== undefined && !isBusinessDate(recordedTo))
    || (recordedFrom && recordedTo && recordedFrom > recordedTo)) {
    fail(400, 'Informe um intervalo válido para as datas de registro em UTC.', 'INVALID_NFE_INTERNAL_TEST_DATE_FILTER');
  }
  validateInternalTestReviewSelection({ reviewStatus, reviewedFrom, reviewedTo, asOf });
  const filters = Object.fromEntries(Object.entries({ outcome, recordedFrom, recordedTo, reviewStatus, reviewedFrom, reviewedTo, asOf,
    testId: testId?.toLowerCase() })
    .filter(([, value]) => value !== undefined));
  const { rows } = await db.query(`WITH document AS (
      SELECT id FROM erp_incoming_nfe WHERE id = $1 AND company_id = $2 AND branch_id = $3
    ), cutoff AS (
      SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), scope AS NOT MATERIALIZED (
      SELECT test.*, review.decision AS review_decision,
        CASE WHEN review.test_id IS NOT NULL THEN jsonb_build_object('decision', review.decision, 'reason', review.reason,
          'reviewedBy', review.reviewed_by, 'reviewedAt', review.reviewed_at) END AS review
      FROM erp_incoming_nfe_internal_test test CROSS JOIN cutoff
      LEFT JOIN erp_incoming_nfe_internal_test_review review ON review.test_id = test.id
        AND (ends_at IS NULL OR review.reviewed_at < ends_at)
      WHERE document_id = (SELECT id FROM document)
        AND ($14::uuid IS NULL OR test.id = $14)
        AND (ends_at IS NULL OR recorded_at < ends_at)
        AND ($7::date IS NULL OR recorded_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
        AND ($8::date IS NULL OR recorded_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($11::date IS NULL OR review.reviewed_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR review.reviewed_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM scope WHERE ($6::text IS NULL OR outcome = $6)
        AND ($10::text IS NULL OR $10 = 'ALL' OR $10 = CASE review_decision
          WHEN 'confirm' THEN 'CONFIRMED' WHEN 'reject' THEN 'REJECTED' ELSE 'UNREVIEWED' END)
    ), anchor AS (
      SELECT recorded_at, id FROM filtered WHERE id = $4
    ), page AS (
      SELECT ${internalTestColumns}, review FROM filtered
      WHERE ($4::uuid IS NULL OR (recorded_at, id) < (SELECT recorded_at, id FROM anchor))
      ORDER BY recorded_at DESC, id DESC LIMIT $5
    )
    SELECT page.*, document.id AS "documentId", ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $9 THEN (SELECT jsonb_build_object(
        'passed', count(*) FILTER (WHERE outcome = 'PASSED')::text,
        'failed', count(*) FILTER (WHERE outcome = 'FAILED')::text) FROM scope) END AS "outcomeSummary"
    FROM document LEFT JOIN page ON true ORDER BY "recordedAt" DESC, page.id DESC`,
  [id, actor.companyId, actor.branchId, cursor ?? null, internalTestLimit + 1, outcome ?? null,
    recordedFrom ?? null, recordedTo ?? null, Object.keys(filters).length > 0, reviewStatus ?? null,
    reviewedFrom ?? null, reviewedTo ?? null, asOf ?? null, filters.testId ?? null]);
  if (!rows.length) fail(404, 'Pré-entrada fiscal não encontrada.', 'NFE_NOT_FOUND');
  const [{ documentId, cursorFound, outcomeSummary }] = rows;
  if (!cursorFound) fail(400, 'Use um cursor do recorte do histórico desta pré-entrada.', 'INVALID_NFE_INTERNAL_TEST_CURSOR');
  const records = rows[0].id ? rows.slice(0, internalTestLimit).map(({ documentId, cursorFound, outcomeSummary, review, ...record }) =>
    ({ ...record, ...(review ? { review } : {}) })) : [];
  return { schemaVersion: 1, documentId, verification: 'unverified', records,
    ...(outcomeSummary ? { outcomeSummary, filters } : {}),
    nextCursor: rows.length > internalTestLimit ? records.at(-1).id : null };
}

function requireValidityDetail(detail) {
  if (detail !== undefined && detail !== '1') {
    fail(400, 'Use detail=1 para detalhar as mudanças de prontidão.', 'INVALID_NFE_INTERNAL_TEST_VALIDITY_DETAIL');
  }
}

const internalReviewErrors = {
  NFE_INTERNAL_TEST_REVIEW_DENIED: [403, 'Somente a controladoria pode emitir o parecer.'],
  NFE_INTERNAL_TEST_REVIEW_NOT_LATEST: [409, 'O parecer deve se referir ao último ensaio registrado.'],
  NFE_INTERNAL_TEST_REVIEW_SEGREGATION: [403, 'O parecer exige um revisor diferente de quem registrou o ensaio.'],
  NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED: [409, 'A confirmação exige ensaio aprovado e vigente.'],
  NFE_INTERNAL_TEST_ALREADY_REVIEWED: [409, 'O ensaio já recebeu um parecer.'],
};

function internalReviewBlocker(actor, validity, testId, decision) {
  if (actor.role !== 'controller') return 'NFE_INTERNAL_TEST_REVIEW_DENIED';
  if (!validity.latest || validity.latest.id !== testId) return 'NFE_INTERNAL_TEST_REVIEW_NOT_LATEST';
  if (validity.latest.recordedBy === actor.id) return 'NFE_INTERNAL_TEST_REVIEW_SEGREGATION';
  if (decision === 'confirm' && validity.status !== 'CURRENT_PASSED') return 'NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED';
  return validity.review ? 'NFE_INTERNAL_TEST_ALREADY_REVIEWED' : null;
}

function rejectInternalReview(code) {
  const [status, message] = internalReviewErrors[code];
  fail(status, message, code);
}

export async function readIncomingNfeInternalTestValidity(db, actor, id, { detail, reviewActions } = {}) {
  requireRole(actor);
  requireValidityDetail(detail);
  if (reviewActions !== undefined && reviewActions !== '1') {
    fail(400, 'Use reviewActions=1 para detalhar as opções de parecer.', 'INVALID_NFE_INTERNAL_TEST_REVIEW_ACTIONS');
  }
  const current = await readIncomingNfeHomologationReadiness(db, actor, id);
  const validity = await summarizeIncomingNfeInternalTestValidity(db, current, detail === '1');
  if (reviewActions === undefined) return validity;
  const actions = Object.fromEntries(['confirm', 'reject'].map(decision => {
    const blocker = internalReviewBlocker(actor, validity, validity.latest?.id, decision);
    return [decision, { allowed: blocker === null, blocker }];
  }));
  return { ...validity, reviewActions: actions };
}

async function summarizeIncomingNfeInternalTestValidity(db, current, includeChanges) {
  const { rows: [latest] } = await db.query(`SELECT ${internalTestColumns} FROM erp_incoming_nfe_internal_test
    WHERE document_id = $1 ORDER BY recorded_at DESC, id DESC LIMIT 1`, [current.documentId]);
  const report = { schemaVersion: 1, documentId: current.documentId, verification: 'unverified', current };
  if (!latest) return { ...report, status: 'NO_TEST', latest: null, changedFields: [],
    ...(includeChanges ? { changes: null } : {}) };
  const changedFields = readinessFields
    .filter(field => !isDeepStrictEqual(latest.readiness[field], current[field]));
  const status = changedFields.length > 0 || current.status !== 'READY_FOR_INTERNAL_TEST' ? 'OUTDATED'
    : latest.outcome === 'PASSED' ? 'CURRENT_PASSED' : 'CURRENT_FAILED';
  const { rows: [review] } = await db.query(`SELECT ${internalReviewFields} FROM erp_incoming_nfe_internal_test_review
    WHERE test_id = $1`, [latest.id]);
  const comparison = includeChanges ? {
    fields: changedFields.filter(field => field !== 'checks' && field !== 'units').map(field =>
      ({ field, from: latest.readiness[field] ?? null, to: current[field] ?? null })),
    checks: compareReadinessRows(latest.readiness.checks, current.checks, 'code'),
    units: compareReadinessRows(latest.readiness.units, current.units, 'number'),
  } : null;
  return { ...report, status, latest, changedFields, ...(includeChanges ? { changes: comparison } : {}), ...(review ? { review } : {}) };
}

export async function reviewIncomingNfeInternalTest(db, actor, documentId, testId, { decision, reason } = {}) {
  requireRole(actor);
  if (actor.role !== 'controller') rejectInternalReview('NFE_INTERNAL_TEST_REVIEW_DENIED');
  checkId(testId);
  const justification = typeof reason === 'string' ? reason.trim() : '';
  if (!['confirm', 'reject'].includes(decision) || !justification || justification.length > 400 || /[\u0000-\u001f\u007f]/.test(justification)) {
    fail(400, 'Informe a decisão e uma justificativa em uma linha, com até 400 caracteres.', 'INVALID_NFE_INTERNAL_TEST_REVIEW');
  }
  const validity = await readIncomingNfeInternalTestValidity(db, actor, documentId);
  const blocker = internalReviewBlocker(actor, validity, testId.toLowerCase(), decision);
  if (blocker) rejectInternalReview(blocker);
  const { rows: [review] } = await db.query(`INSERT INTO erp_incoming_nfe_internal_test_review (test_id, decision, reason, reviewed_by)
    VALUES ($1, $2, $3, $4) ON CONFLICT (test_id) DO NOTHING RETURNING ${internalReviewFields}`,
  [validity.latest.id, decision, justification, actor.id]);
  if (!review) rejectInternalReview('NFE_INTERNAL_TEST_ALREADY_REVIEWED');
  return { schemaVersion: 1, documentId: validity.documentId, testId: validity.latest.id, verification: 'unverified', review };
}

export async function readIncomingNfeHomologationDossier(db, actor, id, { detail, handoff } = {}) {
  requireRole(actor);
  requireValidityDetail(detail);
  if (handoff !== undefined && handoff !== '1') {
    fail(400, 'Use handoff=1 para incluir o encaminhamento da pré-entrada.', 'INVALID_NFE_HOMOLOGATION_HANDOFF');
  }
  const row = await readIncomingNfePurchaseContext(db, actor, id);
  const comparison = purchaseComparison(row);
  const current = await buildIncomingNfeHomologationReadiness(db, actor, row, comparison);
  const internalTest = await summarizeIncomingNfeInternalTestValidity(db, current, detail === '1');
  const provenance = { source: row.source, xmlBytes: row.xml_bytes, importedBy: row.imported_by, importedAt: row.imported_at };
  const dossier = { schemaVersion: 1, verification: 'unverified', documentId: row.id, purchaseId: row.purchase_id,
    companyId: actor.companyId, branchId: actor.branchId, provenance, comparison, internalTest };
  if (handoff === undefined) return dossier;
  const internalAction = nextInternalTestAction(current.status, internalTest.status, internalTest.review?.decision);
  return { ...dossier, handoff: {
    stage: internalAction === 'INTERNAL_REVIEW_CONFIRMED' ? 'EXTERNAL_VALIDATION_PENDING' : 'INTERNAL_ACTION_PENDING',
    internalAction,
    blockingChecks: current.checks.filter(check => !check.passed).map(check => check.code),
    externalEvidencePending: ['PILOT_ESTABLISHMENT_AND_ACCESS', 'OFFICIAL_DOCUMENT_VALIDATION', 'ORIGINAL_DOCUMENT_CUSTODY'],
  } };
}

function compareReadinessRows(before, after, key) {
  const previous = new Map((before ?? []).map(row => [row[key], row]));
  const next = new Map((after ?? []).map(row => [row[key], row]));
  return [...new Set([...previous.keys(), ...next.keys()])].flatMap(value => {
    const from = previous.get(value) ?? null;
    const to = next.get(value) ?? null;
    return isDeepStrictEqual(from, to) ? [] : [{ [key]: value, from, to }];
  });
}

export async function compareIncomingNfeInternalTests(db, actor, id, { from, to, asOf } = {}) {
  requireRole(actor);
  checkId(id);
  if (typeof from !== 'string' || from.length !== 36 || !uuid.test(from)
    || typeof to !== 'string' || to.length !== 36 || !uuid.test(to) || from.toLowerCase() === to.toLowerCase()) {
    fail(400, 'Selecione dois ensaios internos distintos.', 'INVALID_NFE_INTERNAL_TEST_COMPARISON');
  }
  validateInternalTestReviewSelection({ asOf });
  const through = "(($6::date + 1)::timestamp AT TIME ZONE 'UTC')";
  const { rows } = await db.query(`WITH document AS (
      SELECT id FROM erp_incoming_nfe WHERE id = $1 AND company_id = $2 AND branch_id = $3
    ), selected AS (
      SELECT ${internalTestColumns}${asOf === undefined ? '' : `, ${internalReviewProjection(through)}`}
      FROM erp_incoming_nfe_internal_test test
      WHERE document_id = (SELECT id FROM document) AND id IN ($4, $5)
      ${asOf === undefined ? '' : `AND recorded_at < ${through}`}
    )
    SELECT document.id AS "documentId", selected.* FROM document LEFT JOIN selected ON true`,
  [id, actor.companyId, actor.branchId, from, to, ...(asOf === undefined ? [] : [asOf])]);
  if (!rows.length) fail(404, 'Pré-entrada fiscal não encontrada.', 'NFE_NOT_FOUND');
  if (rows.length !== 2) fail(404, 'Ensaio interno não encontrado nesta pré-entrada.', 'NFE_INTERNAL_TEST_NOT_FOUND');
  const records = new Map(rows.map(({ documentId, ...record }) => [record.id, record]));
  const before = records.get(from.toLowerCase());
  const after = records.get(to.toLowerCase());
  const checkChanges = compareReadinessRows(before.readiness.checks, after.readiness.checks, 'code');
  const unitChanges = compareReadinessRows(before.readiness.units, after.readiness.units, 'number');
  const changedFields = readinessFields.filter(field => {
    if (field === 'checks') return checkChanges.length > 0;
    if (field === 'units') return unitChanges.length > 0;
    return !isDeepStrictEqual(before.readiness[field], after.readiness[field]);
  });
  return { schemaVersion: 1, documentId: rows[0].documentId, verification: 'unverified', from: before, to: after,
    ...(asOf === undefined ? {} : { asOf }),
    outcomeChanged: before.outcome !== after.outcome, changedFields, checkChanges, unitChanges };
}

export async function listBranchIncomingNfeInternalTests(db, actor, {
  recordedFrom, recordedTo, reviewedFrom, reviewedTo, outcome, asOf, reviewStatus, minPendingReviewHours, maxPendingReviewHours, cursor, limit = 25,
} = {}) {
  requireRole(actor);
  if ((recordedFrom !== undefined && !isBusinessDate(recordedFrom)) || (recordedTo !== undefined && !isBusinessDate(recordedTo))
    || (recordedFrom && recordedTo && recordedFrom > recordedTo)) {
    fail(400, 'Informe um intervalo válido de registro em UTC.', 'INVALID_NFE_INTERNAL_TEST_DATE_FILTER');
  }
  if (outcome !== undefined && !['PASSED', 'FAILED'].includes(outcome)) {
    fail(400, 'Selecione o resultado aprovado ou reprovado.', 'INVALID_NFE_INTERNAL_TEST_OUTCOME_FILTER');
  }
  validateInternalTestReviewSelection({ reviewStatus, reviewedFrom, reviewedTo, asOf });
  const parseHours = value => typeof value === 'string' && /^(0|[1-9]\d{0,4})$/.test(value) && value === String(Number(value))
    ? Number(value) : value;
  const minimumHours = parseHours(minPendingReviewHours);
  const maximumHours = parseHours(maxPendingReviewHours);
  if ([minimumHours, maximumHours].some(bound => bound !== undefined && (!Number.isInteger(bound) || bound < 0 || bound > 87600))
    || (minimumHours !== undefined && maximumHours !== undefined && minimumHours > maximumHours)) {
    fail(400, 'Informe uma faixa válida de zero a 87600 horas completas de espera.', 'INVALID_NFE_INTERNAL_TEST_REVIEW_WAIT');
  }
  const filterWait = minimumHours !== undefined || maximumHours !== undefined;
  const includeReviews = filterWait || [asOf, reviewedFrom, reviewedTo].some(value => value !== undefined);
  const selectedReviewStatus = reviewStatus ?? (includeReviews ? 'ALL' : null);
  if (cursor !== undefined) checkId(cursor);
  const size = typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > internalTestLimit) {
    fail(400, 'Informe um limite entre 1 e 50 ensaios por página.', 'INVALID_NFE_INTERNAL_TEST_TRAIL_LIMIT');
  }
  const { rows } = await db.query(`WITH cutoff AS (
      SELECT (($9::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), scoped AS (
      SELECT test.id, test.document_id, document.purchase_id, test.reference, test.outcome, test.recorded_at, test.recorded_by,
        test.readiness->'purchaseRevision' AS revision, test.readiness->>'status' AS readiness_status,
        CASE review.decision WHEN 'confirm' THEN 'CONFIRMED' WHEN 'reject' THEN 'REJECTED' ELSE 'UNREVIEWED' END AS review_status,
        review.reviewed_at,
        CASE WHEN ($10::integer IS NOT NULL OR $13::integer IS NOT NULL) AND review.test_id IS NULL THEN
          floor(extract(epoch FROM (coalesce(ends_at - interval '1 microsecond', statement_timestamp()) - test.recorded_at)) / 3600)::bigint
        END AS pending_review_hours
      FROM erp_incoming_nfe_internal_test test JOIN erp_incoming_nfe document ON document.id = test.document_id
      CROSS JOIN cutoff
      LEFT JOIN erp_incoming_nfe_internal_test_review review ON $8::text IS NOT NULL AND review.test_id = test.id
        AND (ends_at IS NULL OR review.reviewed_at < ends_at)
      WHERE document.company_id = $1 AND document.branch_id = $2
        AND ($3::date IS NULL OR test.recorded_at >= ($3::date::timestamp AT TIME ZONE 'UTC'))
        AND ($4::date IS NULL OR test.recorded_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($11::date IS NULL OR review.reviewed_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR review.reviewed_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND (ends_at IS NULL OR test.recorded_at < ends_at)
    ), filtered AS (
      SELECT * FROM scoped WHERE ($5::text IS NULL OR outcome = $5)
        AND ($8::text IS NULL OR $8 = 'ALL' OR review_status = $8)
        AND ($10::integer IS NULL OR pending_review_hours >= $10)
        AND ($13::integer IS NULL OR pending_review_hours <= $13)
    ), anchor AS (
      SELECT recorded_at, id FROM filtered WHERE id = $6::uuid
    ), page AS (
      SELECT * FROM filtered WHERE ($6::uuid IS NULL OR (recorded_at, id) < (SELECT recorded_at, id FROM anchor))
      ORDER BY recorded_at DESC, id DESC LIMIT $7
    ), totals AS (
      SELECT count(*) FILTER (WHERE outcome = 'PASSED')::text AS passed,
        count(*) FILTER (WHERE outcome = 'FAILED')::text AS failed,
        count(*) FILTER (WHERE review_status = 'UNREVIEWED')::text AS unreviewed,
        count(*) FILTER (WHERE review_status = 'CONFIRMED')::text AS confirmed,
        count(*) FILTER (WHERE review_status = 'REJECTED')::text AS rejected
      FROM scoped
    )
    SELECT page.id, document_id AS "documentId", purchase_id AS "purchaseId", reference, outcome,
      recorded_at AS "recordedAt", recorded_by AS "recordedBy", revision AS "purchaseRevision", readiness_status AS "readinessStatus",
      review_status AS "reviewStatus", reviewed_at AS "reviewedAt", pending_review_hours::text AS "pendingReviewHours",
      CASE WHEN $10::integer IS NOT NULL OR $13::integer IS NOT NULL THEN (SELECT count(*)::text FROM filtered) END AS "filteredPendingReviewCount",
      jsonb_build_object('passed', passed, 'failed', failed) AS summary,
      jsonb_build_object('unreviewed', unreviewed, 'confirmed', confirmed, 'rejected', rejected) AS "reviewSummary",
      ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM totals LEFT JOIN page ON true ORDER BY "recordedAt" DESC, page.id DESC`,
  [actor.companyId, actor.branchId, recordedFrom ?? null, recordedTo ?? null, outcome ?? null, cursor ?? null, size + 1,
    selectedReviewStatus, asOf ?? null, minimumHours ?? null, reviewedFrom ?? null, reviewedTo ?? null, maximumHours ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de ensaio interno da filial e do recorte consultado.', 'INVALID_NFE_INTERNAL_TEST_CURSOR');
  const entries = rows[0].id ? rows.slice(0, size).map(({
    summary, reviewSummary, cursorFound, filteredPendingReviewCount, reviewStatus: status, reviewedAt, pendingReviewHours, ...entry
  }) => ({ ...entry,
    ...(selectedReviewStatus === null ? {} : { reviewStatus: status, reviewedAt }),
    ...(filterWait ? { pendingReviewHours } : {}),
  })) : [];
  return { schemaVersion: 1, branchId: actor.branchId, companyId: actor.companyId, verification: 'unverified',
    filters: { recordedFrom: recordedFrom ?? null, recordedTo: recordedTo ?? null, outcome: outcome ?? null, limit: size,
      ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
      ...(asOf === undefined ? {} : { asOf }), ...(selectedReviewStatus === null ? {} : { reviewStatus: selectedReviewStatus }),
      ...(minimumHours === undefined ? {} : { minPendingReviewHours: minimumHours }),
      ...(maximumHours === undefined ? {} : { maxPendingReviewHours: maximumHours }) },
    summary: rows[0].summary, ...(selectedReviewStatus === null ? {} : { reviewSummary: rows[0].reviewSummary }),
    ...(filterWait ? { filteredPendingReviewCount: rows[0].filteredPendingReviewCount } : {}),
    nextCursor: rows.length > size ? entries.at(-1).id : null, entries };
}

function nextInternalTestAction(readinessStatus, validityStatus, decision) {
  if (readinessStatus !== 'READY_FOR_INTERNAL_TEST') return 'FIX_READINESS';
  if (validityStatus === 'NO_TEST') return 'RUN_TEST';
  if (validityStatus !== 'CURRENT_PASSED' || decision === 'reject') return 'RETEST';
  return decision === 'confirm' ? 'INTERNAL_REVIEW_CONFIRMED' : 'REQUEST_REVIEW';
}

export async function readIncomingNfeInternalTestValidityPage(db, actor, { purchaseId, from, to, cursor, limit = 10, triage } = {}) {
  requireRole(actor);
  if (triage !== undefined && triage !== '1') {
    fail(400, 'Use triage=1 para consultar as próximas ações internas.', 'INVALID_NFE_INTERNAL_TEST_VALIDITY_TRIAGE');
  }
  const size = typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > 10) {
    fail(400, 'Informe um limite entre 1 e 10 pré-entradas por página.', 'INVALID_NFE_INTERNAL_TEST_VALIDITY_LIMIT');
  }
  const { documents, pagination, filters } = await readIncomingNfe(db, actor, { purchaseId, from, to, cursor, limit: size }, registryColumns);
  const pageSummary = { NO_TEST: 0, CURRENT_PASSED: 0, CURRENT_FAILED: 0, OUTDATED: 0 };
  const pageActions = { FIX_READINESS: 0, RUN_TEST: 0, RETEST: 0, REQUEST_REVIEW: 0, INTERNAL_REVIEW_CONFIRMED: 0 };
  const blockersByCheck = new Map();
  const entries = [];
  for (const { id: documentId, purchaseId: documentPurchaseId, importedAt } of documents) {
    const { current, latest, status, changedFields, review } = await readIncomingNfeInternalTestValidity(db, actor, documentId);
    pageSummary[status] += 1;
    const blockers = current.checks.filter(check => !check.passed).map(check => check.code);
    for (const code of blockers) blockersByCheck.set(code, (blockersByCheck.get(code) ?? 0) + 1);
    const entry = { documentId, purchaseId: documentPurchaseId, importedAt, status, changedFields, readinessStatus: current.status, blockers,
      latest: latest ? { outcome: latest.outcome, recordedAt: latest.recordedAt } : null };
    if (triage === '1') {
      entry.nextAction = nextInternalTestAction(current.status, status, review?.decision);
      pageActions[entry.nextAction] += 1;
    }
    entries.push(entry);
  }
  const { filteredCount, nextCursor } = pagination;
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, verification: 'unverified',
    filters: triage === '1' ? { ...filters, triage } : filters,
    filteredCount, nextCursor, pageSummary, blockersByCheck: Object.fromEntries(blockersByCheck),
    ...(triage === '1' ? { pageActions } : {}), entries };
}

export async function readIncomingNfeInternalTestCoverage(db, actor, {
  asOf, importedFrom, importedTo, outcome, reviewStatus, reviewedFrom, reviewedTo, cursor, limit,
} = {}) {
  requireRole(actor);
  validateInternalTestReviewSelection({ reviewedFrom, reviewedTo, asOf });
  if ((importedFrom !== undefined && !isBusinessDate(importedFrom)) || (importedTo !== undefined && !isBusinessDate(importedTo))
    || (importedFrom && importedTo && importedFrom > importedTo)) {
    fail(400, 'Informe um intervalo válido de importação em UTC.', 'INVALID_NFE_INTERNAL_TEST_COVERAGE_IMPORT_RANGE');
  }
  const byImportDate = importedFrom !== undefined || importedTo !== undefined;
  const byReviewDate = reviewedFrom !== undefined || reviewedTo !== undefined;
  const reviewFilter = reviewStatus ?? (byReviewDate ? 'ALL' : undefined);
  if (reviewStatus !== undefined && !['ALL', 'NO_TEST', 'UNREVIEWED', 'CONFIRMED', 'REJECTED'].includes(reviewStatus)) {
    fail(400, 'Selecione um status de parecer válido.', 'INVALID_NFE_INTERNAL_TEST_REVIEW_FILTER');
  }
  const reviewSelection = reviewStatus !== undefined && reviewStatus !== 'ALL';
  const showDetail = outcome !== undefined || reviewSelection || byReviewDate;
  if ((outcome !== undefined && !['NO_TEST', 'PASSED', 'FAILED'].includes(outcome))
    || (!showDetail && (cursor !== undefined || limit !== undefined))) {
    fail(400, 'Selecione um resultado ou parecer para consultar as pré-entradas.', 'INVALID_NFE_INTERNAL_TEST_COVERAGE_OUTCOME');
  }
  if (cursor !== undefined) checkId(cursor);
  const size = typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit ?? 25;
  if (!Number.isInteger(size) || size < 1 || size > 50) {
    fail(400, 'Informe um limite entre 1 e 50 pré-entradas por página.', 'INVALID_NFE_INTERNAL_TEST_COVERAGE_LIMIT');
  }
  const { rows: [row] } = await db.query(`WITH bounds AS (
      SELECT (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), coverage AS (
      SELECT document.id AS "documentId", document.purchase_id AS "purchaseId", document.imported_at AS "importedAt",
        coalesce(latest.outcome, 'NO_TEST') AS outcome, latest.recorded_at AS "recordedAt",
        CASE WHEN latest.id IS NULL THEN 'NO_TEST'
          WHEN review.decision = 'confirm' THEN 'CONFIRMED'
          WHEN review.decision = 'reject' THEN 'REJECTED' ELSE 'UNREVIEWED' END AS "reviewStatus",
        review.reviewed_at AS "reviewedAt"
      FROM erp_incoming_nfe AS document CROSS JOIN bounds
      LEFT JOIN LATERAL (
        SELECT id, outcome, recorded_at FROM erp_incoming_nfe_internal_test
        WHERE document_id = document.id AND (ends_at IS NULL OR recorded_at < ends_at)
        ORDER BY recorded_at DESC, id DESC LIMIT 1
      ) AS latest ON true
      LEFT JOIN erp_incoming_nfe_internal_test_review review ON $7::text IS NOT NULL AND review.test_id = latest.id
        AND (ends_at IS NULL OR review.reviewed_at < ends_at)
      WHERE document.company_id = $1 AND document.branch_id = $2
        AND (ends_at IS NULL OR document.imported_at < ends_at)
        AND ($8::date IS NULL OR document.imported_at >= ($8::date::timestamp AT TIME ZONE 'UTC'))
        AND ($9::date IS NULL OR document.imported_at < (($9::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), selected AS (
      SELECT * FROM coverage WHERE ($4::text IS NOT NULL OR $7::text <> 'ALL' OR $11::date IS NOT NULL OR $12::date IS NOT NULL)
        AND ($4::text IS NULL OR outcome = $4)
        AND ($7::text IS NULL OR $7 = 'ALL' OR "reviewStatus" = $7)
        AND ($11::date IS NULL OR "reviewedAt" >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR "reviewedAt" < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), anchor AS (
      SELECT "importedAt", "documentId" FROM selected WHERE "documentId" = $5::uuid
    ), page AS (
      SELECT * FROM selected WHERE ($5::uuid IS NULL OR ("importedAt", "documentId") < (SELECT "importedAt", "documentId" FROM anchor))
      ORDER BY "importedAt" DESC, "documentId" DESC LIMIT $6
    )
    SELECT count(*)::text AS "documentCount", count(*) FILTER (WHERE outcome = 'NO_TEST')::text AS "noTestCount",
      count(*) FILTER (WHERE outcome = 'PASSED')::text AS "passedCount",
      count(*) FILTER (WHERE outcome = 'FAILED')::text AS "failedCount", max("recordedAt") AS "latestRecordedAt",
      jsonb_build_object(
        'noTest', count(*) FILTER (WHERE "reviewStatus" = 'NO_TEST')::text,
        'unreviewed', count(*) FILTER (WHERE "reviewStatus" = 'UNREVIEWED')::text,
        'confirmed', count(*) FILTER (WHERE "reviewStatus" = 'CONFIRMED')::text,
        'rejected', count(*) FILTER (WHERE "reviewStatus" = 'REJECTED')::text
      ) AS "reviewSummary",
      CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM selected) END AS "filteredCount",
      ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      (SELECT coalesce(jsonb_agg(page ORDER BY "importedAt" DESC, "documentId" DESC), '[]'::jsonb) FROM page) AS entries
    FROM coverage`, [actor.companyId, actor.branchId, asOf ?? null, outcome ?? null, cursor ?? null, size + 1, reviewFilter ?? null,
    importedFrom ?? null, importedTo ?? null, (byImportDate || byReviewDate) && showDetail, reviewedFrom ?? null, reviewedTo ?? null]);
  const { cursorFound, entries, reviewSummary, filteredCount, ...counts } = row;
  if (!cursorFound) fail(404, 'A pré-entrada do cursor não pertence a este recorte.', 'NFE_INTERNAL_TEST_COVERAGE_CURSOR_NOT_FOUND');
  const page = entries.slice(0, size).map(({ reviewStatus: status, reviewedAt, ...entry }) => ({
    ...entry, importedAt: new Date(entry.importedAt),
    recordedAt: entry.recordedAt === null ? null : new Date(entry.recordedAt),
    ...(reviewFilter === undefined ? {} : { reviewStatus: status, reviewedAt: reviewedAt === null ? null : new Date(reviewedAt) }),
  }));
  return {
    schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, asOf: asOf ?? null,
    basis: 'LATEST_RECORDED_INTERNAL_TEST', verification: 'unverified', ...counts,
    ...(byImportDate ? { importedFrom: importedFrom ?? null, importedTo: importedTo ?? null } : {}),
    ...(reviewFilter === undefined ? {} : { reviewStatus: reviewFilter, reviewSummary }),
    ...(byReviewDate ? { reviewedFrom: reviewedFrom ?? null, reviewedTo: reviewedTo ?? null } : {}),
    ...(showDetail ? { detail: { outcome: outcome ?? null, ...(byImportDate || byReviewDate ? { filteredCount } : {}), entries: page,
      nextCursor: entries.length > size ? page.at(-1).documentId : null } } : {}),
  };
}

export async function readIncomingNfeCoverage(db, actor, purchaseId, { asOf } = {}) {
  requireRole(actor);
  checkId(purchaseId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_NFE_COVERAGE_CUTOFF');
  }
  const { rows: [coverage] } = await db.query(`WITH bounds AS (
      SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), purchase AS (
      SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), documents AS (
      SELECT id, preview->'items' AS items, comparison->>'status' AS status
      FROM erp_incoming_nfe CROSS JOIN bounds WHERE company_id = $1 AND branch_id = $2 AND purchase_id = $3
        AND (ends_at IS NULL OR imported_at < ends_at)
    ), declarations AS (
      SELECT item->>'productCode' AS "productCode", item->>'unit' AS unit,
        trunc(sum((item->>'quantity')::numeric) * 10000)::text AS "quantityScaled4",
        count(DISTINCT document.id)::text AS "documentCount"
      FROM documents document CROSS JOIN LATERAL jsonb_array_elements(document.items) AS entry(item)
      GROUP BY item->>'productCode', item->>'unit'
    ), receipt_events AS (
      SELECT receipt->'items' AS items, receipt->>'status' AS status,
        CASE WHEN $4::date IS NOT NULL THEN (receipt->>'occurredAt')::timestamptz END AS received_at,
        CASE WHEN $4::date IS NOT NULL THEN (receipt->'reversal'->>'occurredAt')::timestamptz END AS reversed_at
      FROM purchase CROSS JOIN LATERAL jsonb_array_elements(snapshot->'receipts') AS entry(receipt)
      WHERE receipt->>'status' IN ('RECORDED', 'REVERSED')
    ), receipt_states AS (
      SELECT items, CASE WHEN ends_at IS NULL THEN status
        WHEN received_at >= ends_at THEN 'AFTER_CUTOFF'
        WHEN received_at IS NULL OR (status = 'REVERSED' AND (reversed_at IS NULL OR reversed_at < received_at)) THEN 'UNDATED'
        WHEN status = 'REVERSED' AND reversed_at < ends_at THEN 'REVERSED'
        ELSE 'RECORDED' END AS status
      FROM receipt_events CROSS JOIN bounds
    ), receipt_quantities AS (
      SELECT line->>'sku' AS sku,
        sum((line->>'quantity')::numeric) FILTER (WHERE status = 'RECORDED') AS received,
        sum((line->>'quantity')::numeric) FILTER (WHERE status = 'REVERSED') AS reversed,
        sum((line->>'quantity')::numeric) FILTER (WHERE status = 'UNDATED') AS undated
      FROM receipt_states CROSS JOIN LATERAL jsonb_array_elements(items) AS detail(line)
      GROUP BY line->>'sku'
    )
    SELECT snapshot->'revision' AS revision,
      (SELECT count(*)::text FROM documents) AS "documentCount",
      (SELECT count(*)::text FROM documents WHERE status = 'REVIEW_REQUIRED') AS "reviewRequiredCount",
      coalesce((SELECT jsonb_agg(to_jsonb(declarations) ORDER BY "productCode", unit) FROM declarations), '[]') AS declarations,
      coalesce((SELECT jsonb_agg(jsonb_build_object('sku', item->>'sku', 'quantity', item->>'quantity', 'unit', product.unit,
        'received', coalesce(receipts.received, 0)::text, 'reversed', coalesce(receipts.reversed, 0)::text,
        'undated', coalesce(receipts.undated, 0)::text)
        ORDER BY ordinal)
        FROM jsonb_array_elements(snapshot->'items') WITH ORDINALITY AS entry(item, ordinal)
        LEFT JOIN erp_product product ON product.company_id = $1 AND product.sku = item->>'sku'
        LEFT JOIN receipt_quantities receipts ON receipts.sku = item->>'sku'), '[]') AS "orderItems"
    FROM purchase`, [actor.companyId, actor.branchId, purchaseId, asOf ?? null]);
  if (!coverage) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
  const { revision, documentCount, reviewRequiredCount, declarations, orderItems } = coverage;
  const byCode = new Map();
  for (const { productCode, ...declaration } of declarations) {
    if (!byCode.has(productCode)) byCode.set(productCode, []);
    byCode.get(productCode).push(declaration);
  }
  const items = orderItems.map(({ sku, quantity, unit, received, reversed, undated }) => {
    const units = byCode.get(sku) ?? [];
    byCode.delete(sku);
    const ordered = BigInt(quantity) * 10000n;
    const comparable = unit !== null && units.every(row => row.unit === unit);
    const declared = comparable ? BigInt(units[0]?.quantityScaled4 ?? '0') : null;
    const status = units.length === 0 ? 'NO_DECLARATION' : !comparable ? 'UNIT_REVIEW_REQUIRED'
      : declared > ordered ? 'EXCEEDS_ORDER' : declared < ordered ? 'BELOW_ORDER' : 'MATCHES_ORDER';
    const receivedQuantity = BigInt(received) * 10000n;
    const undatedQuantity = BigInt(undated) * 10000n;
    const receiptDifference = units.length && comparable && undatedQuantity === 0n ? declared - receivedQuantity : null;
    const receiptStatus = undatedQuantity !== 0n ? 'RECEIPT_HISTORY_INCOMPLETE'
      : receiptDifference === null ? (units.length ? 'UNIT_REVIEW_REQUIRED' : 'NO_DECLARATION')
      : receiptDifference > 0n ? 'DECLARED_ABOVE_RECEIVED' : receiptDifference < 0n ? 'DECLARED_BELOW_RECEIVED' : 'MATCHES_RECEIVED';
    return { sku, unit, status, orderedScaled4: String(ordered),
      declaredScaled4: declared === null ? null : String(declared),
      differenceScaled4: declared === null ? null : String(declared - ordered), units,
      receipts: { status: receiptStatus, receivedScaled4: String(receivedQuantity), reversedScaled4: String(BigInt(reversed) * 10000n),
        ...(asOf === undefined ? {} : { undatedScaled4: String(undatedQuantity) }),
        differenceScaled4: receiptDifference === null ? null : String(receiptDifference) } };
  });
  const unmapped = Array.from(byCode, ([productCode, units]) => ({ productCode, units }));
  return { schemaVersion: 1, verification: 'unverified', purchaseId: purchaseId.toLowerCase(),
    ...(asOf === undefined ? {} : { asOf, orderAndUnitsBasis: 'CURRENT' }),
    revision, documentCount, reviewRequiredCount, items, unmapped };
}

const comparisonStatuses = new Set(['REVIEW_REQUIRED', 'PARTIAL_ORDER_QUANTITY', 'MATCHES_ORDER_FIELDS']);
const comparisonIssues = new Set(['ZERO_QUANTITY', 'UNMAPPED_PRODUCT_CODE', 'CURRENCY_REVIEW_REQUIRED',
  'UNIT_PRICE_MISMATCH', 'PRODUCT_TOTAL_MISMATCH', 'EXCEEDS_ORDER']);
const registryLimit = 100;
const registryColumns = `id, purchase_id AS "purchaseId", comparison->>'status' AS "comparisonStatus",
  comparison->'purchaseRevision' AS "purchaseRevision", imported_at AS "importedAt"`;

async function readIncomingNfe(pool, actor, { purchaseId, comparisonStatus, from, to, cursor, limit, issue, productCode, issueSummary }, projection) {
  requireRole(actor);
  if (purchaseId !== undefined) checkId(purchaseId);
  if (comparisonStatus !== undefined && !comparisonStatuses.has(comparisonStatus)) {
    fail(400, 'Informe uma situação válida para a conferência da pré-entrada.', 'INVALID_NFE_COMPARISON_STATUS');
  }
  if (issue !== undefined && !comparisonIssues.has(issue)) {
    fail(400, 'Informe uma divergência válida para a pré-entrada.', 'INVALID_NFE_COMPARISON_ISSUE');
  }
  if (issueSummary !== undefined && issueSummary !== '1') {
    fail(400, 'Use issueSummary=1 para incluir os totais de divergências.', 'INVALID_NFE_ISSUE_SUMMARY');
  }
  const code = typeof productCode === 'string' ? productCode.trim() : '';
  if (productCode !== undefined && (!code || code.length > 60 || code.includes('\0'))) {
    fail(400, 'Informe o código completo do produto no XML, com até 60 caracteres.', 'INVALID_NFE_PRODUCT_CODE');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)) {
    fail(400, 'Informe um intervalo válido para as datas UTC de importação.', 'INVALID_NFE_IMPORT_WINDOW');
  }
  const size = limit === undefined ? registryLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > registryLimit) {
    fail(400, 'Informe um limite entre 1 e 100 pré-entradas.', 'INVALID_NFE_REGISTRY_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as pré-entradas.', 'INVALID_NFE_REGISTRY_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await pool.query(
    `WITH anchor AS (
       SELECT imported_at, id FROM erp_incoming_nfe WHERE company_id = $1 AND branch_id = $2
         AND ($3::uuid IS NULL OR purchase_id = $3) AND id = $8
     ), filtered AS NOT MATERIALIZED (
       SELECT * FROM erp_incoming_nfe WHERE company_id = $1 AND branch_id = $2
     AND ($3::uuid IS NULL OR purchase_id = $3)
     AND ($4::text IS NULL OR comparison->>'status' = $4)
     AND ($5::date IS NULL OR imported_at >= ($5::date::timestamp AT TIME ZONE 'UTC'))
     AND ($6::date IS NULL OR imported_at < (($6::date + 1)::timestamp AT TIME ZONE 'UTC'))
     AND CASE
       WHEN $10::text IS NULL AND $11::text IS NULL THEN true
       WHEN $10 = 'EXCEEDS_ORDER' THEN comparison->'quantities' @> jsonb_build_array(jsonb_strip_nulls(
         jsonb_build_object('status', 'EXCEEDS_ORDER', 'sku', $11::text)))
       ELSE comparison->'lines' @> jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
         'productCode', $11::text, 'issues', CASE WHEN $10::text IS NOT NULL THEN jsonb_build_array($10::text) END)))
     END
     ), page AS (
       SELECT ${projection}, imported_at AS sort_date FROM filtered
       WHERE ($8::uuid IS NULL OR (imported_at, id) < (SELECT imported_at, id FROM anchor))
       ORDER BY sort_date DESC, id DESC LIMIT $7
     ) SELECT page.*, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound", meta."filteredCount",
       CASE WHEN $12::text[] IS NOT NULL THEN (
         SELECT jsonb_object_agg(code, total) FROM (
           SELECT issues.code, count(filtered.id)::text AS total
           FROM unnest($12::text[]) AS issues(code)
           LEFT JOIN filtered ON CASE WHEN issues.code = 'EXCEEDS_ORDER'
             THEN filtered.comparison->'quantities' @> jsonb_build_array(jsonb_strip_nulls(
               jsonb_build_object('status', issues.code, 'sku', $11::text)))
             ELSE filtered.comparison->'lines' @> jsonb_build_array(jsonb_strip_nulls(
               jsonb_build_object('issues', jsonb_build_array(issues.code), 'productCode', $11::text)))
           END
           GROUP BY issues.code
         ) counts
       ) END AS "issueCounts"
     FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount") meta
     LEFT JOIN page ON true ORDER BY sort_date DESC, id DESC`,
    [actor.companyId, actor.branchId, purchaseId ?? null, comparisonStatus ?? null, from ?? null, to ?? null, size + 1, cursor ?? null, paged,
      issue ?? null, code || null, issueSummary ? [...comparisonIssues] : null],
  );
  const { cursorFound, filteredCount, issueCounts } = rows[0];
  if (!cursorFound) fail(400, 'Use um cursor de pré-entrada da filial e da compra consultadas.', 'INVALID_NFE_REGISTRY_CURSOR');
  const documents = rows[0].id ? rows.slice(0, size)
    .map(({ sort_date, cursorFound, filteredCount, issueCounts, ...row }) => row) : [];
  const truncated = rows.length > size;
  const pagination = paged ? { filteredCount, nextCursor: truncated ? documents.at(-1).id : null, truncated } : {};
  const filters = Object.fromEntries(Object.entries({ purchaseId: purchaseId?.toLowerCase(), comparisonStatus, issue, productCode: code || undefined, from, to,
    issueSummary, ...(limit === undefined ? {} : { limit: size }), cursor: cursor?.toLowerCase() }).filter(([, value]) => value !== undefined));
  return { documents, truncated, pagination, filters, summary: issueSummary ? { issueCounts } : {} };
}

export async function listIncomingNfe(pool, actor, selection = {}) {
  return (await listIncomingNfePage(pool, actor, selection)).documents;
}

export async function listIncomingNfePage(pool, actor, selection = {}) {
  const { documents, pagination, summary } = await readIncomingNfe(pool, actor, selection, selectColumns);
  return { documents: documents.map(toDocument), ...pagination, ...summary };
}

export async function exportIncomingNfeRegistry(pool, actor, selection = {}) {
  const { documents, filters, truncated, pagination, summary } = await readIncomingNfe(pool, actor, selection, registryColumns);
  return { schemaVersion: 1, filters, documents, truncated, ...pagination, ...summary };
}
