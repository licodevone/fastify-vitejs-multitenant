import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { changePeriod, compareCashMovements, compareFinancialPositions, compareMonthlyIncomeStatements, comparePeriodBalances, exportAccountingPeriods, exportLedger, exportPeriodBalanceComparison, exportPeriodBalances, exportPeriodBalancesByType, listCashMovementEntries, listLedger, listPeriodBalances, listPeriods, previewResultClosing,
  readAccumulatedIncomeStatement, readAssetAccountMovements, readCashMovementSeries, readCashMovements, readEquityMovements, readFinancialPositionSeries, readLiabilityAccountMovements, readMonthlyIncomeStatement, readPeriodFinancialPosition, summarizePeriodBalancesByType } from './accounting/index.mjs';
import { createAccount, exportChartAccounts, listAccountHistory, listAccounts, readAccountSalesRuleUsage, reviseAccount } from './accounting/chart.mjs';
import { createSalesRevenueRule, diagnoseHistoricalSalesReturns, diagnoseSalesRevenueRules, listSalesRevenueRules, reportSalesRuleApplications,
  reviewSalesRevenueRule, simulateSalesRevenueRule } from './accounting/sales-revenue-rules.mjs';
import { exportLedgerReconciliation, reconcileLedger } from './accounting/reconcile.mjs';
import { simulatePurchasePayment } from './accounting/purchase-payment-simulation.mjs';
import { createPurchasePaymentRule, diagnosePurchasePaymentRules, listPurchasePaymentRules, reportPurchasePaymentRuleApplications,
  reviewPurchasePaymentRule } from './accounting/purchase-payment-rules.mjs';
import { auditResultClosingPosting, compareResultClosingProposal, createResultClosingProposal, exportResultClosingProposals, listResultClosingProposals, postResultClosingProposal, reverseResultClosingPosting,
  reviewResultClosingLaterMovements, reviewResultClosingProposal } from './accounting/result-closing-proposals.mjs';
import { compareCompanyPeriodClosing, exportCompanyPeriodClosing, exportCompanyResultClosingReadiness, inspectBranchClosingReconciliation, inspectCompanyPeriodClosing,
  inspectCompanyResultClosing, requirePeriodClosingChecks } from './accounting/result-closing-readiness.mjs';
import { exportHistoricalAnalytics, getHistoricalAnalytics, getOperationalAnalytics } from './analytics/index.mjs';
import { actOnOpportunity, createOpportunity, exportOpportunityRegistry, getOpportunity, listEligibleSalesOrders, readOpportunityRegistry } from './crm/index.mjs';
import { parseNfePreview } from './fiscal/nfe.mjs';
import { compareIncomingNfeInternalTests, compareIncomingNfeWithCurrentPurchase, exportIncomingNfe, exportIncomingNfeRegistry, getIncomingNfe, listIncomingNfePage,
  listBranchIncomingNfeInternalTests, listIncomingNfeInternalTests, readIncomingNfeCoverage, readIncomingNfeHomologationDossier, readIncomingNfeHomologationReadiness, readIncomingNfeInternalTestCoverage,
  readIncomingNfeInternalTestValidity, readIncomingNfeInternalTestValidityPage, recordIncomingNfeInternalTest, registerIncomingNfe,
  reviewIncomingNfeInternalTest } from './fiscal/incoming-document.mjs';
import { applyInventoryCountAction, exportInventoryCounts, listInventoryCountPage, openInventoryCount } from './inventory/index.mjs';
import { exportInventoryAdjustmentDossier, exportInventoryAdjustmentReview, listInventoryAdjustmentReview,
  previewInventoryAdjustmentPosting, previewInventoryAdjustmentValuation } from './inventory/adjustment-review.mjs';
import { CAPABILITIES, LocalizationRegistry, syntheticRules, isValidBrazilianCnpj } from './localization/index.mjs';
import { isValidPortugueseNif, normalizePortugueseNif } from './localization/portugal.mjs';
import { actOnBillOfMaterials, createBillOfMaterials, exportBillOfMaterialsRegistry, listBillOfMaterialsPage } from './manufacturing/index.mjs';
import { applyWorkOrderAction, createAsset, createWorkOrder, exportMaintenanceAssets, exportMaintenanceOrders, exportMaintenanceWorkOrder,
  exportMaintenanceWorkOrderWorklist, getWorkOrder, listAssets,
  listMaintenanceDowntime, listMaintenanceWorkOrderWorklist, listWorkOrders } from './maintenance/index.mjs';
import { comparePartnerVersions, compareProductVersions, createPartner, createProduct, exportPartnerDossier, exportPartnerRegistry, exportProductDossier, exportProductRegistry,
  listActiveCustomers, listActiveSuppliers, listPartners, listProducts, revisePartner, reviseProduct } from './master-data/index.mjs';
import { applyMasterImport, previewMasterImport } from './migration/index.mjs';
import { calculateMaterialPlan, compareMaterialPlans, exportMaterialPlan, generateMaterialPolicyCandidates,
  listMaterialPurchaseReceipts, selectMaterialPolicyCandidate } from './planning/materials.mjs';
import { actOnProductionOrder, createProductionOrder, exportProductionLotDossier, exportProductionOrderRegistry,
  exportProductionReportDossier, findProductionLot, listProductionOrderPage, readProductionOrderYield } from './production/index.mjs';
import { exportProductionInputCostPreview, previewProductionInputCost } from './production/input-cost-preview.mjs';
import { addProjectMilestone, createProject, exportProjectPortfolio, listProjects, reviewProjectTime, submitProjectTime } from './projects/index.mjs';
import { assignCorrectiveTreatment, compareInspectionSpecification, exportQualityInspections, getInspection, listInspectableOrders, listInspectionPage,
  previewInspection, readInspectionSpecificationUsage, recordInspection, resolveCorrectiveTreatment, verifyCorrectiveTreatment } from './quality/index.mjs';
import { fail } from './platform/errors.mjs';
import { registerEnterpriseRoutes } from './platform/enterprise-routes.mjs';
import { registerFinancialPilotRoutes } from './platform/financial-pilot-routes.mjs';
import { registerMigrationPilotRoutes } from './platform/migration-pilot-routes.mjs';
import { registerReviewRoutes } from './platform/review-routes.mjs';
import { createMetrics } from './platform/metrics.mjs';
import { actOnOperationalAlert, createOperationalAlert, exportOperationalAlert, exportOperationalAlerts, listOperationalAlerts } from './observability/alerts.mjs';
import { createOperationalErrorDetector } from './observability/detection.mjs';
import { createIntegrationAlertMonitor, getIntegrationAlertCoverage, scanBranchIntegrationAlerts } from './observability/integration-alerts.mjs';
import { createOperationalMetricsHistory } from './observability/metrics-history.mjs';
import { createProjectContract, createProjectMeasurement, exportProjectContract, exportProjectMeasurementDossier, listProjectContracts,
  linkProjectContractCustomer, reviewProjectMeasurement } from './projects/contracts.mjs';
import { createInventoryAdjustmentPostingRule, listInventoryAdjustmentPostingRules, reviewInventoryAdjustmentPostingRule }
  from './inventory/adjustment-posting-rules.mjs';
import { readInventoryAdjustmentCostSources } from './inventory/adjustment-cost-sources.mjs';
import { compareInventoryAdjustmentPostingEvidenceRecord, compareInventoryPostingDraftRecords, inspectInventoryAdjustmentAccountingCycle,
  inspectInventoryAdjustmentPostingEvidence,
  inspectInventoryAdjustmentValuationReadiness,
  postRecordedInventoryAdjustment, recordInventoryAdjustmentOfficialValuation, reverseInventoryAdjustmentPosting,
  listInventoryAdjustmentPostingEvidenceRecords, readInventoryAdjustmentPostingEvidenceRecord, recordInventoryAdjustmentPostingEvidence,
  reviewInventoryAdjustmentPostingEvidence, listInventoryPostingDrafts }
  from './inventory/adjustment-posting-evidence.mjs';
import { createInventoryAdjustmentBasisWithdrawal, createInventoryAdjustmentValuationBasis, exportInventoryAdjustmentValuationBasis,
  listInventoryAdjustmentValuationBases, reviewInventoryAdjustmentBasisWithdrawal, reviewInventoryAdjustmentValuationBasis }
  from './inventory/adjustment-valuation-basis.mjs';
import { createInventoryAdjustmentValuationReconciliation, exportInventoryAdjustmentValuationReconciliationQueue,
  getInventoryAdjustmentValuationReconciliationDossier,
  listInventoryAdjustmentValuationReconciliations, listInventoryAdjustmentValuationReconciliationQueue,
  reviewInventoryAdjustmentValuationReconciliation } from './inventory/adjustment-valuation-reconciliation.mjs';
import { createProjectBilling, createProjectBillingFiscalReference, exportProjectBilling, exportProjectBillingFiscalQueue,
  exportProjectBillingFiscalReferences, getProjectBillingReadiness, inspectProjectBillingServiceEvidence, listProjectBilling, listProjectBillingFiscalQueue,
  listProjectBillingFiscalReferences, previewProjectBillingPosting, reviewProjectBilling, reviewProjectBillingFiscalReference } from './projects/billing.mjs';
import { createProjectIndirectCost, createProjectIndirectCostPosting, exportProjectIndirectCosts, listProjectIndirectCosts,
  listProjectIndirectCostPostings, previewProjectIndirectCostPosting, reviewProjectIndirectCost,
  reviewProjectIndirectCostPosting } from './projects/indirect-costs.mjs';
import { exportProjectMilestoneDeadlines, listProjectMilestoneDeadlines, searchMilestoneDeadlineProjects } from './projects/milestone-deadlines.mjs';
import { exportProjectFinancialOverview, projectFinancialOverview, readProjectIndirectPostingCoverage } from './projects/financial-overview.mjs';
import { createProjectBudgetRevision, exportProjectBudgetRevisions, listProjectBudgetRevisions, reviewProjectBudgetRevision } from './projects/budget-revisions.mjs';
import { exportMilestoneAcceptanceDossier, listMilestoneAcceptances, requestMilestoneAcceptance,
  reviewMilestoneAcceptance } from './projects/milestone-acceptance.mjs';
import { exportSalesInvoiceRefundWorklist, exportSalesReturnsReview, getSalesInvoiceReturnsDossier, listSalesInvoiceRefundWorklist,
  listSalesReturnsReview } from './sales/returns-review.mjs';
import { exportSalesInvoiceDossier, exportSalesSettlement, exportSalesTimeline } from './sales/index.mjs';
import { inspectSalesInvoiceBankCoverage, requireInvoiceBankCoverageReader } from './sales/invoice-bank-coverage.mjs';
import { inspectSalesInvoiceLedger, requireInvoiceLedgerReader } from './sales/invoice-ledger.mjs';
import { exportSupplierDeliveryPerformance, exportSupplierDeliveryWorklist, getSupplierDeliveryPerformance,
  listSupplierDeliveryWorklist } from './procurement/supplier-delivery.mjs';
import { exportPurchaseReceiptReview, summarizePurchaseReceipts } from './procurement/receipt-review.mjs';
import { exportPurchaseInvoiceDossier, exportPurchasePaymentDossier, exportPurchaseTimeline, readPurchaseInvoicePaymentCoverage,
  readPurchaseInvoiceReleaseReadiness } from './procurement/index.mjs';
import { inspectPurchaseInvoiceBankCoverage, requirePurchaseInvoiceBankReader } from './procurement/invoice-bank-coverage.mjs';
import { createProjectStaffing, exportProjectStaffingSummary, listProjectStaffing, listProjectStaffingCandidates, releaseProjectStaffing } from './projects/staffing.mjs';
import { createProjectLaborCost, exportProjectLaborCosts, listProjectLaborCosts, reviewProjectLaborCost } from './projects/costs.mjs';
import { compareMasterImportBatch, compareMasterImportCutovers, compareMasterImportQuality, createMasterImportManifestEvidence,
  exportMasterImportBatch, exportMasterImportRegistry, getMasterImportBatch, getMasterImportManifestEvidence, listMasterImportBatches,
  listMasterImportManifestEvidence, readMasterImportCutover, readMasterImportGroupSourceCount, readMasterImportSourceCount,
  readMasterImportSourceManifest, reviewMasterImportBatch, reviewMasterImportManifestEvidence } from './migration/reconciliation.mjs';
import { personas } from './platform/organization.mjs';
import { createPurchaseStore, idempotentMutation, transaction } from './platform/store.mjs';
import { listStock } from './platform/stock.mjs';
import { createSalesStore } from './platform/sales-store.mjs';
import { exportCashForecast, getCashForecast } from './treasury/index.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keyPattern = /^[a-zA-Z0-9._:-]{1,128}$/;
const sessionAge = 8 * 60 * 60 * 1000;
const personaById = new Map(personas.map(persona => [persona.id, persona]));
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/enterprise.js': ['enterprise.js', 'text/javascript; charset=utf-8'],
  '/finance-pilot.js': ['finance-pilot.js', 'text/javascript; charset=utf-8'],
  '/review-pilot.js': ['review-pilot.js', 'text/javascript; charset=utf-8'],
  '/compliance.js': ['compliance.js', 'text/javascript; charset=utf-8'],
  '/rollout-pilot.js': ['rollout-pilot.js', 'text/javascript; charset=utf-8'],
  '/rollout-evidence-bundle.js': ['rollout-evidence-bundle.js', 'text/javascript; charset=utf-8'],
  '/maintenance-part-cost-evidence.js': ['maintenance-part-cost-evidence.js', 'text/javascript; charset=utf-8'],
  '/purchase-quarantine-sampling.js': ['purchase-quarantine-sampling.js', 'text/javascript; charset=utf-8'],
  '/purchase-quarantine-sampling-report.js': ['purchase-quarantine-sampling-report.js', 'text/javascript; charset=utf-8'],
  '/maintenance-part-cost-basis.js': ['maintenance-part-cost-basis.js', 'text/javascript; charset=utf-8'],
  '/maintenance-part-posting-preview.js': ['maintenance-part-posting-preview.js', 'text/javascript; charset=utf-8'],
  '/maintenance-part-posting-drafts.js': ['maintenance-part-posting-drafts.js', 'text/javascript; charset=utf-8'],
  '/maintenance-part-account-mappings.js': ['maintenance-part-account-mappings.js', 'text/javascript; charset=utf-8'],
  '/supplier-corrective-actions.js': ['supplier-corrective-actions.js', 'text/javascript; charset=utf-8'],
  '/supplier-corrective-action-summary.js': ['supplier-corrective-action-summary.js', 'text/javascript; charset=utf-8'],
  '/rollout-evidence-attestations.js': ['rollout-evidence-attestations.js', 'text/javascript; charset=utf-8'],
  '/rollout-attestation-worklist.js': ['rollout-attestation-worklist.js', 'text/javascript; charset=utf-8'],
  '/migration-pilot.js': ['migration-pilot.js', 'text/javascript; charset=utf-8'],
  '/operations-worklists.js': ['operations-worklists.js', 'text/javascript; charset=utf-8'],
  '/demand-backtest.js': ['demand-backtest.js', 'text/javascript; charset=utf-8'],
  '/maintenance-deadlines.js': ['maintenance-deadlines.js', 'text/javascript; charset=utf-8'],
  '/maintenance-plan-coverage.js': ['maintenance-plan-coverage.js', 'text/javascript; charset=utf-8'],
  '/maintenance-order-worklist.js': ['maintenance-order-worklist.js', 'text/javascript; charset=utf-8'],
  '/maintenance-order-worklist.js': ['maintenance-order-worklist.js', 'text/javascript; charset=utf-8'],
  '/supplier-delivery-worklist.js': ['supplier-delivery-worklist.js', 'text/javascript; charset=utf-8'],
  '/purchase-receipt-review.js': ['purchase-receipt-review.js', 'text/javascript; charset=utf-8'],
  '/inventory-adjustment-review.js': ['inventory-adjustment-review.js', 'text/javascript; charset=utf-8'],
  '/production-lot-stock-queue.js': ['production-lot-stock-queue.js', 'text/javascript; charset=utf-8'],
  '/production-route-worklist.js': ['production-route-worklist.js', 'text/javascript; charset=utf-8'],
  '/stock-location-coverage.js': ['stock-location-coverage.js', 'text/javascript; charset=utf-8'],
  '/project-indirect-costs.js': ['project-indirect-costs.js', 'text/javascript; charset=utf-8'],
  '/service-escalation-queue.js': ['service-escalation-queue.js', 'text/javascript; charset=utf-8'],
  '/transferred-lot-trace.js': ['transferred-lot-trace.js', 'text/javascript; charset=utf-8'],
  '/hr-staffing-summary.js': ['hr-staffing-summary.js', 'text/javascript; charset=utf-8'],
  '/project-milestone-deadlines.js': ['project-milestone-deadlines.js', 'text/javascript; charset=utf-8'],
  '/milestone-acceptance.js': ['milestone-acceptance.js', 'text/javascript; charset=utf-8'],
  '/control-check-queue.js': ['control-check-queue.js', 'text/javascript; charset=utf-8'],
  '/custody-issues.js': ['custody-issues.js', 'text/javascript; charset=utf-8'],
  '/control-test-schedules.js': ['control-test-schedules.js', 'text/javascript; charset=utf-8'],
  '/carrier-performance.js': ['carrier-performance.js', 'text/javascript; charset=utf-8'],
  '/transport-load-deadlines.js': ['transport-load-deadlines.js', 'text/javascript; charset=utf-8'],
  '/custody-issue-reversals.js': ['custody-issue-reversals.js', 'text/javascript; charset=utf-8'],
  '/control-test-recurrences.js': ['control-test-recurrences.js', 'text/javascript; charset=utf-8'],
  '/project-financial-overview.js': ['project-financial-overview.js', 'text/javascript; charset=utf-8'],
  '/project-budget-revisions.js': ['project-budget-revisions.js', 'text/javascript; charset=utf-8'],
  '/custody-reconciliation.js': ['custody-reconciliation.js', 'text/javascript; charset=utf-8'],
  '/sales-returns-review.js': ['sales-returns-review.js', 'text/javascript; charset=utf-8'],
  '/access-and-contacts.js': ['access-and-contacts.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const actions = new Set(['submit', 'approve', 'reject', 'amend', 'receive', 'invoice', 'resolve', 'pay', 'reconcile', 'unreconcile', 'reverse', 'cancel']);
const salesActions = new Set(['confirm', 'allocate', 'ship', 'invoice', 'collect', 'return', 'refund', 'release', 'cancel', 'reconcile', 'unreconcile']);

function bodyObject(request) {
  const value = request.body ?? {};
  if (value === null || Array.isArray(value) || typeof value !== 'object') fail(400, 'Envie um objeto JSON.', 'INVALID_BODY');
  return value;
}

function purchaseId(request) {
  const id = request.params.id;
  if (!uuid.test(id)) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
  return id;
}

function idempotencyKey(request) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !keyPattern.test(key)) fail(400, 'Informe uma chave de idempotência válida.', 'INVALID_IDEMPOTENCY_KEY');
  return key;
}

export function buildApp({ pool, logger = false, operationalMetricsRetentionDays }) {
  const app = Fastify({ logger, bodyLimit: 65_536, requestTimeout: 15_000 });
  const purchases = createPurchaseStore(pool);
  const sales = createSalesStore(pool);
  const sessions = new Map();
  const localization = new LocalizationRegistry({ rules: syntheticRules });
  const metrics = createMetrics();
  const operationalErrorDetector = createOperationalErrorDetector(pool);
  const integrationAlertMonitor = createIntegrationAlertMonitor(pool);
  const operationalMetricsHistory = createOperationalMetricsHistory(pool, { retentionDays: operationalMetricsRetentionDays });

  function readSession(request) {
    const token = /(?:^|;\s*)erp_demo=([0-9a-f-]+)/.exec(request.headers.cookie ?? '')?.[1];
    const session = sessions.get(token);
    if (session?.expires > Date.now()) return { token, actor: session.actor };
    sessions.delete(token);
    return {};
  }

  function requireActor(request, { operations = false, group = false, privacy = false, payroll = false, accessReview = false, customerPortal = false } = {}) {
    const { actor } = readSession(request);
    if (!actor) fail(401, 'Inicie a sessão de demonstração.', 'SESSION_REQUIRED');
    if (operations !== (actor.role === 'operations')) fail(403, 'Perfil sem acesso a esta área.', 'OPERATIONS_ACCESS_DENIED');
    if (group !== ['group_controller', 'group_reviewer'].includes(actor.role)) fail(403, 'Perfil sem acesso a esta área.', 'GROUP_ACCESS_DENIED');
    if (privacy !== actor.role.startsWith('privacy_')) fail(403, 'Perfil sem acesso a esta área.', 'PRIVACY_AREA_ACCESS_DENIED');
    if (payroll !== actor.role.startsWith('payroll_')) fail(403, 'Perfil sem acesso a esta área.', 'PAYROLL_AREA_ACCESS_DENIED');
    if (customerPortal !== (actor.role === 'customer_portal')) fail(403, 'Perfil sem acesso a esta área.', 'CUSTOMER_PORTAL_AREA_DENIED');
    const dedicatedAccessReview = actor.role.startsWith('access_review_');
    if ((accessReview && !dedicatedAccessReview && actor.role !== 'risk_reviewer') || (!accessReview && dedicatedAccessReview)) {
      fail(403, 'Perfil sem acesso a esta área.', 'ACCESS_REVIEW_AREA_DENIED');
    }
    return actor;
  }

  function createSession(request, reply, actor) {
    sessions.delete(readSession(request).token);
    const now = Date.now();
    for (const [token, session] of sessions) if (session.expires <= now) sessions.delete(token);
    if (sessions.size >= 1000) fail(503, 'Limite de sessões atingido.', 'SESSION_LIMIT');
    const token = randomUUID();
    sessions.set(token, { actor, expires: now + sessionAge });
    reply.header('Set-Cookie', `erp_demo=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionAge / 1000}`);
    return actor;
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Request-Id': request.id,
    });
    if (request.headers['sec-fetch-site'] === 'cross-site') fail(403, 'Acesso entre sites bloqueado.', 'ORIGIN_DENIED');
    const origin = request.headers.origin;
    if (request.method === 'POST' && origin && origin !== `http://${request.headers.host}`) {
      fail(403, 'Origem não autorizada.', 'ORIGIN_DENIED');
    }
  });

  app.addHook('onResponse', async (request, reply) => {
    metrics.observe(request.method, request.routeOptions.url, reply.statusCode, reply.elapsedTime);
    const { actor } = readSession(request);
    operationalMetricsHistory.observe(actor, request.routeOptions.url, reply.statusCode);
    await operationalErrorDetector.observe(actor, request.routeOptions.url, reply.statusCode);
  });
  app.addHook('onClose', async () => operationalMetricsHistory.close());
  app.addHook('onClose', async () => integrationAlertMonitor.close());

  app.setErrorHandler((error, request, reply) => {
    const status = Number.isInteger(error.statusCode) && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'Falha interna no ERP');
    const details = ['MASTER_IMPORT_CONFLICT', 'INVALID_MASTER_IMPORT_ROWS'].includes(error.code) ? { details: error.details } : {};
    reply.code(status).send(status >= 500 ? { error: 'Não foi possível concluir a operação.' } : { error: error.message, code: error.code, ...details });
  });

  for (const [pathname, [filename, contentType]] of Object.entries(assets)) {
    app.get(pathname, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../web/${filename}`, import.meta.url))));
  }

  app.get('/api/health', async (request, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', mode: 'demo' };
    } catch (error) {
      request.log.warn({ code: error.code }, 'Banco de dados indisponível');
      return reply.code(503).send({ status: 'unavailable', mode: 'demo' });
    }
  });

  app.get('/api/ops/metrics', async request => {
    requireActor(request, { operations: true });
    return metrics.snapshot();
  });
  const alertPath = '/api/ops/alerts';
  const alertActor = request => requireActor(request, { operations: readSession(request).actor?.role === 'operations' });
  const alertFilters = ({ query }) => ({ status: query.status, category: query.category, severity: query.severity,
    reference: query.reference, ageBand: query.ageBand, minStageHours: query.minStageHours, maxStageHours: query.maxStageHours,
    createdFrom: query.createdFrom, createdTo: query.createdTo, closedFrom: query.closedFrom, closedTo: query.closedTo,
    acknowledgedFrom: query.acknowledgedFrom, acknowledgedTo: query.acknowledgedTo,
    resolutionTargetMinutes: query.resolutionTargetMinutes, resolutionTargetStatus: query.resolutionTargetStatus, asOf: query.asOf,
    alertActions: query.alertActions, cursor: query.cursor, limit: query.limit });
  const integrationCoverage = request => getIntegrationAlertCoverage(pool, alertActor(request), request.query);
  app.get(alertPath, async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(await listOperationalAlerts(pool, alertActor(request), alertFilters(request))));
  app.get(`${alertPath}/integration-coverage`, async (request, reply) => {
    const report = await integrationCoverage(request);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${alertPath}/integration-coverage/export`, async (request, reply) => {
    const report = await integrationCoverage(request);
    return reply.header('Content-Disposition', 'attachment; filename="cobertura-alertas-integracao.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
  });
  app.post(`${alertPath}/integration-coverage/scan`, async (request, reply) => {
    const report = await scanBranchIntegrationAlerts(pool, requireActor(request, { operations: true }));
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${alertPath}/export`, async (request, reply) => {
    const report = await exportOperationalAlerts(pool, alertActor(request), alertFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="alertas-operacionais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${alertPath}/:id/export`, async (request, reply) => {
    const report = await exportOperationalAlert(pool, alertActor(request), request.params.id,
      { asOf: request.query.asOf, alertActions: request.query.alertActions });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-alerta-operacional.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const metricHistoryPath = '/api/ops/metrics/history';
  const metricHistory = request => operationalMetricsHistory.list(alertActor(request), {
    hours: request.query.hours, hourly: request.query.hourly, httpAlertStatus: request.query.httpAlertStatus,
    throughDate: request.query.throughDate, capacityLimit: request.query.capacityLimit,
  });
  app.get(metricHistoryPath, async (request, reply) => {
    const history = await metricHistory(request);
    return reply.header('Cache-Control', 'private, no-store').send(history);
  });
  app.get(`${metricHistoryPath}/export`, async (request, reply) => {
    const history = await metricHistory(request);
    return reply.header('Content-Disposition', 'attachment; filename="historico-respostas-http.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...history });
  });
  app.post(alertPath, async (request, reply) => {
    const actor = requireActor(request, { operations: true });
    const payload = bodyObject(request);
    const alert = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'operational-alert', action: 'create', payload },
      client => createOperationalAlert(client, actor, payload));
    return reply.code(201).send({ alert });
  });
  app.post(`${alertPath}/:id/actions/:action`, async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = { ...bodyObject(request), action };
    const alert = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'operational-alert', id, payload },
      client => actOnOperationalAlert(client, actor, id, payload));
    return { alert };
  });

  function sessionPayload(actor) { return { actor, personas, demo: true }; }

  app.get('/api/session', async (request, reply) => sessionPayload(readSession(request).actor ?? createSession(request, reply, personas[0])));

  app.post('/api/session', async (request, reply) => {
    const actor = personaById.get(bodyObject(request).personaId);
    if (!actor) fail(404, 'Perfil de demonstração não encontrado.', 'PERSONA_NOT_FOUND');
    return sessionPayload(createSession(request, reply, actor));
  });

  app.get('/api/purchases', async request => ({ purchases: await purchases.list(requireActor(request)) }));

  app.get('/api/catalog/customers', async request => ({
    customers: await listActiveCustomers(pool, requireActor(request), request.query.search, request.query.country),
  }));
  app.get('/api/catalog/suppliers', async request => ({
    suppliers: await listActiveSuppliers(pool, requireActor(request), request.query.search),
  }));

  app.get('/api/analytics/operations', async request => ({ analytics: await getOperationalAnalytics(pool, requireActor(request)) }));
  app.get('/api/analytics/operations/history', async request => ({ history: await getHistoricalAnalytics(pool, requireActor(request), request.query) }));
  app.get('/api/analytics/operations/history/export', async (request, reply) => {
    const evidence = await exportHistoricalAnalytics(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="historico-indicadores-operacionais.json"')
      .header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.get('/api/procurement/supplier-delivery', async request => ({
    report: await getSupplierDeliveryPerformance(pool, requireActor(request), request.query),
  }));
  app.get('/api/procurement/supplier-delivery/export', async (request, reply) => {
    const report = await exportSupplierDeliveryPerformance(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="desempenho-entregas-fornecedores.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/procurement/supplier-delivery/worklist', async request => listSupplierDeliveryWorklist(pool, requireActor(request), request.query));
  app.get('/api/procurement/supplier-delivery/worklist/export', async (request, reply) => {
    const report = await exportSupplierDeliveryWorklist(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-entregas-fornecedores.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/projects', async request => ({ projects: await listProjects(pool, requireActor(request), { q: request.query.q }) }));
  app.get('/api/projects/export', async (request, reply) => {
    const report = await exportProjectPortfolio(pool, requireActor(request), { q: request.query.q });
    return reply.header('Content-Disposition', 'attachment; filename="carteira-projetos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/projects/:id/financial-overview', async request => projectFinancialOverview(pool, requireActor(request), request.params.id, request.query));
  app.get('/api/projects/:id/financial-overview/indirect-postings', async (request, reply) => {
    const report = await readProjectIndirectPostingCoverage(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-contabil-custos-indiretos.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/projects/:id/financial-overview/export', async (request, reply) => {
    const evidence = await exportProjectFinancialOverview(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="execucao-financeira-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(evidence);
  });
  const projectBudgetPath = '/api/projects/:id/budget-revisions';
  app.get(projectBudgetPath, async request => listProjectBudgetRevisions(pool, requireActor(request), request.params.id, request.query));
  app.get(`${projectBudgetPath}/export`, async (request, reply) => {
    const report = await exportProjectBudgetRevisions(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="revisoes-orcamento-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(projectBudgetPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const revision = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-budget', action: 'request', id, payload },
      client => createProjectBudgetRevision(client, actor, id, payload));
    return reply.code(201).send({ revision });
  });
  app.post(`${projectBudgetPath}/:revisionId/review`, async request => {
    const actor = requireActor(request);
    const { id, revisionId } = request.params;
    const payload = bodyObject(request);
    const revision = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-budget', action: 'review', id, revisionId, payload },
      client => reviewProjectBudgetRevision(client, actor, id, revisionId, payload));
    return { revision };
  });
  app.get('/api/projects/milestone-deadlines', async request => listProjectMilestoneDeadlines(pool, requireActor(request), request.query));
  app.get('/api/projects/milestone-deadlines/export', async (request, reply) => {
    const report = await exportProjectMilestoneDeadlines(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-marcos-projetos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/projects/milestone-deadlines/projects', async request =>
    searchMilestoneDeadlineProjects(pool, requireActor(request), { q: request.query.q }));
  const contractPath = '/api/projects/:id/contract';
  app.get(contractPath, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => listProjectContracts(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.reviewAction === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get(`${contractPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProjectContract(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="contrato-e-medicoes-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(contractPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const contract = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-contract', id, payload },
      client => createProjectContract(client, actor, id, payload));
    return reply.code(201).send({ contract });
  });
  app.post(`${contractPath}/customer`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const contract = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-contract', action: 'link-customer', id, payload },
      client => linkProjectContractCustomer(client, actor, id, payload));
    return { contract };
  });
  app.post(`${contractPath}/measurements`, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const measurement = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-measurement', action: 'create', id, payload },
      client => createProjectMeasurement(client, actor, id, payload));
    return reply.code(201).send({ measurement });
  });
  app.get(`${contractPath}/measurements/:measurementId/export`, async (request, reply) => {
    const { id, measurementId } = request.params;
    const report = await exportProjectMeasurementDossier(pool, requireActor(request), id, measurementId, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-medicao-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(`${contractPath}/measurements/:measurementId/review`, async request => {
    const actor = requireActor(request);
    const { id, measurementId } = request.params;
    const payload = bodyObject(request);
    const measurement = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-measurement', action: 'review', id, measurementId, payload },
      client => reviewProjectMeasurement(client, actor, id, measurementId, payload));
    return { measurement };
  });
  const billingPath = '/api/projects/:id/billing';
  const fiscalQueuePath = '/api/projects/billing/fiscal-queue';
  const fiscalQueueFilters = ({ query }) => ({ period: query.period, customerStatus: query.customerStatus,
    fiscalReferenceStatus: query.fiscalReferenceStatus, fiscalReferenceFrom: query.fiscalReferenceFrom,
    fiscalReferenceTo: query.fiscalReferenceTo, projectId: query.projectId, billingId: query.billingId, reference: query.reference,
    reviewTiming: query.reviewTiming, minPendingReviewDays: query.minPendingReviewDays, cursor: query.cursor, limit: query.limit });
  app.get(fiscalQueuePath, async request => listProjectBillingFiscalQueue(pool, requireActor(request), fiscalQueueFilters(request)));
  app.get(`${fiscalQueuePath}/export`, async (request, reply) => {
    const report = await exportProjectBillingFiscalQueue(pool, requireActor(request), fiscalQueueFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="fila-fiscal-cobrancas-projetos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(billingPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listProjectBilling(client, actor, request.params.id, request.query), { consistentSnapshot: true });
  });
  app.get(`${billingPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProjectBilling(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="preparacoes-cobranca-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const billingReadiness = async request => {
    const actor = requireActor(request);
    const { id, billingId } = request.params;
    return transaction(pool, client => getProjectBillingReadiness(client, actor, id, billingId), { consistentSnapshot: true });
  };
  app.get(`${billingPath}/:billingId/readiness`, async (request, reply) => {
    const report = await billingReadiness(request);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${billingPath}/:billingId/readiness/export`, async (request, reply) => {
    const report = await billingReadiness(request);
    return reply.header('Content-Disposition', 'attachment; filename="prontidao-cobranca-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(`${billingPath}/:billingId/posting-preview`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, billingId } = request.params;
    const input = bodyObject(request);
    const report = await transaction(pool, client => previewProjectBillingPosting(client, actor, id, billingId, input),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const billingServiceEvidencePath = `${billingPath}/:billingId/service-evidence`;
  async function billingServiceEvidence(request) {
    const actor = requireActor(request);
    const { id, billingId } = request.params;
    return transaction(pool, client => inspectProjectBillingServiceEvidence(client, actor, id, billingId), { consistentSnapshot: true });
  }
  app.get(billingServiceEvidencePath, async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(await billingServiceEvidence(request)));
  app.get(`${billingServiceEvidencePath}/export`, async (request, reply) =>
    reply.header('Content-Disposition', 'attachment; filename="conferencia-servico-cobranca-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(await billingServiceEvidence(request)));
  const billingFiscalReferencePath = `${billingPath}/:billingId/fiscal-references`;
  const billingReferenceFilters = ({ query }) => ({ status: query.status, cursor: query.cursor, limit: query.limit });
  app.get(billingFiscalReferencePath, async request => {
    const { id, billingId } = request.params;
    return listProjectBillingFiscalReferences(pool, requireActor(request), id, billingId, billingReferenceFilters(request));
  });
  app.get(`${billingFiscalReferencePath}/export`, async (request, reply) => {
    const { id, billingId } = request.params;
    const report = await exportProjectBillingFiscalReferences(pool, requireActor(request), id, billingId, billingReferenceFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="historico-referencias-fiscais-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(billingFiscalReferencePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id, billingId } = request.params;
    const payload = bodyObject(request);
    const reference = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'project-billing-fiscal-reference', action: 'create', id, billingId, payload },
      client => createProjectBillingFiscalReference(client, actor, id, billingId, payload));
    return reply.code(201).send({ reference });
  });
  app.post(`${billingFiscalReferencePath}/:referenceId/review`, async request => {
    const actor = requireActor(request);
    const { id, billingId, referenceId } = request.params;
    const payload = bodyObject(request);
    const reference = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'project-billing-fiscal-reference', action: 'review', id, billingId, referenceId, payload },
      client => reviewProjectBillingFiscalReference(client, actor, id, billingId, referenceId, payload));
    return { reference };
  });
  app.post(billingPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const draft = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-billing', action: 'create', id, payload },
      client => createProjectBilling(client, actor, id, payload));
    return reply.code(201).send({ draft });
  });
  app.post(`${billingPath}/:billingId/review`, async request => {
    const actor = requireActor(request);
    const { id, billingId } = request.params;
    const payload = bodyObject(request);
    const draft = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-billing', action: 'review', id, billingId, payload },
      client => reviewProjectBilling(client, actor, id, billingId, payload));
    return { draft };
  });
  const indirectCostPath = '/api/projects/:id/indirect-costs';
  const indirectPostingPath = `${indirectCostPath}/:costId/postings`;
  app.get(indirectCostPath, async request => listProjectIndirectCosts(pool, requireActor(request), request.params.id, request.query));
  app.get(indirectPostingPath, async (request, reply) => {
    const { id, costId } = request.params;
    const report = await listProjectIndirectCostPostings(pool, requireActor(request), id, costId);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(indirectPostingPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id, costId } = request.params;
    const payload = bodyObject(request);
    const posting = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'project-indirect-cost-posting', action: 'create', id, costId, payload },
      client => createProjectIndirectCostPosting(client, actor, id, costId, payload));
    return reply.code(201).send({ posting });
  });
  app.post(`${indirectPostingPath}/:postingId/review`, async request => {
    const actor = requireActor(request);
    const { id, costId, postingId } = request.params;
    const payload = bodyObject(request);
    const posting = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'project-indirect-cost-posting', action: 'review', id, costId, postingId, payload },
      client => reviewProjectIndirectCostPosting(client, actor, id, costId, postingId, payload));
    return { posting };
  });
  app.post(`${indirectCostPath}/:costId/posting-preview`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, costId } = request.params;
    const input = bodyObject(request);
    const report = await transaction(pool, client => previewProjectIndirectCostPosting(client, actor, id, costId, input),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${indirectCostPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProjectIndirectCosts(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="custos-indiretos-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(indirectCostPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const cost = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-indirect-cost', action: 'create', id, payload },
      client => createProjectIndirectCost(client, actor, id, payload));
    return reply.code(201).send({ cost });
  });
  app.post(`${indirectCostPath}/:costId/review`, async request => {
    const actor = requireActor(request);
    const { id, costId } = request.params;
    const payload = bodyObject(request);
    const cost = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-indirect-cost', action: 'review', id, costId, payload },
      client => reviewProjectIndirectCost(client, actor, id, costId, payload));
    return { cost };
  });
  const laborCostPath = '/api/projects/:id/labor-costs';
  app.get(laborCostPath, async request => listProjectLaborCosts(pool, requireActor(request), request.params.id, request.query));
  app.get(`${laborCostPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProjectLaborCosts(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="apuracoes-mao-de-obra-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(laborCostPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const cost = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-labor-cost', action: 'create', id, payload },
      client => createProjectLaborCost(client, actor, id, payload));
    return reply.code(201).send({ cost });
  });
  app.post(`${laborCostPath}/:costId/review`, async request => {
    const actor = requireActor(request);
    const { id, costId } = request.params;
    const payload = bodyObject(request);
    const cost = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-labor-cost', action: 'review', id, costId, payload },
      client => reviewProjectLaborCost(client, actor, id, costId, payload));
    return { cost };
  });
  const staffingPath = '/api/projects/:id/staffing';
  app.get(staffingPath, async request => listProjectStaffing(pool, requireActor(request), request.params.id, request.query));
  app.get(`${staffingPath}/summary/export`, async (request, reply) => {
    const report = await exportProjectStaffingSummary(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="resumo-alocacoes-projeto.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${staffingPath}/candidates`, async request => listProjectStaffingCandidates(pool, requireActor(request), request.params.id, request.query));
  app.post(staffingPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const allocation = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-staffing', action: 'create', id, payload },
      client => createProjectStaffing(client, actor, id, payload));
    return reply.code(201).send({ allocation });
  });
  app.post(`${staffingPath}/:allocationId/release`, async request => {
    const actor = requireActor(request);
    const { id, allocationId } = request.params;
    const payload = bodyObject(request);
    const allocation = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-staffing', action: 'release', id, allocationId, payload },
      client => releaseProjectStaffing(client, actor, id, allocationId, payload));
    return { allocation };
  });
  app.post('/api/projects', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const project = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'projects', action: 'create', payload },
      client => createProject(client, actor, payload));
    return reply.code(201).send({ project });
  });
  for (const [segment, field, insert] of [['milestones', 'milestone', addProjectMilestone], ['time', 'entry', submitProjectTime]]) {
    app.post(`/api/projects/:id/${segment}`, async (request, reply) => {
      const actor = requireActor(request);
      const { id } = request.params;
      const payload = bodyObject(request);
      const item = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'projects', action: segment, id, payload },
        client => insert(client, actor, id, payload));
      return reply.code(201).send({ [field]: item });
    });
  }
  const acceptancePath = '/api/projects/:id/milestones/:milestoneId/acceptances';
  app.get(acceptancePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id, milestoneId } = request.params;
    if (request.query.reviewAction === '1') reply.header('Cache-Control', 'private, no-store');
    return transaction(pool, client => listMilestoneAcceptances(client, actor, id, milestoneId, request.query), { consistentSnapshot: true });
  });
  app.get(`${acceptancePath}/:acceptanceId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, milestoneId, acceptanceId } = request.params;
    const report = await transaction(pool, client => exportMilestoneAcceptanceDossier(client, actor, id, milestoneId, acceptanceId, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-aceite-marco.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(acceptancePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id, milestoneId } = request.params;
    const payload = bodyObject(request);
    const acceptance = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-milestone-acceptance', action: 'request', id, milestoneId, payload },
      client => requestMilestoneAcceptance(client, actor, id, milestoneId, payload));
    return reply.code(201).send({ acceptance });
  });
  app.post(`${acceptancePath}/:acceptanceId/review`, async request => {
    const actor = requireActor(request);
    const { id, milestoneId, acceptanceId } = request.params;
    const payload = bodyObject(request);
    const acceptance = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'project-milestone-acceptance', action: 'review', id, milestoneId, acceptanceId, payload },
      client => reviewMilestoneAcceptance(client, actor, id, milestoneId, acceptanceId, payload));
    return { acceptance };
  });
  app.post('/api/projects/:id/time/:timeId/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, timeId, action } = request.params;
    const { reason } = bodyObject(request);
    const entry = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'projects', id, timeId, action, reason },
      client => reviewProjectTime(client, actor, id, timeId, action, { reason }));
    return { entry };
  });

  app.get('/api/crm/opportunities', async request => readOpportunityRegistry(pool, requireActor(request), request.query));
  app.get('/api/crm/opportunities/export', async (request, reply) => {
    const report = await exportOpportunityRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="oportunidades-crm.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/opportunities/:id', async request => ({ opportunity: await getOpportunity(pool, requireActor(request), request.params.id) }));
  app.get('/api/crm/opportunities/:id/eligible-sales', async request => ({
    orders: await listEligibleSalesOrders(pool, requireActor(request), request.params.id),
  }));
  app.post('/api/crm/opportunities', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const opportunity = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'crm', action: 'create', payload },
      client => createOpportunity(client, actor, payload));
    return reply.code(201).send({ opportunity });
  });
  app.post('/api/crm/opportunities/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason, salesOrderId } = bodyObject(request);
    const opportunity = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'crm', id, action, reason, salesOrderId },
      client => actOnOpportunity(client, actor, id, action, { reason, salesOrderId }));
    return { opportunity };
  });

  for (const [collection, exportRegistry, filename] of [
    ['products', exportProductRegistry, 'cadastro-produtos.json'],
    ['partners', exportPartnerRegistry, 'metadados-parceiros.json'],
  ]) {
    app.get(`/api/catalog/${collection}/export`, async (request, reply) => {
      const report = await exportRegistry(pool, requireActor(request), request.query);
      return reply.header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('Cache-Control', 'private, no-store').send(report);
    });
  }
  for (const [collection, resource, list, create, revise, exportDossier, filename] of [
    ['partners', 'partner', listPartners, createPartner, revisePartner, exportPartnerDossier, 'dossie-parceiro.json'],
    ['products', 'product', listProducts, createProduct, reviseProduct, exportProductDossier, 'dossie-produto.json'],
  ]) {
    const base = `/api/catalog/${collection}`;
    app.get(base, async request => list(pool, requireActor(request), request.query.cursor ?? null, request.query));
    app.get(`${base}/:id/export`, async (request, reply) => {
      const dossier = await exportDossier(pool, requireActor(request), request.params.id, request.query);
      return reply.header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('Cache-Control', 'private, no-store').send(dossier);
    });
    app.post(base, async (request, reply) => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const result = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master', resource, payload },
        client => create(client, actor, payload));
      return reply.code(201).send({ [resource]: result });
    });
    app.post(`${base}/:id/revisions`, async request => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const { id } = request.params;
      const result = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master', resource, id, payload },
        client => revise(client, actor, id, payload));
      return { [resource]: result };
    });
  }

  for (const [collection, compareVersions, filename] of [
    ['products', compareProductVersions, 'comparacao-versoes-produto.json'],
    ['partners', comparePartnerVersions, 'comparacao-versoes-parceiro.json'],
  ]) {
    app.get(`/api/catalog/${collection}/:id/comparison`, async (request, reply) => {
      const report = await compareVersions(pool, requireActor(request), request.params.id, request.query);
      if (request.query.download === '1') reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return reply.header('Cache-Control', 'private, no-store').send(report);
    });
  }

  app.post('/api/catalog/imports/preview', async request => ({
    preview: await previewMasterImport(pool, requireActor(request), bodyObject(request)),
  }));
  const masterImportBatchPath = '/api/catalog/imports/batches';
  app.get(masterImportBatchPath, async request => listMasterImportBatches(pool, requireActor(request), request.query));
  app.get(`${masterImportBatchPath}/export`, async (request, reply) => {
    const report = await exportMasterImportRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-importacoes-cadastrais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id`, async request => ({
    batch: await getMasterImportBatch(pool, requireActor(request), request.params.id, {
      includeAudit: request.query.audit === 'true', originDiagnostics: request.query.originDiagnostics,
    }),
  }));
  app.get(`${masterImportBatchPath}/:id/export`, async (request, reply) => {
    const report = await exportMasterImportBatch(pool, requireActor(request), request.params.id, {
      includeAudit: request.query.audit === 'true', originDiagnostics: request.query.originDiagnostics,
    });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-importacao-cadastral.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareMasterImportBatch(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-importacao-cadastral.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id/cutover`, async (request, reply) => {
    const actor = requireActor(request);
    const { download } = request.query;
    const report = await transaction(pool, client => readMasterImportCutover(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (download === '1') reply.header('Content-Disposition', 'attachment; filename="ocorrencias-corte-cadastral.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id/cutover-comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareMasterImportCutovers(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-cortes-cadastrais.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id/quality-comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareMasterImportQuality(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="qualidade-lotes-cadastrais.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/:id/source-count`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readMasterImportSourceCount(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="contagens-origem-cadastral.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${masterImportBatchPath}/source-count`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readMasterImportGroupSourceCount(client, actor, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="contagens-origem-consolidadas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(`${masterImportBatchPath}/source-manifest`, { bodyLimit: 128 * 1024 }, async (request, reply) => {
    const actor = requireActor(request);
    const selection = bodyObject(request);
    const report = await transaction(pool, client => readMasterImportSourceManifest(client, actor, selection), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const manifestEvidencePath = `${masterImportBatchPath}/source-manifest/evidence`;
  app.get(manifestEvidencePath, async (request, reply) => {
    const registry = await listMasterImportManifestEvidence(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="registro-manifestos-legado.json"');
    return reply.header('Cache-Control', 'private, no-store').send(registry);
  });
  app.post(manifestEvidencePath, { bodyLimit: 128 * 1024 }, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const payloadHash = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
    const evidence = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master-import-manifest-evidence', payloadHash },
      client => createMasterImportManifestEvidence(client, actor, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.get(`${manifestEvidencePath}/:id`, async (request, reply) => {
    const evidence = await getMasterImportManifestEvidence(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="evidencia-manifesto-legado.json"');
    return reply.header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.post(`${manifestEvidencePath}/:id/review`, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const evidence = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master-import-manifest-review', id, payload },
      client => reviewMasterImportManifestEvidence(client, actor, id, payload));
    return reply.header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.post(`${masterImportBatchPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const batch = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master-import-reconciliation', id, payload },
      client => reviewMasterImportBatch(client, actor, id, payload));
    return { batch };
  });
  app.post('/api/catalog/imports', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const imported = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'master.import', payload },
      client => applyMasterImport(client, actor, payload));
    return reply.code(201).send({ imported });
  });

  app.get('/api/stock', async request => ({ positions: await listStock(pool, requireActor(request), { includeLotStock: true }) }));

  app.get('/api/inventory/counts', async request => listInventoryCountPage(pool, requireActor(request), request.query));
  app.get('/api/inventory/counts/export', async (request, reply) => {
    const report = await exportInventoryCounts(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="contagens-ciclicas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments', async request => listInventoryAdjustmentReview(pool, requireActor(request), request.query));
  app.get('/api/stock/inventory-adjustments/export', async (request, reply) => {
    const report = await exportInventoryAdjustmentReview(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="ajustes-inventario.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/export', async (request, reply) => {
    const report = await exportInventoryAdjustmentDossier(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-ajuste-inventario.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/stock/inventory-adjustments/:id/valuation-preview', async (request, reply) => {
    const actor = requireActor(request);
    const report = await previewInventoryAdjustmentValuation(pool, actor, request.params.id, bodyObject(request));
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/posting-preview', async (request, reply) => {
    const report = await previewInventoryAdjustmentPosting(pool, requireActor(request), request.params.id);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/posting-evidence', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool,
      client => inspectInventoryAdjustmentPostingEvidence(client, actor, request.params.id), { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="prontidao-documental-ajuste.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/valuation-readiness', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool,
      client => inspectInventoryAdjustmentValuationReadiness(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="prontidao-integracao-valoracao.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/accounting-cycle', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool,
      client => inspectInventoryAdjustmentAccountingCycle(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="ciclo-contabil-ajuste.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/stock/inventory-adjustments/:id/official-valuation', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const valuation = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-official-valuation', id, payload },
      client => recordInventoryAdjustmentOfficialValuation(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(valuation);
  });
  app.post('/api/stock/inventory-adjustments/:id/post', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const report = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-posting', id, payload },
      client => postRecordedInventoryAdjustment(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/stock/inventory-adjustments/:id/reverse-posting', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const report = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-posting-reversal', id, payload },
      client => reverseInventoryAdjustmentPosting(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/:id/cost-sources', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool,
      client => readInventoryAdjustmentCostSources(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="referencias-custo-ajuste.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/inventory-adjustments/posting-drafts', async (request, reply) => {
    const actor = requireActor(request);
    const report = request.query.validity === '1'
      ? await transaction(pool, client => listInventoryPostingDrafts(client, actor, request.query), { consistentSnapshot: true })
      : await listInventoryPostingDrafts(pool, actor, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="fila-minutas-inventario.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const postingEvidenceRecordsPath = '/api/stock/inventory-adjustments/:id/posting-evidence/records';
  app.get(postingEvidenceRecordsPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const report = request.query.validity === '1'
      ? await transaction(pool, client => listInventoryAdjustmentPostingEvidenceRecords(client, actor, id, request.query),
        { consistentSnapshot: true })
      : await listInventoryAdjustmentPostingEvidenceRecords(pool, actor, id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="historico-documental-ajuste.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(postingEvidenceRecordsPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const record = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-posting-evidence', id, payload },
      client => recordInventoryAdjustmentPostingEvidence(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(record);
  });
  app.get(`${postingEvidenceRecordsPath}/comparison`, async (request, reply) => {
    const report = await compareInventoryPostingDraftRecords(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-historica-minutas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${postingEvidenceRecordsPath}/:recordId`, async (request, reply) => {
    const { id, recordId } = request.params;
    const record = await readInventoryAdjustmentPostingEvidenceRecord(pool, requireActor(request), id, recordId);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="registro-documental-ajuste.json"');
    return reply.header('Cache-Control', 'private, no-store').send(record);
  });
  app.post(`${postingEvidenceRecordsPath}/:recordId/review`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, recordId } = request.params;
    const payload = bodyObject(request);
    const record = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-posting-evidence-review', id, recordId, payload },
      client => reviewInventoryAdjustmentPostingEvidence(client, actor, id, recordId, payload), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(record);
  });
  app.get(`${postingEvidenceRecordsPath}/:recordId/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, recordId } = request.params;
    const report = await transaction(pool,
      client => compareInventoryAdjustmentPostingEvidenceRecord(client, actor, id, recordId, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-documental-ajuste.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const adjustmentBasisPath = '/api/stock/inventory-adjustments/:id/valuation-bases';
  app.get(adjustmentBasisPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listInventoryAdjustmentValuationBases(client, actor, request.params.id),
      { consistentSnapshot: true });
  });
  app.get(`${adjustmentBasisPath}/:basisId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, basisId } = request.params;
    const report = await transaction(pool, client => exportInventoryAdjustmentValuationBasis(client, actor, id, basisId),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-base-valoracao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(adjustmentBasisPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const basis = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-basis', action: 'create', id, payload },
      client => createInventoryAdjustmentValuationBasis(client, actor, id, payload));
    return reply.code(201).send({ basis });
  });
  app.post(`${adjustmentBasisPath}/:basisId/review`, async request => {
    const actor = requireActor(request);
    const { id, basisId } = request.params;
    const payload = bodyObject(request);
    const basis = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-basis', action: 'review', id, basisId, payload },
      client => reviewInventoryAdjustmentValuationBasis(client, actor, id, basisId, payload));
    return { basis };
  });
  app.post(`${adjustmentBasisPath}/:basisId/withdrawals`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, basisId } = request.params;
    const payload = bodyObject(request);
    const withdrawal = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-basis-withdrawal', action: 'create', id, basisId, payload },
      client => createInventoryAdjustmentBasisWithdrawal(client, actor, id, basisId, payload));
    return reply.code(201).send({ withdrawal });
  });
  app.post(`${adjustmentBasisPath}/:basisId/withdrawals/:withdrawalId/review`, async request => {
    const actor = requireActor(request);
    const { id, basisId, withdrawalId } = request.params;
    const payload = bodyObject(request);
    const withdrawal = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-basis-withdrawal', action: 'review', id, basisId, withdrawalId, payload },
      client => reviewInventoryAdjustmentBasisWithdrawal(client, actor, id, basisId, withdrawalId, payload));
    return { withdrawal };
  });
  const reconciliationQueuePath = '/api/stock/inventory-adjustments/valuation-reconciliations';
  const reconciliationFilters = ({ query }) => ({ status: query.status, sku: query.sku,
    currency: query.currency, direction: query.direction, comparison: query.comparison, mismatch: query.mismatch, trace: query.trace,
    reference: query.reference, createdFrom: query.createdFrom, createdTo: query.createdTo, asOf: query.asOf, reviewAsOf: query.reviewAsOf,
    reviewAgeBand: query.reviewAgeBand, reviewedFrom: query.reviewedFrom, reviewedTo: query.reviewedTo,
    minVarianceMinor: query.minVarianceMinor, maxVarianceMinor: query.maxVarianceMinor,
    cursor: query.cursor, limit: query.limit });
  app.get(reconciliationQueuePath, async request =>
    listInventoryAdjustmentValuationReconciliationQueue(pool, requireActor(request), reconciliationFilters(request)));
  app.get(`${reconciliationQueuePath}/export`, async (request, reply) => {
    const report = await exportInventoryAdjustmentValuationReconciliationQueue(pool, requireActor(request), reconciliationFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="fila-conferencias-valoracao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const adjustmentReconciliationPath = '/api/stock/inventory-adjustments/:id/valuation-reconciliations';
  app.get(adjustmentReconciliationPath, async (request, reply) => {
    const report = await listInventoryAdjustmentValuationReconciliations(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') {
      return reply.header('Content-Disposition', 'attachment; filename="conferencias-valoracao-contagem.json"')
        .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
    }
    return report;
  });
  app.get(`${adjustmentReconciliationPath}/:reconciliationId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, reconciliationId } = request.params;
    const report = await transaction(pool, client => getInventoryAdjustmentValuationReconciliationDossier(client, actor, id, reconciliationId, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-conferencia-valoracao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(adjustmentReconciliationPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const reconciliation = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-valuation-reconciliation', action: 'create', id, payload },
      client => createInventoryAdjustmentValuationReconciliation(client, actor, id, payload));
    return reply.code(201).send({ reconciliation });
  });
  app.post(`${adjustmentReconciliationPath}/:reconciliationId/review`, async request => {
    const actor = requireActor(request);
    const { id, reconciliationId } = request.params;
    const payload = bodyObject(request);
    const reconciliation = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'inventory-adjustment-valuation-reconciliation', action: 'review', id, reconciliationId, payload },
      client => reviewInventoryAdjustmentValuationReconciliation(client, actor, id, reconciliationId, payload));
    return { reconciliation };
  });
  const adjustmentRulePath = '/api/stock/inventory-adjustment-rules';
  app.get(adjustmentRulePath, async request => {
    const { direction, status } = request.query;
    return listInventoryAdjustmentPostingRules(pool, requireActor(request), { direction, status });
  });
  app.post(adjustmentRulePath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-rule', action: 'create', payload },
      client => createInventoryAdjustmentPostingRule(client, actor, payload));
    return reply.code(201).send({ rule });
  });
  app.post(`${adjustmentRulePath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory-adjustment-rule', action: 'review', id, payload },
      client => reviewInventoryAdjustmentPostingRule(client, actor, id, payload));
    return { rule };
  });
  app.post('/api/inventory/counts', async (request, reply) => {
    const actor = requireActor(request);
    const { sku } = bodyObject(request);
    const count = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory', action: 'open', sku },
      client => openInventoryCount(client, actor, { sku }));
    return reply.code(201).send({ count });
  });
  app.post('/api/inventory/counts/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { quantity, reason } = bodyObject(request);
    const count = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'inventory', id, action, quantity, reason },
      client => applyInventoryCountAction(client, actor, id, action, { quantity, reason }));
    return { count };
  });

  app.get('/api/treasury/forecast', async request => ({
    forecast: await getCashForecast(pool, requireActor(request), request.query),
  }));
  app.get('/api/treasury/forecast/export', async (request, reply) => {
    const report = await exportCashForecast(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="previsao-carteira.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });

  app.get('/api/sales', async request => ({ orders: await sales.list(requireActor(request)) }));
  app.get('/api/sales/returns-review', async request => listSalesReturnsReview(pool, requireActor(request), request.query));
  app.get('/api/sales/returns-review/export', async (request, reply) => {
    const report = await exportSalesReturnsReview(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="conferencia-devolucoes-reembolsos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const invoiceRefundWorklistPath = '/api/sales/invoice-refund-worklist';
  app.get(invoiceRefundWorklistPath, async request =>
    listSalesInvoiceRefundWorklist(pool, requireActor(request), request.query));
  app.get(`${invoiceRefundWorklistPath}/export`, async (request, reply) => {
    const report = await exportSalesInvoiceRefundWorklist(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-reembolsos-faturas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const returnsInvoicePath = '/api/sales/:id/returns-review/invoices/:invoiceId';
  const invoiceReturnsDossier = async request => {
    const actor = requireActor(request);
    const { id, invoiceId } = request.params;
    return transaction(pool, client => getSalesInvoiceReturnsDossier(client, actor, id, invoiceId, request.query),
      { consistentSnapshot: true });
  };
  app.get(returnsInvoicePath, async (request, reply) => {
    const report = await invoiceReturnsDossier(request);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${returnsInvoicePath}/export`, async (request, reply) => {
    const report = await invoiceReturnsDossier(request);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-devolucoes-fatura.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/sales/:id', async request => ({ order: await sales.get(requireActor(request), purchaseId(request)) }));
  app.get('/api/sales/:id/timeline/export', async (request, reply) => {
    const order = await sales.get(requireActor(request), purchaseId(request));
    return reply.header('Content-Disposition', 'attachment; filename="historico-venda.json"')
      .header('Cache-Control', 'private, no-store').send(exportSalesTimeline(order));
  });
  app.get('/api/sales/:id/settlements/:kind/:settlementId/export', async (request, reply) => {
    const order = await sales.get(requireActor(request), purchaseId(request));
    const report = exportSalesSettlement(order, request.params.kind, request.params.settlementId);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-financeiro-venda.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/sales/:id/invoices/:invoiceId/export', async (request, reply) => {
    const actor = requireActor(request);
    const order = await sales.get(actor, purchaseId(request));
    const report = exportSalesInvoiceDossier(order, request.params.invoiceId, { refundReadiness: request.query.refundReadiness, actor });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-fatura-comercial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/sales/:id/invoices/:invoiceId/ledger', async (request, reply) => {
    const actor = requireActor(request);
    requireInvoiceLedgerReader(actor);
    const report = await transaction(pool, async client => {
      const order = await sales.get(actor, purchaseId(request), client);
      return inspectSalesInvoiceLedger(client, actor, order, request.params.invoiceId, request.query);
    }, { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="conferencia-contabil-fatura.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/sales/:id/invoices/:invoiceId/bank-coverage', async (request, reply) => {
    const actor = requireActor(request);
    requireInvoiceBankCoverageReader(actor);
    const report = await transaction(pool, async client => {
      const order = await sales.get(actor, purchaseId(request), client);
      return inspectSalesInvoiceBankCoverage(client, actor, order, request.params.invoiceId, request.query);
    }, { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="conferencia-bancaria-fatura.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/sales', async (request, reply) => {
    const order = await sales.mutate({ actor: requireActor(request), action: 'create', payload: bodyObject(request), key: idempotencyKey(request) });
    return reply.code(201).send({ order });
  });
  app.post('/api/sales/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { action } = request.params;
    if (!salesActions.has(action)) fail(404, 'Ação de venda não encontrada.', 'ACTION_NOT_FOUND');
    return { order: await sales.mutate({ actor, id: purchaseId(request), action, payload: bodyObject(request), key: idempotencyKey(request) }) };
  });

  app.post('/api/fiscal/nfe/preview', { bodyLimit: 1024 * 1024 }, async request => {
    const actor = requireActor(request);
    if (!['accounts', 'controller'].includes(actor.role)) fail(403, 'Perfil sem acesso à prévia fiscal.', 'FISCAL_ACCESS_DENIED');
    return { preview: parseNfePreview(bodyObject(request).xml) };
  });

  app.get('/api/fiscal/nfe/incoming', async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(await listIncomingNfePage(pool, requireActor(request), request.query)));
  app.get('/api/fiscal/nfe/incoming/export', async (request, reply) => {
    const report = await exportIncomingNfeRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="registro-pre-entradas-nfe.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/purchase-coverage', async (request, reply) => {
    const { purchaseId, asOf } = request.query;
    const report = await readIncomingNfeCoverage(pool, requireActor(request), purchaseId, { asOf });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-pre-entradas-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/internal-test-coverage', async (request, reply) => {
    const report = await readIncomingNfeInternalTestCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-ensaios-internos-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/internal-test-trail', async (request, reply) => {
    const report = await listBranchIncomingNfeInternalTests(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="trilha-ensaios-nfe-filial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/internal-test-validity', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readIncomingNfeInternalTestValidityPage(client, actor, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="vigencia-ensaios-nfe-filial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id', async request => ({
    document: await getIncomingNfe(pool, requireActor(request), request.params.id),
  }));
  app.get('/api/fiscal/nfe/incoming/:id/export', async (request, reply) => {
    const report = await exportIncomingNfe(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-pre-entrada-nfe.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/comparison', async (request, reply) => {
    const report = await compareIncomingNfeWithCurrentPurchase(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-pre-entrada-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/homologation-readiness', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readIncomingNfeHomologationReadiness(client, actor, request.params.id),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="prontidao-ensaio-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/homologation-dossier', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readIncomingNfeHomologationDossier(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="dossie-ensaio-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/internal-tests', async (request, reply) => {
    const report = await listIncomingNfeInternalTests(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="ensaios-internos-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/internal-tests/validity', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readIncomingNfeInternalTestValidity(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="vigencia-ensaio-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/nfe/incoming/:id/internal-tests/comparison', async (request, reply) => {
    const report = await compareIncomingNfeInternalTests(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-ensaios-nfe.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/fiscal/nfe/incoming/:id/internal-tests', { bodyLimit: 4096 }, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const record = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'fiscal.incoming-internal-test', id, payload },
      client => recordIncomingNfeInternalTest(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(record);
  });
  app.post('/api/fiscal/nfe/incoming/:id/internal-tests/:testId/review', { bodyLimit: 4096 }, async (request, reply) => {
    const actor = requireActor(request);
    const { id, testId } = request.params;
    const payload = bodyObject(request);
    const result = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'fiscal.incoming-internal-test-review', id, testId, payload },
      client => reviewIncomingNfeInternalTest(client, actor, id, testId, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(result);
  });
  app.post('/api/fiscal/nfe/incoming', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const actor = requireActor(request);
    const { purchaseId, issuerCnpj, recipientCnpj, xml } = bodyObject(request);
    if (typeof xml !== 'string') fail(400, 'Envie o XML como texto.', 'INVALID_NFE_XML');
    // Compare upload retries without retaining the raw fiscal document in the request ledger.
    const xmlHash = createHash('sha256').update(xml, 'utf8').digest('hex');
    const document = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'fiscal.incoming', purchaseId, issuerCnpj, recipientCnpj, xmlHash },
      client => registerIncomingNfe(client, actor, { purchaseId, issuerCnpj, recipientCnpj, xml }));
    return reply.code(201).send({ document });
  });

  app.get('/api/accounting/ledger', async request => listLedger(pool, requireActor(request), request.query));
  app.get('/api/accounting/ledger/export', async (request, reply) => {
    const report = await exportLedger(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="razao-contabil.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/trial-balance', async request => listPeriodBalances(pool, requireActor(request), request.query));
  app.get('/api/accounting/trial-balance/export', async (request, reply) => {
    const report = await exportPeriodBalances(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="balancete-por-conta.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/result-closing-preview', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => previewResultClosing(client, actor, request.query), { consistentSnapshot: true });
  });
  const closingProposalsPath = '/api/accounting/result-closing-proposals';
  app.get(closingProposalsPath, async request => listResultClosingProposals(pool, requireActor(request), request.query));
  app.get(`${closingProposalsPath}/export`, async (request, reply) => {
    const report = await exportResultClosingProposals(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="propostas-encerramento-resultado.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${closingProposalsPath}/:id/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareResultClosingProposal(client, actor, request.params.id), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-proposta-encerramento.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${closingProposalsPath}/:id/posting-audit`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => auditResultClosingPosting(client, actor, request.params.id), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-encerramento-razao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const closingMovementsPath = `${closingProposalsPath}/:id/later-movements`;
  const closingMovements = request => {
    const actor = requireActor(request);
    return transaction(pool, client => reviewResultClosingLaterMovements(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
  };
  app.get(closingMovementsPath, closingMovements);
  app.get(`${closingMovementsPath}/export`, async (request, reply) => {
    const report = await closingMovements(request);
    const { impact, cursor, limit } = request.query;
    return reply.header('Content-Disposition', 'attachment; filename="movimentos-apos-encerramento.json"')
      .header('Cache-Control', 'private, no-store')
      .send({ schemaVersion: 1, filters: { impact: impact ?? null, ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit: Number(limit) }) }, ...report });
  });
  app.post(closingProposalsPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'result-closing-proposal', action: 'create', payload },
      client => createResultClosingProposal(client, actor, payload), { consistentSnapshot: true });
    return reply.code(201).send({ proposal });
  });
  app.post(`${closingProposalsPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'result-closing-proposal', action: 'review', id, payload },
      client => reviewResultClosingProposal(client, actor, id, payload), { consistentSnapshot: true });
    return { proposal };
  });
  app.post(`${closingProposalsPath}/:id/post`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const posting = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'result-closing-proposal', action: 'post', id, payload },
      client => postResultClosingProposal(client, actor, id, payload));
    return { posting };
  });
  app.post(`${closingProposalsPath}/:id/reverse`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const reversal = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'result-closing-proposal', action: 'reverse', id, payload },
      client => reverseResultClosingPosting(client, actor, id, payload));
    return { reversal };
  });
  app.get('/api/accounting/trial-balance/by-type', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => summarizePeriodBalancesByType(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/accounting/trial-balance/by-type/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportPeriodBalancesByType(client, actor, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="balancete-por-tipo.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const incomeStatementPath = '/api/accounting/monthly-income-statement';
  app.get(incomeStatementPath, async (request, reply) => {
    const report = await readMonthlyIncomeStatement(pool, requireActor(request), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${incomeStatementPath}/export`, async (request, reply) => {
    const report = await readMonthlyIncomeStatement(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="resultado-contabil-mensal.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${incomeStatementPath}/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareMonthlyIncomeStatements(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-resultados-mensais.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/accumulated-income-statement', async (request, reply) => {
    const report = await readAccumulatedIncomeStatement(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="resultado-contabil-acumulado.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const financialPositionPath = '/api/accounting/financial-position';
  app.get(financialPositionPath, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readPeriodFinancialPosition(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${financialPositionPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readPeriodFinancialPosition(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="posicao-patrimonial-interna.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${financialPositionPath}/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareFinancialPositions(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-posicao-patrimonial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${financialPositionPath}/series`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readFinancialPositionSeries(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="serie-posicao-patrimonial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/equity-movements', async (request, reply) => {
    const report = await readEquityMovements(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="mutacoes-patrimonio-liquido.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/asset-account-movements', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readAssetAccountMovements(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="movimentos-contas-ativo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/liability-account-movements', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readLiabilityAccountMovements(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="movimentos-contas-passivo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/cash-movements', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readCashMovements(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="movimentos-caixa.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/cash-movements/comparison', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareCashMovements(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-movimentos-caixa.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/cash-movements/entries', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => listCashMovementEntries(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="partidas-caixa.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/cash-movements/series', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readCashMovementSeries(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="serie-movimentos-caixa.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/trial-balance/comparison', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => comparePeriodBalances(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/accounting/trial-balance/comparison/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportPeriodBalanceComparison(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-balancetes.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const ledgerReconciliationFilters = ({ query: {
    period, occurredFrom, occurredTo, status, module, documentId, sourceEntryId, account, currency, mismatchField, offset,
  } }) => ({ period, occurredFrom, occurredTo, status, module, documentId, sourceEntryId, account, currency, mismatchField, offset });
  app.get('/api/accounting/reconciliation', async request =>
    reconcileLedger(pool, requireActor(request), ledgerReconciliationFilters(request)));
  app.get('/api/accounting/reconciliation/export', async (request, reply) => {
    const report = await exportLedgerReconciliation(pool, requireActor(request), ledgerReconciliationFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="conciliacao-razao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/accounts', async request => listAccounts(pool, requireActor(request), request.query));
  const salesRevenueRulesPath = '/api/accounting/sales-revenue-rules';
  const purchasePaymentRulesPath = '/api/accounting/purchase-payment-rules';
  app.get(`${purchasePaymentRulesPath}/diagnosis`, async (request, reply) => {
    const report = await diagnosePurchasePaymentRules(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="diagnostico-pagamentos-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(purchasePaymentRulesPath, async (request, reply) => {
    const report = await listPurchasePaymentRules(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="regras-pagamento-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(purchasePaymentRulesPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'purchase-payment-rules', action: 'create', payload }, client => createPurchasePaymentRule(client, actor, payload));
    return reply.code(201).send({ rule });
  });
  app.post(`${purchasePaymentRulesPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const { id } = request.params;
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'purchase-payment-rules', action: 'review', id, payload }, client => reviewPurchasePaymentRule(client, actor, id, payload));
    return { rule };
  });
  app.get('/api/accounting/purchases/:orderId/payment-rule-applications', async (request, reply) => {
    const report = await reportPurchasePaymentRuleApplications(pool, requireActor(request), request.params.orderId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="trilha-pagamentos-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/purchases/:orderId/payment-simulation', async (request, reply) => {
    const report = await simulatePurchasePayment(pool, requireActor(request), request.params.orderId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="simulacao-pagamento-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/sales/:orderId/rule-applications', async (request, reply) => {
    const report = await reportSalesRuleApplications(pool, requireActor(request), request.params.orderId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="aplicacao-regras-vendas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${salesRevenueRulesPath}/historical-returns`, async (request, reply) => {
    const report = await diagnoseHistoricalSalesReturns(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="contas-devolucoes-faturas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${salesRevenueRulesPath}/diagnosis`, async (request, reply) => {
    const report = await diagnoseSalesRevenueRules(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="diagnostico-regras-vendas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${salesRevenueRulesPath}/:id/simulation`, async (request, reply) => {
    const report = await simulateSalesRevenueRule(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="simulacao-regra-vendas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(salesRevenueRulesPath, async (request, reply) => {
    const report = await listSalesRevenueRules(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="regras-receita-vendas.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(salesRevenueRulesPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'sales-revenue-rules', action: 'create', payload },
      client => createSalesRevenueRule(client, actor, payload));
    return reply.code(201).send({ rule });
  });
  app.post(`${salesRevenueRulesPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const { id } = request.params;
    const rule = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'sales-revenue-rules', action: 'review', id, payload },
      client => reviewSalesRevenueRule(client, actor, id, payload));
    return { rule };
  });
  app.get('/api/accounting/accounts/export', async (request, reply) => {
    const report = await exportChartAccounts(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="plano-de-contas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/accounts/:code/history', async request => {
    const actor = requireActor(request);
    const { beforeVersion } = request.query;
    const limit = beforeVersion === undefined ? null : /^[1-9]\d*$/.test(beforeVersion) ? Number(beforeVersion) : NaN;
    return listAccountHistory(pool, actor, request.params.code, { beforeVersion: limit });
  });
  app.get('/api/accounting/accounts/:code/sales-rule-usage', async (request, reply) => {
    const report = await readAccountSalesRuleUsage(pool, requireActor(request), request.params.code);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="uso-conta-regras-venda.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/accounting/accounts', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const account = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'chart', action: 'create', payload },
      client => createAccount(client, actor, payload));
    return reply.code(201).send({ account });
  });
  app.post('/api/accounting/accounts/:code/revisions', async request => {
    const actor = requireActor(request);
    const { code } = request.params;
    const payload = bodyObject(request);
    const account = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'chart', action: 'revise', code, payload },
      client => reviseAccount(client, actor, code, payload));
    return { account };
  });

  app.get('/api/manufacturing/boms', async request => listBillOfMaterialsPage(pool, requireActor(request), request.query));
  app.get('/api/manufacturing/boms/export', async (request, reply) => {
    const report = await exportBillOfMaterialsRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="estruturas-materiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/manufacturing/boms', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const bill = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'manufacturing', action: 'draft', payload },
      client => createBillOfMaterials(client, actor, payload));
    return reply.code(201).send({ bill });
  });
  app.post('/api/manufacturing/boms/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason } = bodyObject(request);
    const bill = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'manufacturing', id, action, reason },
      client => actOnBillOfMaterials(client, actor, id, action, { reason }));
    return { bill };
  });

  app.get('/api/production/orders', async request => listProductionOrderPage(pool, requireActor(request), request.query));
  app.get('/api/production/orders/export', async (request, reply) => {
    const report = await exportProductionOrderRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="ordens-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/production/orders/:id/yield', async (request, reply) => {
    const report = await readProductionOrderYield(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="rendimento-ordem-producao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/production/orders/:id/reports/:reportId/export', async (request, reply) => {
    const report = await exportProductionReportDossier(pool, requireActor(request), request.params.id, request.params.reportId, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-apontamento-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/production/orders/:id/input-cost-preview', async request => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    return transaction(pool, client => previewProductionInputCost(client, actor, request.params.id, scenario), { consistentSnapshot: true });
  });
  app.post('/api/production/orders/:id/input-cost-preview/export', async (request, reply) => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    const report = await transaction(pool, client => exportProductionInputCostPreview(client, actor, request.params.id, scenario),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="previa-custo-insumos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/production/lots', async request => ({
    lot: await findProductionLot(pool, requireActor(request), { sku: request.query.sku, lotCode: request.query.lotCode }),
  }));
  app.get('/api/production/lots/export', async (request, reply) => {
    const actor = requireActor(request);
    const dossier = await transaction(pool, client => exportProductionLotDossier(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-lote-producao.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.post('/api/production/orders', async (request, reply) => {
    const actor = requireActor(request);
    const { sku, quantity } = bodyObject(request);
    const order = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'production', action: 'create', sku, quantity },
      client => createProductionOrder(client, actor, { sku, quantity }));
    return reply.code(201).send({ order });
  });
  app.post('/api/production/orders/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason, reference, quantity, reportId, lotCode, inputLots } = bodyObject(request);
    const payload = ['report', 'loss'].includes(action) ? { reason, reference, quantity }
      : ['reverse-loss', 'reverse-output'].includes(action) ? { reason, reportId } : { reason };
    if (lotCode !== undefined) payload.lotCode = lotCode;
    if (inputLots !== undefined) payload.inputLots = inputLots;
    const order = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'production', id, action, ...payload },
      client => actOnProductionOrder(client, actor, id, action, payload));
    return { order };
  });

  app.get('/api/quality/inspectable-orders', async request => ({ orders: await listInspectableOrders(pool, requireActor(request)) }));
  const inspectionFilters = ({ query }) => ({ productionOrderId: query.productionOrderId, result: query.result,
    inspectionId: query.inspectionId, specification: query.specification, sampleCoverage: query.sampleCoverage,
    minExcessDefects: query.minExcessDefects,
    minDefectRateBps: query.minDefectRateBps, maxDefectRateBps: query.maxDefectRateBps,
    sku: query.sku, treatmentStatus: query.treatmentStatus, treatmentOwnerId: query.treatmentOwnerId,
    inspectedFrom: query.inspectedFrom, inspectedTo: query.inspectedTo, pendingDays: query.pendingDays, asOf: query.asOf,
    resolvedFrom: query.resolvedFrom, resolvedTo: query.resolvedTo, minResolutionHours: query.minResolutionHours,
    maxResolutionHours: query.maxResolutionHours,
    targetResolutionHours: query.targetResolutionHours, resolutionTargetStatus: query.resolutionTargetStatus,
    assignedDays: query.assignedDays, assignedFrom: query.assignedFrom, assignedTo: query.assignedTo, assignmentScope: query.assignmentScope,
    limit: query.limit, cursor: query.cursor });
  app.get('/api/quality/inspections', async request => listInspectionPage(pool, requireActor(request), inspectionFilters(request)));
  app.get('/api/quality/inspections/export', async (request, reply) => {
    const report = await exportQualityInspections(pool, requireActor(request), inspectionFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="inspecoes-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/quality/inspections/specification-usage', async (request, reply) => {
    const report = await readInspectionSpecificationUsage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="uso-especificacoes-inspecoes.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/quality/inspections/:id', async request => ({
    inspection: await getInspection(pool, requireActor(request), request.params.id, request.query),
  }));
  app.get('/api/quality/inspections/:id/treatment-evidence', async (request, reply) => {
    const report = await verifyCorrectiveTreatment(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="evidencia-tratamento-corretivo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/quality/inspections/:id/specification-comparison', async (request, reply) => {
    const report = await compareInspectionSpecification(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-especificacao-inspecao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/quality/inspections/:id/export', async (request, reply) => {
    const inspection = await getInspection(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-inspecao-producao.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, inspection });
  });
  app.post('/api/quality/inspections', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const inspection = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'quality', action: 'inspect', payload },
      client => recordInspection(client, actor, payload));
    return reply.code(201).send({ inspection });
  });
  app.post('/api/quality/inspections/preview', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const preview = await transaction(pool, client => previewInspection(client, actor, payload));
    return reply.header('Cache-Control', 'private, no-store').send(preview);
  });
  app.post('/api/quality/inspections/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const inspection = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'quality', id, action, payload }, async client => {
      if (action === 'resolve') return resolveCorrectiveTreatment(client, actor, { inspectionId: id, resolution: payload.resolution });
      if (action !== 'assign') fail(404, 'Ação de qualidade não encontrada.', 'QUALITY_ACTION_NOT_FOUND');
      if (actor.role !== 'quality_manager') fail(403, 'Perfil sem permissão para atribuir ações corretivas.', 'QUALITY_ACCESS_DENIED');
      const owner = personaById.get(payload.ownerId);
      if (!owner || owner.companyId !== actor.companyId || owner.branchId !== actor.branchId || !['quality_manager', 'quality_operator'].includes(owner.role)) {
        fail(400, 'Selecione um responsável de qualidade da filial.', 'INVALID_QUALITY_OWNER');
      }
      return assignCorrectiveTreatment(client, actor, { inspectionId: id, ownerId: owner.id, actionPlan: payload.actionPlan });
    });
    return { inspection };
  });

  const maintenanceAssetFilters = ({ query }) => ({ cursor: query.cursor, q: query.q });
  app.get('/api/maintenance/assets', async request => listAssets(pool, requireActor(request), maintenanceAssetFilters(request)));
  app.get('/api/maintenance/assets/export', async (request, reply) => {
    const result = await exportMaintenanceAssets(pool, requireActor(request), maintenanceAssetFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="ativos-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(result);
  });
  app.post('/api/maintenance/assets', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const asset = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'maintenance.asset', payload },
      client => createAsset(client, actor, payload));
    return reply.code(201).send({ asset });
  });
  app.get('/api/maintenance/orders', async request => listWorkOrders(pool, requireActor(request), request.query));
  app.get('/api/maintenance/downtime', async (request, reply) => {
    const report = await listMaintenanceDowntime(pool, requireActor(request), request.query);
    reply.header('Cache-Control', 'private, no-store');
    if (request.query.download === '1') {
      return reply.header('Content-Disposition', 'attachment; filename="indisponibilidade-manutencao.json"')
        .send({ schemaVersion: 1, ...report });
    }
    return report;
  });
  app.get('/api/maintenance/orders/export', async (request, reply) => {
    const report = await exportMaintenanceOrders(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="ordens-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/orders/worklist', async request => listMaintenanceWorkOrderWorklist(pool, requireActor(request), request.query));
  app.get('/api/maintenance/orders/worklist/export', async (request, reply) => {
    const report = await exportMaintenanceWorkOrderWorklist(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-ordens-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/orders/:id', async (request, reply) => {
    const order = await getWorkOrder(pool, requireActor(request), request.params.id, request.query);
    if (request.query.orderActions === '1') reply.header('Cache-Control', 'private, no-store');
    return { order };
  });
  app.get('/api/maintenance/orders/:id/export', async (request, reply) => {
    const report = await exportMaintenanceWorkOrder(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-ordem-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/maintenance/orders', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const order = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'maintenance.order', action: 'create', payload },
      client => createWorkOrder(client, actor, payload));
    return reply.code(201).send({ order });
  });
  app.post('/api/maintenance/orders/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const order = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'maintenance.order', id, action, payload },
      client => applyWorkOrderAction(client, actor, id, action, payload));
    return { order };
  });
  const materialReceiptPath = '/api/planning/materials/purchase-receipts';
  app.get(materialReceiptPath, async (request, reply) => {
    const report = await listMaterialPurchaseReceipts(pool, requireActor(request), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${materialReceiptPath}/export`, async (request, reply) => {
    const report = await listMaterialPurchaseReceipts(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="recebimentos-de-materiais.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
  });
  app.post('/api/planning/materials', async request => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    return transaction(pool, async client => ({ plan: await calculateMaterialPlan(client, actor, scenario) }), { consistentSnapshot: true });
  });
  app.post('/api/planning/materials/export', async (request, reply) => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    const report = await transaction(pool, client => exportMaterialPlan(client, actor, scenario), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="planejamento-materiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/materials/compare', async (request, reply) => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    const report = await transaction(pool, client => compareMaterialPlans(client, actor, scenario), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/materials/select', async (request, reply) => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    const report = await transaction(pool, client => selectMaterialPolicyCandidate(client, actor, scenario), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/materials/generate', async (request, reply) => {
    const actor = requireActor(request);
    const scenario = bodyObject(request);
    const report = await transaction(pool, client => generateMaterialPolicyCandidates(client, actor, scenario), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/periods', async request => ({
    periods: await listPeriods(pool, requireActor(request), request.query),
  }));
  app.get('/api/accounting/periods/export', async (request, reply) => {
    const report = await exportAccountingPeriods(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="periodos-contabeis.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/result-closing-readiness', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => inspectCompanyResultClosing(client, actor, { period: request.query.period }), { consistentSnapshot: true });
  });
  app.get('/api/accounting/result-closing-readiness/export', async (request, reply) => {
    const actor = requireActor(request);
    const period = request.query.period;
    const report = await transaction(pool, client => exportCompanyResultClosingReadiness(client, actor, { period }), { consistentSnapshot: true });
    return reply.header('Content-Disposition', `attachment; filename="encerramento-resultado-${report.period}.json"`)
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/period-closing-readiness', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => inspectCompanyPeriodClosing(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/accounting/period-closing-readiness/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportCompanyPeriodClosing(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', `attachment; filename="prontidao-fechamento-${report.period}.json"`)
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/period-closing-readiness/comparison', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareCompanyPeriodClosing(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="comparacao-fechamento.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const branchClosingReconciliation = '/api/accounting/period-closing-readiness/branches/:branchId/reconciliation';
  const loadBranchClosingReconciliation = request => {
    const actor = requireActor(request);
    return transaction(pool, client => inspectBranchClosingReconciliation(client, actor,
      { ...request.query, branchId: request.params.branchId }), { consistentSnapshot: true });
  };
  app.get(branchClosingReconciliation, async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(await loadBranchClosingReconciliation(request)));
  app.get(`${branchClosingReconciliation}/export`, async (request, reply) => {
    const report = await loadBranchClosingReconciliation(request);
    return reply.header('Content-Disposition', `attachment; filename="conciliacao-fechamento-${report.period}.json"`)
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
  });
  app.post('/api/accounting/periods/:period/actions/:action', async request => {
    const actor = requireActor(request);
    const { period, action } = request.params;
    const { reason } = bodyObject(request);
    const updated = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'accounting', period, action, reason },
      async client => {
        const readiness = action === 'close'
          ? await inspectCompanyResultClosing(client, actor, { period, lockBranches: true }) : null;
        const result = await changePeriod(client, actor, { period, action, reason });
        if (action === 'close') {
          // The period row remains locked until the check and the closing commit together.
          const { rows: branches } = await client.query('SELECT id FROM erp_branch WHERE company_id = $1 ORDER BY id', [actor.companyId]);
          let ledgerBalanced = true;
          for (const branch of branches) {
            const reconciliation = await reconcileLedger(client, { ...actor, branchId: branch.id }, { period });
            if (!reconciliation.balanced) {
              ledgerBalanced = false;
              break;
            }
          }
          requirePeriodClosingChecks({ ledgerBalanced, resultClosingReady: readiness.ready });
        }
        return result;
      });
    return { period: updated };
  });

  app.get('/api/purchases/:id', async request => ({ purchase: await purchases.get(requireActor(request), purchaseId(request)) }));
  app.get('/api/purchases/:id/timeline/export', async (request, reply) => {
    const purchase = await purchases.get(requireActor(request), purchaseId(request));
    return reply.header('Content-Disposition', 'attachment; filename="historico-compra.json"')
      .header('Cache-Control', 'private, no-store').send(exportPurchaseTimeline(purchase, request.query));
  });
  app.get('/api/purchases/:id/payments/export', async (request, reply) => {
    const purchase = await purchases.get(requireActor(request), purchaseId(request));
    const report = exportPurchasePaymentDossier(purchase, request.query.paymentId);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-pagamento-compra.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/purchases/:id/invoices/payment-coverage', async (request, reply) => {
    const purchase = await purchases.get(requireActor(request), purchaseId(request));
    const report = readPurchaseInvoicePaymentCoverage(purchase, request.query.invoiceId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-pagamentos-nota-compra.json"');
    return reply.header('Cache-Control', 'private, no-store')
      .send(report);
  });
  app.get('/api/purchases/:id/invoices/release-readiness', async (request, reply) => {
    const actor = requireActor(request);
    const purchase = await purchases.get(actor, purchaseId(request));
    const report = readPurchaseInvoiceReleaseReadiness(purchase, request.query.invoiceId, request.query, actor);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-liberacao-nota-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/purchases/:id/invoices/bank-coverage', async (request, reply) => {
    const actor = requireActor(request);
    requirePurchaseInvoiceBankReader(actor);
    const report = await transaction(pool, async client => {
      const purchase = await purchases.get(actor, purchaseId(request), client);
      return inspectPurchaseInvoiceBankCoverage(client, actor, purchase, request.query.invoiceId, request.query);
    }, { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="conferencia-bancaria-nota-compra.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/purchases/:id/invoices/export', async (request, reply) => {
    const purchase = await purchases.get(requireActor(request), purchaseId(request));
    const report = exportPurchaseInvoiceDossier(purchase, request.query.invoiceId);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-nota-compra.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/purchases/:id/receipt-review', async request =>
    summarizePurchaseReceipts(await purchases.get(requireActor(request), purchaseId(request)), request.query));
  app.get('/api/purchases/:id/receipt-review/export', async (request, reply) => {
    const purchase = await purchases.get(requireActor(request), purchaseId(request));
    return reply.header('Content-Disposition', 'attachment; filename="conferencia-recebimentos-compra.json"')
      .header('Cache-Control', 'private, no-store').send(exportPurchaseReceiptReview(purchase, request.query));
  });

  app.post('/api/purchases', async (request, reply) => {
    const actor = requireActor(request);
    const purchase = await purchases.mutate({ actor, action: 'create', payload: bodyObject(request), key: idempotencyKey(request) });
    return reply.code(201).send({ purchase });
  });

  app.post('/api/purchases/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { action } = request.params;
    if (!actions.has(action)) fail(404, 'Ação não encontrada.', 'ACTION_NOT_FOUND');
    const purchase = await purchases.mutate({ actor, id: purchaseId(request), action, payload: bodyObject(request), key: idempotencyKey(request) });
    return { purchase };
  });

  app.get('/api/localization', async request => {
    requireActor(request);
    return { capabilities: CAPABILITIES, brazil: { cnpjValidation: true, fiscalIssuance: false, taxCalculation: false }, mode: 'demo' };
  });

  app.post('/api/localization/cnpj/validate', async request => {
    requireActor(request);
    return { valid: isValidBrazilianCnpj(bodyObject(request).cnpj) };
  });

  app.post('/api/localization/nif/validate', async request => {
    requireActor(request);
    const { nif } = bodyObject(request);
    const valid = isValidPortugueseNif(nif);
    return { valid, normalized: valid ? normalizePortugueseNif(nif) : null, verification: 'structural' };
  });

  app.post('/api/localization/simulations', async (request, reply) => {
    const actor = requireActor(request);
    const { country, baseMinor } = bodyObject(request);
    if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || !Number.isSafeInteger(baseMinor) || baseMinor < 0) {
      fail(400, 'Informe o país e um valor em unidades monetárias mínimas.', 'INVALID_SIMULATION');
    }
    try {
      return await localization.execute({ country, jurisdictions: [country], operation: 'domesticGoodsPurchase',
        regime: 'standard', capability: 'taxDetermination', taxDate: new Date().toISOString().slice(0, 10),
        environment: 'sandbox', entityId: actor.companyId }, { baseMinor });
    } catch (error) {
      if (error.name !== 'LocalizationError') throw error;
      return reply.code(422).send({ error: error.message, code: error.code });
    }
  });

  registerEnterpriseRoutes(app, pool, { requireActor, bodyObject, idempotencyKey });
  registerFinancialPilotRoutes(app, pool, { requireActor, bodyObject, idempotencyKey });
  registerMigrationPilotRoutes(app, pool, { requireActor, bodyObject, idempotencyKey, calculateMaterialPlan, purchases, sales });
  registerReviewRoutes(app, pool, { requireActor, bodyObject, idempotencyKey });
  return app;
}
