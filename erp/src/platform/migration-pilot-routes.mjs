import { actOnOpeningStockBatch, createOpeningStockBatch, exportOpeningStockBatches, listOpeningStockBatches, previewOpeningStock } from '../opening-stock/index.mjs';
import { fail } from './errors.mjs';
import { compareOpeningStockReconciliation, createOpeningStockReconciliation, exportOpeningStockReconciliationQueue, exportOpeningStockReconciliations, listOpeningStockReconciliations,
  readOpeningStockCoverage, readOpeningStockCurrentEvidence, reviewOpeningStockReconciliation } from '../opening-stock/reconciliation.mjs';
import { actOnOpeningBalance, createOpeningBalance, exportOpeningBalanceDossier, exportOpeningBalances,
  listCorrectedOpeningSources, listOpeningBalancePage, readOpeningBalanceCoverage, reconcileOpeningBalance } from '../accounting-opening/index.mjs';
import { compareAccessReview, compareAccessReviewCuts, createAccessReview, decideAccessReview, exportAccessReview, exportAccessReviewRegistry, listAccessGrants, listAccessReviews,
  readAccessReviewCoverage, readAccessReviewFollowUp, recordAccessRemovalEvidence, verifyAccessRemovalEvidence } from '../access-review/index.mjs';
import { actOnContact, createContact, exportContactRegistry, getContact, listContacts } from '../crm/contacts.mjs';
import { actOnQuotation, convertQuotationToSale, createQuotation, exportQuotationRegistry, exportQuotationRevisionDossier, getQuotation,
  listQuotations, listQuotationsForSale, readQuotationSaleReadiness } from '../crm/quotations.mjs';
import { actOnServiceTicket, createServiceTicket, exportServiceSlaQueue, exportServiceTicketHistory, exportServiceTicketRegistry, getServiceTicket, listEligibleServiceSales,
  listServiceSlaQueue, listServiceTickets, readServiceSlaCycles } from '../crm/service.mjs';
import { acknowledgeServiceEscalation, createServiceEscalation, exportServiceEscalationQueue, exportServiceTicketDossier, listServiceEscalationQueue, listServiceEscalations,
  summarizeServiceEscalationQueue } from '../crm/service-escalations.mjs';
import { getCustomerPortal, getCustomerPortalGrant, getCustomerPortalOrder, setCustomerPortalGrant } from '../crm/customer-portal.mjs';
import { createServiceLevelPolicy, exportServiceLevelPolicies, listServiceLevelPolicies } from '../crm/service-levels.mjs';
import { exportStockMovements, listStockMovements } from '../inventory/movements.mjs';
import { createPurchaseQuarantine, createPurchaseQuarantineSample, exportPurchaseQuarantineRegistry, exportPurchaseQuarantineSampleDossier,
  listPurchaseQuarantineCandidates, listPurchaseQuarantineSamples,
  listPurchaseQuarantineSuppliers, listPurchaseQuarantines, releasePurchaseQuarantine, reviewPurchaseQuarantineSample } from '../inventory/purchase-quarantine.mjs';
import { exportPurchaseQuarantineSamplingReport, listPurchaseQuarantineSamplingReport } from '../inventory/purchase-quarantine-sampling-report.mjs';
import { createSupplierCorrectiveAction, exportSupplierCorrectiveActions, getSupplierCorrectiveActionDossier, listSupplierCorrectiveActions, reviewSupplierCorrectiveAction,
  treatSupplierCorrectiveAction } from '../inventory/supplier-corrective-actions.mjs';
import { exportSupplierCorrectiveActionSummary, listSupplierCorrectiveActionSummary } from '../inventory/supplier-corrective-action-summary.mjs';
import { createCustodyIssue, createCustodyRelease, exportCustodyIssues, exportCustodyReleases, listCustodyIssues, listCustodyReleases, reviewCustodyIssue, reviewCustodyRelease } from '../inventory/custody-release.mjs';
import { createCustodyIssueReversal, exportCustodyIssueReversalDossier, exportCustodyIssueReversals, listCustodyIssueReversals,
  reviewCustodyIssueReversal } from '../inventory/custody-issue-reversal.mjs';
import { createStockSerialIssue, createStockSerialReturn, exportStockSerialDossier, exportStockSerialIssues, exportStockSerialReturns, exportStockSerials, listStockSerialIssues, listStockSerialReturns, listStockSerials,
  registerStockSerial, retireStockSerial, reviewStockSerialIssue, reviewStockSerialReturn } from '../inventory/serials.mjs';
import { cancelDispatchPacking, createDispatchPacking, exportDispatchPacking, listDispatchPacking } from '../sales/dispatch-packing.mjs';
import { createShipmentPackage, exportShipmentDossier, exportShipmentPackages, listShipmentPackages, readShipmentBillingCoverage } from '../sales/packaging.mjs';
import { assignStockLocation, createStockLocation, exportStockLocationCoverage, exportStockLocationHistory, listStockCountLocationReview, listStockLocationCoverage,
  exportStockLocationRegistry, listStockLocationHistory, listStockLocations } from '../inventory/locations.mjs';
import { actOnStockTransfer, createStockTransfer, exportStockTransfer, exportStockTransfers, listStockTransfers,
  exportTransferredLotCustody, listTransferredLotCustody } from '../inventory/transfers.mjs';
import { exportTransferredLotTrace, getTransferredLotTrace } from '../inventory/transferred-lot-trace.mjs';
import { exportCustodyReconciliation, listCustodyReconciliation } from '../inventory/custody-reconciliation.mjs';
import { buildCrossBorderPreflight, listCrossBorderSources } from '../localization/cross-border.mjs';
import { compareCrossBorderEvidence, createCrossBorderEvidence, exportCrossBorderEvidence, exportCrossBorderEvidenceRegistry,
  getCrossBorderEvidence, listCrossBorderEvidence, reviewCrossBorderEvidence } from '../localization/cross-border-evidence.mjs';
import { actOnManufacturingRouting, createManufacturingRouting, exportManufacturingRoutings, listManufacturingRoutings } from '../manufacturing/routings.mjs';
import { actOnRouteStep, exportRouteExecution, exportRouteExecutionWorklist, getRouteExecution, listRouteExecutionWorklist, recordRouteExecution } from '../production/route-execution.mjs';
import { actOnProductionLotQuality, actOnProductionLotStock, exportProductionLotReversalEvidence, exportProductionLotStockQueue, getProductionLotQuality, getProductionLotReversalEvidence, getProductionLotStock,
  listProductionLotStockQueue, recordProductionLotExpiry } from '../production/lot-stock.mjs';
import { applyMaintenancePlanAction, createMaintenancePlan, exportMaintenancePlan, exportMaintenancePlanCoverage, exportMaintenancePlanDeadlines, exportMaintenancePlans,
  getMaintenancePlan, getMaintenancePlanCoverage, listMaintenancePlanDeadlines, listMaintenancePlans } from '../maintenance/plans.mjs';
import { actOnMaintenancePart, exportMaintenanceParts, listMaintenanceParts, reserveMaintenancePart } from '../maintenance/parts.mjs';
import { getMaintenancePartCostEvidence, getMaintenancePartMovementTrace, getMaintenanceReleaseEvidence,
  getMaintenanceReservationEvidence } from '../maintenance/part-cost-evidence.mjs';
import { createMaintenancePartCostBasis, exportMaintenancePartCostBasisQueue, listMaintenancePartCostBasis, listMaintenancePartCostBasisQueue,
  reviewMaintenancePartCostBasis } from '../maintenance/part-cost-basis.mjs';
import { getMaintenancePartPostingPreview } from '../maintenance/part-posting-preview.mjs';
import { compareMaintenancePartValuationScenario, createMaintenancePartPostingDraft, exportMaintenancePartPostingDraftQueue, exportMaintenancePartPostingReadiness, listMaintenancePartPostingDraftQueue,
  createMaintenancePartValuationDeclaration, listMaintenancePartPostingDrafts, listMaintenancePartValuationDeclarations,
  reviewMaintenancePartPostingDraft, reviewMaintenancePartValuationDeclaration } from '../maintenance/part-posting-drafts.mjs';
import { createMaintenancePartAccountMapping, exportMaintenancePartAccountMappings, listMaintenancePartAccountMappings, reviewMaintenancePartAccountMapping } from '../maintenance/part-account-mapping.mjs';
import { createMaintenancePartReversal, exportMaintenancePartReversals, listMaintenancePartReversals, reviewMaintenancePartReversal } from '../maintenance/part-reversals.mjs';
import { exportMaintenanceAssetLinks, listEligibleFixedAssets, listMaintenanceAssetLinks, requestMaintenanceAssetLink,
  reviewMaintenanceAssetLink } from '../maintenance/asset-links.mjs';
import { applyPayrollAction, createPayrollCategory, createPayrollInput, exportPayrollCategories, exportPayrollInput, exportPayrollMonthSummary,
  getPayrollInput, listPayrollAssignments, listPayrollCategories, listPayrollInputs, listPayrollReadiness, previewPayrollMonth } from '../payroll/index.mjs';
import { compareMaterialPolicy, exportMaterialPolicies, exportMaterialPolicyComparison, exportMaterialPolicyRevision,
  listMaterialPolicies, saveMaterialPolicy } from '../planning/policies.mjs';
import { simulateManufacturingCapacity } from '../planning/capacity.mjs';
import { backtestDemandForecast, compareDemandForecastBacktests, exportDemandForecast, exportDemandForecastBacktest,
  previewDemandForecast } from '../planning/demand-forecast.mjs';
import { cancelProductionSlot, createProductionResource, exportProductionCalendar, exportProductionResources, exportProductionSchedule, exportProductionWeeklyCalendar, listProductionCalendar, listProductionResources, listProductionSchedule,
  listProductionWeeklyCalendar, scheduleProductionStep, setProductionCalendarDay, setProductionCalendarWeekday,
  simulateProductionSchedule, suggestProductionSlot } from '../planning/resource-schedule.mjs';
import { compareReplenishmentReplacement, convertPurchaseSuggestion, convertReplenishmentSuggestion, createReplenishmentProposal, createSelectedReplenishmentProposal,
  exportReplenishmentProposals, exportReplenishmentPurchaseProposals, listReplenishmentProposals, listReplenishmentPurchaseProposals,
  getReplenishmentReplacementChain, getReplenishmentSelectionReviewBatch, previewPurchaseSuggestion, recheckSelectedReplenishmentProposal, replaceSelectedReplenishmentProposal,
  previewReplenishmentSuggestion, reviewReplenishmentProposal } from '../planning/proposals.mjs';
import { actOnQualitySpecification, createQualitySpecification, exportQualitySpecifications, listQualitySpecifications,
  readQualitySpecificationDossier } from '../quality/specifications.mjs';
import { actOnTransportLoad, createTransportLoad, exportTransportLoadRegistry, getTransportLoad, listEligibleTransportLoadRecords, listTransportLoads } from '../transport/loads.mjs';
import { compareFreightEstimates, createFreightEstimate, exportFreightEstimates, listFreightEstimates, reviewFreightEstimate } from '../transport/freight.mjs';
import { actOnFreightContract, createFreightContract, exportFreightContracts, listFreightContracts, readFreightContractCoverage } from '../transport/freight-contracts.mjs';
import { buildTransportFiscalLoadPacket, listTransportFiscalLoads } from '../transport-fiscal/load-packets.mjs';
import { compareTransportFiscalPreview, createTransportFiscalPreview, exportTransportFiscalPreviewDossier, exportTransportFiscalPreviews, getTransportFiscalPreview,
  listTransportFiscalSources, readTransportFiscalPreviews, reviewTransportFiscalPreview } from '../transport-fiscal/index.mjs';
import { idempotentMutation, transaction } from './store.mjs';

export function registerMigrationPilotRoutes(app, pool, { requireActor, bodyObject, idempotencyKey, calculateMaterialPlan, purchases, sales }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }
  const quarantinePath = '/api/quality/purchase-quarantine';
  const correctivePath = '/api/quality/supplier-corrective-actions';
  app.get(`${correctivePath}/summary`, async request => listSupplierCorrectiveActionSummary(pool, requireActor(request), request.query));
  app.get(`${correctivePath}/summary/export`, async (request, reply) => {
    const { csv, truncated } = await exportSupplierCorrectiveActionSummary(pool, requireActor(request), request.query);
    return reply.type('text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="acoes-corretivas-por-fornecedor.csv"')
      .header('X-ERP-Export-Truncated', String(truncated))
      .header('Cache-Control', 'private, no-store')
      .send(csv);
  });
  app.get(correctivePath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listSupplierCorrectiveActions(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get(`${correctivePath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportSupplierCorrectiveActions(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="fila-acoes-corretivas-fornecedores.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${correctivePath}/:id/dossier`, async (request, reply) => {
    const actor = requireActor(request);
    const dossier = await transaction(pool, client => getSupplierCorrectiveActionDossier(client, actor, request.params.id), { consistentSnapshot: true });
    reply.header('Cache-Control', 'private, no-store');
    if (request.query.download === '1') reply.header('Content-Disposition', `attachment; filename="dossie-acao-corretiva-${dossier.action.id}.json"`);
    return { dossier };
  });
  app.post(correctivePath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const action = await mutate(request, actor, { module: 'supplier-corrective-action', operation: 'create', payload },
      client => createSupplierCorrectiveAction(client, actor, payload));
    return reply.code(201).send({ action });
  });
  for (const [operation, execute] of [['treat', treatSupplierCorrectiveAction], ['review', reviewSupplierCorrectiveAction]]) {
    app.post(`${correctivePath}/:id/${operation}`, async request => {
      const actor = requireActor(request);
      const { id } = request.params;
      const payload = bodyObject(request);
      const action = await mutate(request, actor, { module: 'supplier-corrective-action', operation, id, payload },
        client => execute(client, actor, id, payload));
      return { action };
    });
  }
  app.get(quarantinePath, async request => listPurchaseQuarantines(pool, requireActor(request), request.query.purchaseId, request.query));
  app.get(`${quarantinePath}/export`, async (request, reply) => {
    const report = await exportPurchaseQuarantineRegistry(pool, requireActor(request), request.query.purchaseId, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="retencoes-compras.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${quarantinePath}/candidates`, async request => listPurchaseQuarantineCandidates(pool, requireActor(request)));
  app.get(`${quarantinePath}/suppliers`, async request => listPurchaseQuarantineSuppliers(pool, requireActor(request)));
  app.get(`${quarantinePath}/sampling-report`, async request => listPurchaseQuarantineSamplingReport(pool, requireActor(request), request.query));
  app.get(`${quarantinePath}/sampling-report/export`, async (request, reply) => {
    const report = await exportPurchaseQuarantineSamplingReport(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="amostragem-quarentena-compras.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(quarantinePath, async (request, reply) => {
    const actor = requireActor(request);
    const { purchaseId, ...payload } = bodyObject(request);
    const hold = await mutate(request, actor, { module: 'purchase-quarantine', action: 'create', purchaseId, payload },
      client => createPurchaseQuarantine(client, actor, purchaseId, payload));
    return reply.code(201).send({ hold });
  });
  app.post(`${quarantinePath}/:purchaseId/:holdId/release`, async request => {
    const actor = requireActor(request);
    const { purchaseId, holdId } = request.params;
    const payload = bodyObject(request);
    const hold = await mutate(request, actor, { module: 'purchase-quarantine', action: 'release', purchaseId, holdId, payload },
      client => releasePurchaseQuarantine(client, actor, purchaseId, holdId, payload));
    return { hold };
  });
  const samplesPath = `${quarantinePath}/:purchaseId/:holdId/samples`;
  app.get(samplesPath, async request => {
    const { purchaseId, holdId } = request.params;
    return listPurchaseQuarantineSamples(pool, requireActor(request), purchaseId, holdId, request.query);
  });
  app.get(`${samplesPath}/:sampleId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { purchaseId, holdId, sampleId } = request.params;
    const report = await transaction(pool, client => exportPurchaseQuarantineSampleDossier(client, actor, purchaseId, holdId, sampleId, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-amostra-retencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(samplesPath, async (request, reply) => {
    const actor = requireActor(request);
    const { purchaseId, holdId } = request.params;
    const payload = bodyObject(request);
    const sample = await mutate(request, actor, { module: 'purchase-quarantine-sampling', action: 'create', purchaseId, holdId, payload },
      client => createPurchaseQuarantineSample(client, actor, purchaseId, holdId, payload));
    return reply.code(201).send({ sample });
  });
  app.post(`${samplesPath}/:sampleId/review`, async request => {
    const actor = requireActor(request);
    const { purchaseId, holdId, sampleId } = request.params;
    const payload = bodyObject(request);
    const sample = await mutate(request, actor, { module: 'purchase-quarantine-sampling', action: 'review', purchaseId, holdId, sampleId, payload },
      client => reviewPurchaseQuarantineSample(client, actor, purchaseId, holdId, sampleId, payload));
    return { sample };
  });
  const dispatchPackingPath = '/api/sales/:saleId/dispatch-packing';
  app.get(dispatchPackingPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listDispatchPacking(client, actor, request.params.saleId, request.query), { consistentSnapshot: true });
  });
  app.get(`${dispatchPackingPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportDispatchPacking(client, actor, request.params.saleId, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="conferencias-embalagem-expedicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(dispatchPackingPath, async (request, reply) => {
    const actor = requireActor(request);
    const { saleId } = request.params;
    const payload = bodyObject(request);
    const plan = await mutate(request, actor, { module: 'dispatch-packing', action: 'create', saleId, payload },
      client => createDispatchPacking(client, actor, saleId, payload));
    return reply.code(201).send({ plan });
  });
  app.post(`${dispatchPackingPath}/:planId/cancel`, async request => {
    const actor = requireActor(request);
    const { saleId, planId } = request.params;
    const payload = bodyObject(request);
    const plan = await mutate(request, actor, { module: 'dispatch-packing', action: 'cancel', saleId, planId, payload },
      client => cancelDispatchPacking(client, actor, saleId, planId, payload));
    return { plan };
  });
  const shipmentPath = '/api/sales/:saleId/shipments/:shipmentId';
  app.get(`${shipmentPath}/billing-coverage`, async (request, reply) => {
    const actor = requireActor(request);
    const { saleId, shipmentId } = request.params;
    const report = await readShipmentBillingCoverage(pool, actor, saleId, shipmentId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-faturamento-expedicao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${shipmentPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { saleId, shipmentId } = request.params;
    const report = await transaction(pool, client => exportShipmentDossier(client, actor, saleId, shipmentId), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-expedicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const packagingPath = `${shipmentPath}/packages`;
  app.get(packagingPath, async request => {
    const actor = requireActor(request);
    const { saleId, shipmentId } = request.params;
    return transaction(pool, client => listShipmentPackages(client, actor, saleId, shipmentId, request.query), { consistentSnapshot: true });
  });
  app.get(`${packagingPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { saleId, shipmentId } = request.params;
    const report = await transaction(pool, client => exportShipmentPackages(client, actor, saleId, shipmentId, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="embalagens-expedicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(packagingPath, async (request, reply) => {
    const actor = requireActor(request);
    const { saleId, shipmentId } = request.params;
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'shipment-package', saleId, shipmentId, payload },
      client => createShipmentPackage(client, actor, saleId, shipmentId, payload));
    return reply.code(201).send({ package: record });
  });

  app.get('/api/customer-portal', async (request, reply) => {
    const report = await getCustomerPortal(pool, requireActor(request, { customerPortal: true }), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/customer-portal/orders/:id', async (request, reply) => {
    const order = await getCustomerPortalOrder(pool, requireActor(request, { customerPortal: true }), request.params.id);
    return reply.header('Cache-Control', 'private, no-store').send({ order });
  });
  app.get('/api/localization/cross-border/sources', async request => listCrossBorderSources(pool, requireActor(request)));
  app.post('/api/localization/cross-border/preflight', async request => ({
    preflight: await buildCrossBorderPreflight(pool, requireActor(request), bodyObject(request)),
  }));
  app.get('/api/localization/cross-border/evidence', async request => listCrossBorderEvidence(pool, requireActor(request), request.query));
  app.get('/api/localization/cross-border/evidence/export', async (request, reply) => {
    const report = await exportCrossBorderEvidenceRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-evidencias-brasil-portugal.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/localization/cross-border/evidence/:id', async request => ({
    record: await getCrossBorderEvidence(pool, requireActor(request), request.params.id, request.query),
  }));
  app.get('/api/localization/cross-border/evidence/:id/export', async request => exportCrossBorderEvidence(
    pool, requireActor(request), request.params.id, request.query,
  ));
  app.get('/api/localization/cross-border/evidence/:id/comparison', async (request, reply) => {
    const actor = requireActor(request);
    const details = request.query.details === '1';
    const report = await transaction(pool, client => compareCrossBorderEvidence(client, actor, request.params.id,
      { details, asOf: request.query.asOf, reviewActions: request.query.reviewActions }),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-evidencia-brasil-portugal.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/localization/cross-border/evidence', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'cross-border-evidence', action: 'create', payload },
      client => createCrossBorderEvidence(client, actor, payload));
    return reply.code(201).send({ record });
  });
  app.post('/api/localization/cross-border/evidence/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'cross-border-evidence', action: 'review', id, payload },
      client => reviewCrossBorderEvidence(client, actor, id, payload));
    return { record };
  });
  app.get('/api/stock/production-lots', async request => ({
    lot: await getProductionLotStock(pool, requireActor(request), { sku: request.query.sku, lotCode: request.query.lotCode }),
  }));
  app.get('/api/stock/production-lots/queue', async request => listProductionLotStockQueue(pool, requireActor(request), request.query));
  app.get('/api/stock/production-lots/queue/export', async (request, reply) => {
    const report = await exportProductionLotStockQueue(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-saldos-lotes-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/production-lots/reversal-evidence', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => getProductionLotReversalEvidence(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/stock/production-lots/reversal-evidence/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProductionLotReversalEvidence(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="evidencia-estorno-lote.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/stock/production-lots/expiry', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const lot = await mutate(request, actor, { module: 'production-lot-expiry', payload },
      client => recordProductionLotExpiry(client, actor, payload));
    return { lot };
  });
  const stockTransferPath = '/api/stock/transfers';
  app.get(stockTransferPath, async request => listStockTransfers(pool, requireActor(request), request.query));
  app.get(`${stockTransferPath}/export`, async (request, reply) => {
    const report = await exportStockTransfers(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="transferencias-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${stockTransferPath}/:id/export`, async (request, reply) => {
    const report = await exportStockTransfer(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-transferencia-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/transferred-lots', async request => listTransferredLotCustody(pool, requireActor(request), request.query));
  app.get('/api/stock/transferred-lots/export', async (request, reply) => {
    const report = await exportTransferredLotCustody(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="lotes-em-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/transferred-lots/trace', async request => getTransferredLotTrace(pool, requireActor(request), request.query));
  app.get('/api/stock/transferred-lots/trace/export', async (request, reply) => {
    const report = await exportTransferredLotTrace(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="rastreabilidade-lote-transferido.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/transferred-lots/reconciliation', async request => listCustodyReconciliation(pool, requireActor(request), request.query));
  app.get('/api/stock/transferred-lots/reconciliation/export', async (request, reply) => {
    const report = await exportCustodyReconciliation(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="conciliacao-lotes-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const custodyReleasePath = '/api/stock/transferred-lots/releases';
  app.get(custodyReleasePath, async request => listCustodyReleases(pool, requireActor(request), { status: request.query.status }));
  app.get(`${custodyReleasePath}/export`, async (request, reply) => {
    const report = await exportCustodyReleases(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="liberacoes-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(custodyReleasePath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const release = await mutate(request, actor, { module: 'custody-release', action: 'create', payload },
      client => createCustodyRelease(client, actor, payload));
    return reply.code(201).send({ release });
  });
  app.post(`${custodyReleasePath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const release = await mutate(request, actor, { module: 'custody-release', action: 'review', id, payload },
      client => reviewCustodyRelease(client, actor, id, payload));
    return { release };
  });
  const custodyIssuePath = '/api/stock/transferred-lots/issues';
  app.get(custodyIssuePath, async request => listCustodyIssues(pool, requireActor(request), { status: request.query.status }));
  app.get(`${custodyIssuePath}/export`, async (request, reply) => {
    const report = await exportCustodyIssues(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="baixas-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(custodyIssuePath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const issue = await mutate(request, actor, { module: 'custody-issue', action: 'create', payload },
      client => createCustodyIssue(client, actor, payload));
    return reply.code(201).send({ issue });
  });
  app.post(`${custodyIssuePath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const issue = await mutate(request, actor, { module: 'custody-issue', action: 'review', id, payload },
      client => reviewCustodyIssue(client, actor, id, payload));
    return { issue };
  });
  const custodyIssueReversalPath = '/api/stock/transferred-lots/issue-reversals';
  app.get(custodyIssueReversalPath, async request => listCustodyIssueReversals(pool, requireActor(request), request.query));
  app.get(`${custodyIssueReversalPath}/export`, async (request, reply) => {
    const report = await exportCustodyIssueReversals(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="estornos-baixas-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${custodyIssueReversalPath}/:id/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportCustodyIssueReversalDossier(client, actor, request.params.id),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-estorno-baixa-custodia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(custodyIssueReversalPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const reversal = await mutate(request, actor, { module: 'custody-issue-reversal', action: 'create', payload },
      client => createCustodyIssueReversal(client, actor, payload));
    return reply.code(201).send({ reversal });
  });
  app.post(`${custodyIssueReversalPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const reversal = await mutate(request, actor, { module: 'custody-issue-reversal', action: 'review', id, payload },
      client => reviewCustodyIssueReversal(client, actor, id, payload));
    return { reversal };
  });
  const stockSerialPath = '/api/stock/serials';
  app.get(stockSerialPath, async request => listStockSerials(pool, requireActor(request), request.query));
  app.get(`${stockSerialPath}/export`, async (request, reply) => {
    const report = await exportStockSerials(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="numeros-serie-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${stockSerialPath}/:id/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportStockSerialDossier(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-numero-serie.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(stockSerialPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const serial = await mutate(request, actor, { module: 'stock-serial', action: 'register', payload },
      client => registerStockSerial(client, actor, payload));
    return reply.code(201).send({ serial });
  });
  app.post(`${stockSerialPath}/:id/retire`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const serial = await mutate(request, actor, { module: 'stock-serial', action: 'retire', id, payload },
      client => retireStockSerial(client, actor, id, payload));
    return { serial };
  });
  const serialIssuePath = `${stockSerialPath}/:id/issues`;
  app.get(serialIssuePath, async request => listStockSerialIssues(pool, requireActor(request), request.params.id));
  app.get(`${serialIssuePath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportStockSerialIssues(client, actor, request.params.id),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="saidas-numero-serie.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(serialIssuePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const issue = await mutate(request, actor, { module: 'stock-serial-issue', action: 'create', id, payload },
      client => createStockSerialIssue(client, actor, id, payload));
    return reply.code(201).send({ issue });
  });
  app.post(`${serialIssuePath}/:issueId/review`, async request => {
    const actor = requireActor(request);
    const { id, issueId } = request.params;
    const payload = bodyObject(request);
    const issue = await mutate(request, actor, { module: 'stock-serial-issue', action: 'review', id, issueId, payload },
      client => reviewStockSerialIssue(client, actor, id, issueId, payload));
    return { issue };
  });
  const serialReturnPath = `${stockSerialPath}/:id/returns`;
  app.get(serialReturnPath, async request => listStockSerialReturns(pool, requireActor(request), request.params.id));
  app.get(`${serialReturnPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportStockSerialReturns(client, actor, request.params.id),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="retornos-numero-serie.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(serialReturnPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'stock-serial-return', action: 'create', id, payload },
      client => createStockSerialReturn(client, actor, id, payload));
    return reply.code(201).send({ return: record });
  });
  app.post(`${serialReturnPath}/:returnId/review`, async request => {
    const actor = requireActor(request);
    const { id, returnId } = request.params;
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'stock-serial-return', action: 'review', id, returnId, payload },
      client => reviewStockSerialReturn(client, actor, id, returnId, payload));
    return { return: record };
  });
  app.post(stockTransferPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const transfer = await mutate(request, actor, { module: 'stock-transfers', action: 'create', payload },
      client => createStockTransfer(client, actor, payload));
    return reply.code(201).send({ transfer });
  });
  app.post(`${stockTransferPath}/:id/actions/:action`, async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason, receiptReference, items } = bodyObject(request);
    const payload = { action, reason };
    if (receiptReference !== undefined) payload.receiptReference = receiptReference;
    if (items !== undefined) payload.items = items;
    const transfer = await mutate(request, actor, { module: 'stock-transfers', id, payload },
      client => actOnStockTransfer(client, actor, id, payload));
    return { transfer };
  });
  const locationsPath = '/api/stock/locations';
  app.get(locationsPath, async request => listStockLocations(pool, requireActor(request), request.query));
  app.get(`${locationsPath}/export`, async (request, reply) => {
    const report = await exportStockLocationRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="enderecos-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${locationsPath}/coverage`, async request => listStockLocationCoverage(pool, requireActor(request), request.query));
  app.get(`${locationsPath}/count-review`, async (request, reply) => {
    const report = await listStockCountLocationReview(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-enderecos-contagens.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${locationsPath}/coverage/export`, async (request, reply) => {
    const report = await exportStockLocationCoverage(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="cobertura-enderecos-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${locationsPath}/history`, async request => listStockLocationHistory(pool, requireActor(request), { sku: request.query.sku }));
  app.get(`${locationsPath}/history/export`, async (request, reply) => {
    const report = await exportStockLocationHistory(pool, requireActor(request), { sku: request.query.sku });
    return reply.header('Content-Disposition', 'attachment; filename="historico-enderecos-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  for (const [path, key, execute] of [
    [locationsPath, 'location', createStockLocation], [`${locationsPath}/assignments`, 'assignment', assignStockLocation],
  ]) {
    app.post(path, async (request, reply) => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const result = await mutate(request, actor, { module: 'stock-location', action: key, payload }, client => execute(client, actor, payload));
      return reply.code(201).send({ [key]: result });
    });
  }
  app.post('/api/stock/production-lots', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const lot = await mutate(request, actor, { module: 'production-lot-stock', payload },
      client => actOnProductionLotStock(client, actor, payload));
    return { lot };
  });
  app.get('/api/quality/production-lots', async request => {
    const actor = requireActor(request);
    const { sku, lotCode } = request.query;
    return transaction(pool, client => getProductionLotQuality(client, actor, { sku, lotCode }), { consistentSnapshot: true });
  });
  app.post('/api/quality/production-lots', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    return mutate(request, actor, { module: 'production-lot-quality', payload },
      client => actOnProductionLotQuality(client, actor, payload));
  });
  app.get('/api/planning/demand-forecast', async (request, reply) => {
    const forecast = await previewDemandForecast(pool, requireActor(request), request.query);
    return reply.header('Cache-Control', 'private, no-store').send({ forecast });
  });
  app.get('/api/planning/demand-forecast/export', async (request, reply) => {
    const report = await exportDemandForecast(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="previsao-demanda.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/planning/demand-forecast/backtest', async request => ({
    backtest: await backtestDemandForecast(pool, requireActor(request), request.query),
  }));
  app.get('/api/planning/demand-forecast/backtest/export', async (request, reply) => {
    const evidence = await exportDemandForecastBacktest(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="avaliacao-previsao-demanda.json"')
      .header('Cache-Control', 'private, no-store').send(evidence);
  });
  const compareForecastBacktests = request => {
    const actor = requireActor(request);
    return transaction(pool, client => compareDemandForecastBacktests(client, actor, request.query), { consistentSnapshot: true });
  };
  app.get('/api/planning/demand-forecast/backtest/comparison', async (request, reply) => {
    const comparison = await compareForecastBacktests(request);
    return reply.header('Cache-Control', 'private, no-store').send({ comparison });
  });
  app.get('/api/planning/demand-forecast/backtest/comparison/export', async (request, reply) => {
    const comparison = await compareForecastBacktests(request);
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-previsao-demanda.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, comparison });
  });
  app.get('/api/crm/customer-portal/grant', async request => getCustomerPortalGrant(pool, requireActor(request)));
  app.post('/api/crm/customer-portal/grant', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const grant = await mutate(request, actor, { module: 'customer-portal', action: 'assign', payload },
      client => setCustomerPortalGrant(client, actor, payload));
    return { grant };
  });
  app.get('/api/fiscal/transport/loads', async request => listTransportFiscalLoads(pool, requireActor(request)));
  app.get('/api/fiscal/transport/loads/:id/packet', async request => ({
    packet: await buildTransportFiscalLoadPacket(pool, requireActor(request), request.params.id),
  }));
  app.post('/api/planning/schedule/suggestion', async request => ({
    preview: await suggestProductionSlot(pool, requireActor(request), bodyObject(request)),
  }));
  app.post('/api/planning/schedule/simulation', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const simulation = await transaction(pool, client => simulateProductionSchedule(client, actor, payload), { consistentSnapshot: true });
    return { simulation };
  });

  app.post('/api/planning/capacity', async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const simulation = await simulateManufacturingCapacity(pool, actor, payload);
    return { simulation };
  });
  app.get('/api/planning/resources', async request => listProductionResources(pool, requireActor(request), { q: request.query.q }));
  app.get('/api/planning/resources/export', async (request, reply) => {
    const report = await exportProductionResources(pool, requireActor(request), { q: request.query.q });
    return reply.header('Content-Disposition', 'attachment; filename="recursos-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/planning/resource-calendar', async request => {
    const { resourceId, from, to } = request.query;
    return listProductionCalendar(pool, requireActor(request), { resourceId, from, to });
  });
  app.get('/api/planning/resource-calendar/export', async (request, reply) => {
    const actor = requireActor(request);
    const { resourceId, from, to } = request.query;
    const report = await transaction(pool, client => exportProductionCalendar(client, actor, { resourceId, from, to }),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="calendario-diario-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const weeklyCalendarPath = '/api/planning/resource-calendar/weekly';
  app.get(weeklyCalendarPath, async request => listProductionWeeklyCalendar(pool, requireActor(request), request.query));
  app.get(`${weeklyCalendarPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProductionWeeklyCalendar(client, actor, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="calendario-semanal-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(weeklyCalendarPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const rule = await mutate(request, actor, { module: 'production-weekly-calendar', action: 'set-weekday', payload },
      client => setProductionCalendarWeekday(client, actor, payload));
    return reply.code(201).send({ rule });
  });
  app.post('/api/planning/resource-calendar', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const day = await mutate(request, actor, { module: 'production-resource-calendar', action: 'set-day', payload },
      client => setProductionCalendarDay(client, actor, payload));
    return reply.code(201).send({ day });
  });
  app.post('/api/planning/resources', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const resource = await mutate(request, actor, { module: 'production-resource', action: 'create', payload },
      client => createProductionResource(client, actor, payload));
    return reply.code(201).send({ resource });
  });
  app.get('/api/planning/schedule', async request => listProductionSchedule(pool, requireActor(request), request.query));
  app.get('/api/planning/schedule/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportProductionSchedule(client, actor, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="agenda-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/schedule', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const slot = await mutate(request, actor, { module: 'production-schedule', action: 'schedule', payload },
      client => scheduleProductionStep(client, actor, payload));
    return reply.code(201).send({ slot });
  });
  app.post('/api/planning/schedule/:id/cancel', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const slot = await mutate(request, actor, { module: 'production-schedule', action: 'cancel', id, payload },
      client => cancelProductionSlot(client, actor, id, payload));
    return { slot };
  });

  app.get('/api/production/route-execution/worklist', async request => listRouteExecutionWorklist(pool, requireActor(request), request.query));
  app.get('/api/production/route-execution/worklist/export', async (request, reply) => {
    const report = await exportRouteExecutionWorklist(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-etapas-producao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/production/orders/:id/route-execution', async (request, reply) => {
    const report = await getRouteExecution(pool, requireActor(request), request.params.id, request.query);
    if (request.query.stepActions === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get('/api/production/orders/:id/route-execution/export', async (request, reply) => {
    const report = await exportRouteExecution(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="historico-execucao-roteiro.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/production/orders/:id/route-execution', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const entry = await mutate(request, actor, { module: 'production-route-execution', id, payload },
      client => recordRouteExecution(client, actor, id, payload));
    return reply.code(201).send({ entry });
  });
  app.post('/api/production/orders/:id/route-execution/steps/:sequence/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, sequence, action } = request.params;
    if (!/^[1-9]\d?$/.test(sequence)) fail(400, 'Informe uma etapa válida do roteiro.', 'INVALID_ROUTE_STEP');
    const stepSequence = Number(sequence);
    const payload = bodyObject(request);
    const step = await mutate(request, actor, { module: 'production-route-step', id, stepSequence, action, payload },
      client => actOnRouteStep(client, actor, id, stepSequence, action, payload));
    return { step };
  });

  app.get('/api/manufacturing/routings', async request => ({
    routings: await listManufacturingRoutings(pool, requireActor(request), request.query),
  }));
  app.get('/api/manufacturing/routings/export', async (request, reply) => {
    const report = await exportManufacturingRoutings(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="roteiros-fabricacao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/manufacturing/routings', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const routing = await mutate(request, actor, { module: 'manufacturing-routing', action: 'create', payload },
      client => createManufacturingRouting(client, actor, payload));
    return reply.code(201).send({ routing });
  });
  app.post('/api/manufacturing/routings/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const routing = await mutate(request, actor, { module: 'manufacturing-routing', id, action, payload },
      client => actOnManufacturingRouting(client, actor, id, action, payload));
    return { routing };
  });

  app.get('/api/crm/quotations', async request => listQuotations(pool, requireActor(request), {
    opportunityId: request.query.opportunityId, status: request.query.status,
  }));
  app.get('/api/crm/quotations/export', async (request, reply) => {
    const report = await exportQuotationRegistry(pool, requireActor(request), {
      opportunityId: request.query.opportunityId, status: request.query.status,
    });
    return reply.header('Content-Disposition', 'attachment; filename="cotacoes-comerciais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/quotations/eligible-for-sale', async request => listQuotationsForSale(pool, requireActor(request)));
  app.get('/api/crm/quotations/sale-readiness', async (request, reply) => {
    const report = await readQuotationSaleReadiness(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="prontidao-conversao-cotacoes.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/crm/quotations/:id/sales-orders', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const result = await mutate(request, actor, { module: 'crm-quotation', action: 'create-sales-order', id, payload },
      client => convertQuotationToSale(client, actor, id, payload, (transactionClient, seller, draft) =>
        sales.mutateWithClient(transactionClient, { actor: seller, action: 'create', payload: draft })));
    return reply.code(201).send(result);
  });
  app.get('/api/crm/quotations/:id', async request => ({ quotation: await getQuotation(pool, requireActor(request), request.params.id) }));
  app.get('/api/crm/quotations/:id/revisions/:revision/export', async (request, reply) => {
    const { id, revision } = request.params;
    const dossier = await exportQuotationRevisionDossier(pool, requireActor(request), id, revision);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-revisao-cotacao.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.post('/api/crm/quotations', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const quotation = await mutate(request, actor, { module: 'crm-quotation', action: 'create', payload },
      client => createQuotation(client, actor, payload));
    return reply.code(201).send({ quotation });
  });
  app.post('/api/crm/quotations/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const quotation = await mutate(request, actor, { module: 'crm-quotation', id, action, payload },
      client => actOnQuotation(client, actor, id, action, payload));
    return { quotation };
  });

  app.get('/api/transport/loads', async request => listTransportLoads(pool, requireActor(request), request.query));
  app.get('/api/transport/loads/export', async (request, reply) => {
    const report = await exportTransportLoadRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="cargas-transporte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/loads/eligible-records', async request => listEligibleTransportLoadRecords(pool, requireActor(request)));
  app.get('/api/transport/loads/freight-coverage', async (request, reply) => {
    const report = await readFreightContractCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-contratacao-frete.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/loads/:id', async request => ({ load: await getTransportLoad(pool, requireActor(request), request.params.id) }));
  app.post('/api/transport/loads', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const load = await mutate(request, actor, { module: 'transport-load', action: 'create', payload },
      client => createTransportLoad(client, actor, payload));
    return reply.code(201).send({ load });
  });
  app.post('/api/transport/loads/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const load = await mutate(request, actor, { module: 'transport-load', id, action, payload },
      client => actOnTransportLoad(client, actor, id, action, payload));
    return { load };
  });

  app.get('/api/transport/loads/:id/freight-estimates', async request => listFreightEstimates(
    pool, requireActor(request), request.params.id, request.query,
  ));
  app.get('/api/transport/loads/:id/freight-estimates/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportFreightEstimates(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="estimativas-frete.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/loads/:id/freight-estimates/comparison', async (request, reply) => {
    const report = await compareFreightEstimates(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-estimativas-frete.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/loads/:id/freight-contracts', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    if (request.query.contractActions !== '1') return listFreightContracts(pool, actor, id, request.query);
    const report = await transaction(pool, client => listFreightContracts(client, actor, id, request.query), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/loads/:id/freight-contracts/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportFreightContracts(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="contratacoes-frete.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/transport/loads/:id/freight-contracts', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const contract = await mutate(request, actor, { module: 'freight-contract', action: 'create', id, payload },
      client => createFreightContract(client, actor, id, payload));
    return reply.code(201).send({ contract });
  });
  app.post('/api/transport/loads/:id/freight-contracts/:contractId/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, contractId, action } = request.params;
    const payload = bodyObject(request);
    const contract = await mutate(request, actor, { module: 'freight-contract', action, id, contractId, payload },
      client => actOnFreightContract(client, actor, id, contractId, action, payload));
    return { contract };
  });
  app.post('/api/transport/loads/:id/freight-estimates', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const estimate = await mutate(request, actor, { module: 'transport-freight', action: 'create', id, payload },
      client => createFreightEstimate(client, actor, id, payload));
    return reply.code(201).send({ estimate });
  });
  app.post('/api/transport/loads/:id/freight-estimates/:estimateId/review', async request => {
    const actor = requireActor(request);
    const { id, estimateId } = request.params;
    const payload = bodyObject(request);
    const estimate = await mutate(request, actor, { module: 'transport-freight', action: 'review', id, estimateId, payload },
      client => reviewFreightEstimate(client, actor, id, estimateId, payload));
    return { estimate };
  });

  app.get('/api/crm/service-tickets', async request => listServiceTickets(pool, requireActor(request), request.query));
  app.get('/api/crm/service-tickets/export', async (request, reply) => {
    const report = await exportServiceTicketRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="chamados-atendimento.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/service-levels', async request => listServiceLevelPolicies(pool, requireActor(request), { status: request.query.status }));
  app.get('/api/crm/service-levels/export', async (request, reply) => {
    const report = await exportServiceLevelPolicies(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="politicas-prazo-atendimento.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/crm/service-levels', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const policy = await mutate(request, actor, { module: 'crm-service-level', action: 'create', payload },
      client => createServiceLevelPolicy(client, actor, payload));
    return reply.code(201).send({ policy });
  });
  app.get('/api/crm/service-tickets/eligible-sales', async request => listEligibleServiceSales(
    pool, requireActor(request), request.query.partnerId,
  ));
  app.get('/api/crm/service-tickets/sla-queue', async request => listServiceSlaQueue(pool, requireActor(request), request.query));
  app.get('/api/crm/service-tickets/sla-queue/export', async (request, reply) => {
    const report = await exportServiceSlaQueue(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-prazos-atendimento.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/service-tickets/escalation-queue', async request => listServiceEscalationQueue(pool, requireActor(request), request.query));
  app.get('/api/crm/service-tickets/escalation-queue/summary', async request => summarizeServiceEscalationQueue(pool, requireActor(request), request.query));
  app.get('/api/crm/service-tickets/escalation-queue/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportServiceEscalationQueue(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="fila-escalonamentos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const escalationPath = '/api/crm/service-tickets/:id/escalations';
  app.get(escalationPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listServiceEscalations(client, actor, request.params.id), { consistentSnapshot: true });
  });
  app.post(escalationPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const escalation = await mutate(request, actor, { module: 'service-escalation', action: 'create', id, payload },
      client => createServiceEscalation(client, actor, id, payload));
    return reply.code(201).send({ escalation });
  });
  app.post(`${escalationPath}/:escalationId/acknowledge`, async request => {
    const actor = requireActor(request);
    const { id, escalationId } = request.params;
    const payload = bodyObject(request);
    const escalation = await mutate(request, actor, { module: 'service-escalation', action: 'acknowledge', id, escalationId, payload },
      client => acknowledgeServiceEscalation(client, actor, id, escalationId, payload));
    return { escalation };
  });
  app.get('/api/crm/service-tickets/:id', async request => ({
    ticket: await getServiceTicket(pool, requireActor(request), request.params.id),
  }));
  app.get('/api/crm/service-tickets/:id/sla-cycles', async (request, reply) => {
    const report = await readServiceSlaCycles(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="ciclos-sla-atendimento.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/service-tickets/:id/history/export', async (request, reply) => {
    const report = await exportServiceTicketHistory(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="historico-atendimento.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/service-tickets/:id/dossier/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportServiceTicketDossier(client, actor, request.params.id), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-atendimento.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/crm/service-tickets', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const ticket = await mutate(request, actor, { module: 'crm-service', action: 'create', payload },
      client => createServiceTicket(client, actor, payload));
    return reply.code(201).send({ ticket });
  });
  app.post('/api/crm/service-tickets/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const ticket = await mutate(request, actor, { module: 'crm-service', id, action, payload },
      client => actOnServiceTicket(client, actor, id, action, payload));
    return { ticket };
  });

  const contactLookupOptions = {
    logSerializers: {
      req: request => ({ method: request.method, url: request.routeOptions?.url,
        host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort }),
    },
  };
  app.get('/api/crm/contacts', contactLookupOptions, async request => listContacts(pool, requireActor(request), request.query));
  app.get('/api/crm/contacts/export', contactLookupOptions, async (request, reply) => {
    const report = await exportContactRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="metadados-contatos-crm.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/crm/contacts/:id', async request => ({ contact: await getContact(pool, requireActor(request), request.params.id) }));
  app.post('/api/crm/contacts', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const contact = await mutate(request, actor, { module: 'crm-contact', action: 'create', payload },
      client => createContact(client, actor, payload));
    return reply.code(201).send({ contact });
  });
  app.post('/api/crm/contacts/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const contact = await mutate(request, actor, { module: 'crm-contact', id, action, payload },
      client => actOnContact(client, actor, id, action, payload));
    return { contact };
  });

  app.get('/api/access-review/grants', async request => listAccessGrants(pool, requireActor(request, { accessReview: true })));
  app.get('/api/access-review/coverage', async (request, reply) => {
    const report = await readAccessReviewCoverage(pool, requireActor(request, { accessReview: true }));
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-revisao-acessos.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/coverage/follow-up', async (request, reply) => {
    const report = await readAccessReviewFollowUp(pool, requireActor(request, { accessReview: true }), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="acompanhamento-revisoes-acesso.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/coverage/comparison', async (request, reply) => {
    const actor = requireActor(request, { accessReview: true });
    const report = await transaction(pool, client => compareAccessReviewCuts(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-revisao-acessos.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/reviews', async (request, reply) => {
    const report = await listAccessReviews(pool, requireActor(request, { accessReview: true }), request.query);
    if (request.query.evidenceAction === '1' || request.query.verificationAction === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get('/api/access-review/reviews/export', async (request, reply) => {
    const report = await exportAccessReviewRegistry(pool, requireActor(request, { accessReview: true }), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="registro-recertificacao-acessos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/reviews/:id/export', async (request, reply) => {
    const actor = requireActor(request, { accessReview: true });
    const report = await exportAccessReview(pool, actor, request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-revisao-acesso.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/reviews/:id/comparison', async (request, reply) => {
    const report = await compareAccessReview(pool, requireActor(request, { accessReview: true }), request.params.id, request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/access-review/reviews/:id/comparison/export', async (request, reply) => {
    const report = await compareAccessReview(pool, requireActor(request, { accessReview: true }), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-concessao-acesso.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/access-review/reviews', async (request, reply) => {
    const actor = requireActor(request, { accessReview: true });
    const payload = bodyObject(request);
    const review = await mutate(request, actor, { module: 'access-review', action: 'create', payload },
      client => createAccessReview(client, actor, payload));
    return reply.code(201).send({ review });
  });
  app.post('/api/access-review/reviews/:id/decision', async request => {
    const actor = requireActor(request, { accessReview: true });
    const { id } = request.params;
    const payload = bodyObject(request);
    const review = await mutate(request, actor, { module: 'access-review', action: 'decide', id, payload },
      client => decideAccessReview(client, actor, id, payload));
    return { review };
  });
  app.post('/api/access-review/reviews/:id/removal-evidence', async (request, reply) => {
    const actor = requireActor(request, { accessReview: true });
    const { id } = request.params;
    const payload = bodyObject(request);
    const removalEvidence = await mutate(request, actor, { module: 'access-review', action: 'record-removal-evidence', id, payload },
      client => recordAccessRemovalEvidence(client, actor, id, payload));
    return reply.code(201).send({ removalEvidence });
  });
  app.post('/api/access-review/reviews/:id/removal-evidence/verification', async (request, reply) => {
    const actor = requireActor(request, { accessReview: true });
    const { id } = request.params;
    const payload = bodyObject(request);
    const removalVerification = await mutate(request, actor, { module: 'access-review', action: 'verify-removal-evidence', id, payload },
      client => verifyAccessRemovalEvidence(client, actor, id, payload));
    return reply.code(201).send({ removalVerification });
  });

  const proposalFilters = ({ query }) => ({ status: query.status, replacement: query.replacement, reference: query.reference, sku: query.sku,
    suggestionAction: query.suggestionAction, suggestionSchedule: query.suggestionSchedule,
    createdFrom: query.createdFrom, createdTo: query.createdTo,
    reviewedFrom: query.reviewedFrom, reviewedTo: query.reviewedTo, cursor: query.cursor, limit: query.limit });
  app.get('/api/planning/proposals', async request => listReplenishmentProposals(pool, requireActor(request), proposalFilters(request)));
  app.get('/api/planning/proposals/export', async (request, reply) => {
    const report = await exportReplenishmentProposals(pool, requireActor(request), proposalFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="propostas-reposicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/planning/proposals/purchases', async request => listReplenishmentPurchaseProposals(pool, requireActor(request), request.query));
  app.get('/api/planning/proposals/purchases/export', async (request, reply) => {
    const report = await exportReplenishmentPurchaseProposals(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="sugestoes-compra-reposicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/proposals/:id/purchases', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const key = idempotencyKey(request);
    const result = await idempotentMutation(pool, actor, key, { module: 'replenishment-proposal', action: 'create-purchase', id, payload },
      client => convertPurchaseSuggestion(client, actor, id, payload, (transactionClient, purchaser, draft) =>
        purchases.mutateWithClient(transactionClient, { actor: purchaser, action: 'create', payload: draft, key })), { consistentSnapshot: true });
    return reply.code(201).send(result);
  });
  app.post('/api/planning/proposals/:id/purchases/preview', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const report = await transaction(pool, client => previewPurchaseSuggestion(client, actor, id, payload), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/movements', async request => {
    return listStockMovements(pool, requireActor(request), request.query);
  });
  app.get('/api/stock/movements/export', async (request, reply) => {
    const report = await exportStockMovements(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="historico-movimentos-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/proposals', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'replenishment-proposal', action: 'create', payload },
      client => createReplenishmentProposal(client, actor, payload, calculateMaterialPlan), { consistentSnapshot: true });
    return reply.code(201).send({ proposal });
  });
  app.post('/api/planning/proposals/from-selection', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'replenishment-proposal', action: 'create-from-selection', payload },
      client => createSelectedReplenishmentProposal(client, actor, payload), { consistentSnapshot: true });
    return reply.code(201).send({ proposal });
  });
  app.get('/api/planning/proposals/:id/selection-review', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { differenceStatus } = request.query;
    const report = await transaction(pool, client => recheckSelectedReplenishmentProposal(client, actor, id, { differenceStatus }),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/proposals/selection-review', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const report = await transaction(pool, client => getReplenishmentSelectionReviewBatch(client, actor, payload), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const replacementChainPath = '/api/planning/proposals/:id/replacement-chain';
  app.get(replacementChainPath, async request => getReplenishmentReplacementChain(pool, requireActor(request), request.params.id));
  app.get(`${replacementChainPath}/export`, async (request, reply) => {
    const report = await getReplenishmentReplacementChain(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="historico-reapresentacoes-reposicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const replacementComparisonPath = '/api/planning/proposals/:id/replacement-comparison';
  const replacementComparison = request => compareReplenishmentReplacement(pool, requireActor(request), request.params.id,
    { differenceStatus: request.query.differenceStatus });
  app.get(replacementComparisonPath, async request => replacementComparison(request));
  app.get(`${replacementComparisonPath}/export`, async (request, reply) => {
    const report = await replacementComparison(request);
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-propostas-reposicao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/proposals/:id/replacement', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'replenishment-proposal', action: 'replace', id, payload },
      client => replaceSelectedReplenishmentProposal(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).send({ proposal });
  });
  app.post('/api/planning/proposals/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const proposal = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'replenishment-proposal', action: 'review', id, payload },
      client => reviewReplenishmentProposal(client, actor, id, payload), { consistentSnapshot: true });
    return { proposal };
  });
  app.post('/api/planning/proposals/:id/production-orders/preview', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const preview = await transaction(pool, client => previewReplenishmentSuggestion(client, actor, id, payload),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(preview);
  });
  app.post('/api/planning/proposals/:id/production-orders', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const result = await idempotentMutation(pool, actor, idempotencyKey(request),
      { module: 'replenishment-proposal', action: 'create-production-order', id, payload },
      client => convertReplenishmentSuggestion(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).send(result);
  });

  const assetLinkFilters = ({ query }) => ({ assetCode: query.assetCode, status: query.status });
  app.get('/api/maintenance/asset-links', async request => listMaintenanceAssetLinks(pool, requireActor(request), assetLinkFilters(request)));
  app.get('/api/maintenance/asset-links/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportMaintenanceAssetLinks(client, actor, assetLinkFilters(request)),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="vinculos-patrimoniais-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/asset-links/eligible-assets', async request => listEligibleFixedAssets(pool, requireActor(request)));
  app.post('/api/maintenance/asset-links', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const linkRequest = await mutate(request, actor, { module: 'maintenance-asset-link', action: 'request', payload },
      client => requestMaintenanceAssetLink(client, actor, payload));
    return reply.code(201).send({ request: linkRequest });
  });
  app.post('/api/maintenance/asset-links/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const linkRequest = await mutate(request, actor, { module: 'maintenance-asset-link', action: 'review', id, payload },
      client => reviewMaintenanceAssetLink(client, actor, id, payload));
    return { request: linkRequest };
  });

  app.get('/api/maintenance/plans', async request => listMaintenancePlans(pool, requireActor(request), request.query));
  app.get('/api/maintenance/plans/export', async (request, reply) => {
    const report = await exportMaintenancePlans(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="planos-preventivos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/plans/deadlines', async request => listMaintenancePlanDeadlines(pool, requireActor(request), request.query));
  app.get('/api/maintenance/plans/deadlines/export', async (request, reply) => {
    const report = await exportMaintenancePlanDeadlines(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="prazos-manutencao-preventiva.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/plans/coverage', async request => getMaintenancePlanCoverage(pool, requireActor(request), request.query));
  app.get('/api/maintenance/plans/coverage/export', async (request, reply) => {
    const report = await exportMaintenancePlanCoverage(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="cobertura-planos-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/plans/:id', async request => ({ plan: await getMaintenancePlan(pool, requireActor(request), request.params.id) }));
  app.get('/api/maintenance/plans/:id/export', async (request, reply) => {
    const report = await exportMaintenancePlan(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-plano-preventivo.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/maintenance/plans', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const plan = await mutate(request, actor, { module: 'maintenance-plan', action: 'create', payload }, client => createMaintenancePlan(client, actor, payload));
    return reply.code(201).send({ plan });
  });
  app.post('/api/maintenance/plans/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    return mutate(request, actor, { module: 'maintenance-plan', action, id, payload }, client => applyMaintenancePlanAction(client, actor, id, action, payload));
  });

  app.get('/api/maintenance/orders/:id/parts', async request => listMaintenanceParts(pool, requireActor(request), request.params.id, {
    status: request.query.status,
  }));
  app.get('/api/maintenance/orders/:id/parts/export', async (request, reply) => {
    const report = await exportMaintenanceParts(pool, requireActor(request), request.params.id, { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="historico-pecas-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/orders/:id/part-cost-evidence', async request => getMaintenancePartCostEvidence(pool, requireActor(request), request.params.id));
  app.get('/api/maintenance/orders/:id/part-cost-evidence/reservations', async (request, reply) => {
    const report = await getMaintenanceReservationEvidence(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-reservas-manutencao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/maintenance/orders/:id/part-cost-evidence/releases', async (request, reply) => {
    const report = await getMaintenanceReleaseEvidence(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-liberacoes-manutencao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const movementTracePath = '/api/maintenance/orders/:id/part-cost-evidence/movements';
  app.get(movementTracePath, async (request, reply) => {
    const report = await getMaintenancePartMovementTrace(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${movementTracePath}/export`, async (request, reply) => {
    const report = await getMaintenancePartMovementTrace(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="rastreio-movimentos-pecas.json"')
      .header('Cache-Control', 'private, no-store')
      .send({ schemaVersion: 1, cursor: request.query.cursor ?? null, ...report });
  });
  app.get('/api/maintenance/orders/:id/part-posting-preview', async request => {
    const actor = requireActor(request);
    const preview = await transaction(pool, client => getMaintenancePartPostingPreview(client, actor, request.params.id), { consistentSnapshot: true });
    return preview;
  });
  const partPostingDraftPath = '/api/maintenance/orders/:id/part-posting-drafts';
  app.get('/api/maintenance/part-posting-drafts', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listMaintenancePartPostingDraftQueue(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/maintenance/part-posting-drafts/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportMaintenancePartPostingDraftQueue(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="fila-propostas-partidas-pecas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(partPostingDraftPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listMaintenancePartPostingDrafts(client, actor, request.params.id, request.query), { consistentSnapshot: true });
  });
  app.get(`${partPostingDraftPath}/posting-readiness/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { draftId } = request.query;
    const report = await transaction(pool, client => exportMaintenancePartPostingReadiness(client, actor, id, { draftId }),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="prontidao-contabil-pecas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(`${partPostingDraftPath}/:draftId/valuation-comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, draftId } = request.params;
    const { valuation } = bodyObject(request);
    const report = await transaction(pool, client => compareMaintenancePartValuationScenario(client, actor, id, { draftId, valuation }),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const valuationDeclarationPath = `${partPostingDraftPath}/:draftId/valuation-declarations`;
  async function valuationDeclarations(request) {
    const actor = requireActor(request);
    const { id, draftId } = request.params;
    return transaction(pool, client => listMaintenancePartValuationDeclarations(client, actor, id, draftId),
      { consistentSnapshot: true });
  }
  app.get(valuationDeclarationPath, async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(await valuationDeclarations(request)));
  app.get(`${valuationDeclarationPath}/export`, async (request, reply) =>
    reply.header('Content-Disposition', 'attachment; filename="declaracoes-valoracao-pecas.json"')
      .header('Cache-Control', 'private, no-store').send(await valuationDeclarations(request)));
  app.post(valuationDeclarationPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id, draftId } = request.params;
    const payload = bodyObject(request);
    const declaration = await mutate(request, actor, { module: 'maintenance-part-valuation', action: 'declare', id, draftId, payload },
      client => createMaintenancePartValuationDeclaration(client, actor, id, draftId, payload));
    return reply.code(201).send({ declaration });
  });
  app.post(`${valuationDeclarationPath}/:declarationId/review`, async request => {
    const actor = requireActor(request);
    const { id, draftId, declarationId } = request.params;
    const payload = bodyObject(request);
    const declaration = await mutate(request, actor, { module: 'maintenance-part-valuation', action: 'review', id, draftId, declarationId, payload },
      client => reviewMaintenancePartValuationDeclaration(client, actor, id, draftId, declarationId, payload));
    return { declaration };
  });
  app.post(partPostingDraftPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const draft = await mutate(request, actor, { module: 'maintenance-part-posting-draft', action: 'create', id, payload },
      client => createMaintenancePartPostingDraft(client, actor, id, payload));
    return reply.code(201).send({ draft });
  });
  app.post(`${partPostingDraftPath}/:draftId/review`, async request => {
    const actor = requireActor(request);
    const { id, draftId } = request.params;
    const payload = bodyObject(request);
    const draft = await mutate(request, actor, { module: 'maintenance-part-posting-draft', action: 'review', id, draftId, payload },
      client => reviewMaintenancePartPostingDraft(client, actor, id, draftId, payload));
    return { draft };
  });
  const partAccountMappingPath = '/api/maintenance/part-account-mappings';
  app.get(partAccountMappingPath, async request => listMaintenancePartAccountMappings(pool, requireActor(request), request.query));
  app.get(`${partAccountMappingPath}/export`, async (request, reply) => {
    const report = await exportMaintenancePartAccountMappings(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="contas-pecas-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(partAccountMappingPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const mapping = await mutate(request, actor, { module: 'maintenance-part-account-mapping', action: 'create', payload },
      client => createMaintenancePartAccountMapping(client, actor, payload));
    return reply.code(201).send({ mapping });
  });
  app.post(`${partAccountMappingPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const mapping = await mutate(request, actor, { module: 'maintenance-part-account-mapping', action: 'review', id, payload },
      client => reviewMaintenancePartAccountMapping(client, actor, id, payload));
    return { mapping };
  });
  const partCostBasisPath = '/api/maintenance/orders/:id/part-cost-basis';
  app.get('/api/maintenance/part-cost-basis', async request => listMaintenancePartCostBasisQueue(pool, requireActor(request), request.query));
  app.get('/api/maintenance/part-cost-basis/export', async (request, reply) => {
    const report = await exportMaintenancePartCostBasisQueue(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-bases-custo-pecas-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(partCostBasisPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listMaintenancePartCostBasis(client, actor, request.params.id), { consistentSnapshot: true });
  });
  app.post(partCostBasisPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const entry = await mutate(request, actor, { module: 'maintenance-part-cost-basis', action: 'create', id, payload },
      client => createMaintenancePartCostBasis(client, actor, id, payload));
    return reply.code(201).send({ entry });
  });
  app.post(`${partCostBasisPath}/:entryId/review`, async request => {
    const actor = requireActor(request);
    const { id, entryId } = request.params;
    const payload = bodyObject(request);
    const entry = await mutate(request, actor, { module: 'maintenance-part-cost-basis', action: 'review', id, entryId, payload },
      client => reviewMaintenancePartCostBasis(client, actor, id, entryId, payload));
    return { entry };
  });
  const partReversalPath = '/api/maintenance/orders/:id/part-reversals';
  app.get('/api/maintenance/part-reversals', async request => listMaintenancePartReversals(
    pool, requireActor(request), undefined, request.query,
  ));
  app.get('/api/maintenance/part-reversals/export', async (request, reply) => {
    const report = await exportMaintenancePartReversals(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="estornos-pecas-manutencao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(partReversalPath, async request => listMaintenancePartReversals(pool, requireActor(request), request.params.id));
  app.post(`${partReversalPath}/:partId`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, partId } = request.params;
    const payload = bodyObject(request);
    const reversal = await mutate(request, actor, { module: 'maintenance-part-reversal', action: 'create', id, partId, payload },
      client => createMaintenancePartReversal(client, actor, id, partId, payload));
    return reply.code(201).send({ reversal });
  });
  app.post(`${partReversalPath}/:reversalId/review`, async request => {
    const actor = requireActor(request);
    const { id, reversalId } = request.params;
    const payload = bodyObject(request);
    const reversal = await mutate(request, actor, { module: 'maintenance-part-reversal', action: 'review', id, reversalId, payload },
      client => reviewMaintenancePartReversal(client, actor, id, reversalId, payload));
    return { reversal };
  });
  app.post('/api/maintenance/orders/:id/parts', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const part = await mutate(request, actor, { module: 'maintenance-part', action: 'reserve', id, payload },
      client => reserveMaintenancePart(client, actor, id, payload));
    return reply.code(201).send({ part });
  });
  app.post('/api/maintenance/orders/:id/parts/:partId/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, partId, action } = request.params;
    const payload = bodyObject(request);
    const part = await mutate(request, actor, { module: 'maintenance-part', id, partId, action, payload },
      client => actOnMaintenancePart(client, actor, id, partId, action, payload));
    return { part };
  });

  app.get('/api/quality/specifications', async request => listQualitySpecifications(
    pool, requireActor(request), request.query,
  ));
  app.get('/api/quality/specifications/export', async (request, reply) => {
    const report = await exportQualitySpecifications(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="especificacoes-qualidade.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/quality/specifications/:id/dossier', async (request, reply) => {
    const report = await readQualitySpecificationDossier(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="dossie-especificacao-qualidade.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/quality/specifications', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const specification = await mutate(request, actor, { module: 'quality-specification', action: 'create', payload },
      client => createQualitySpecification(client, actor, payload));
    return reply.code(201).send({ specification });
  });
  app.post('/api/quality/specifications/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const specification = await mutate(request, actor, { module: 'quality-specification', id, action, payload },
      client => actOnQualitySpecification(client, actor, id, action, payload));
    return { specification };
  });

  const openingBatchFilters = ({ query }) => ({ status: query.status, q: query.q });
  app.get('/api/accounting/opening-balances', async request => listOpeningBalancePage(pool, requireActor(request), request.query));
  app.get('/api/accounting/opening-balances/export', async (request, reply) => {
    const report = await exportOpeningBalances(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="saldos-contabeis-abertura.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/opening-balances/corrected-sources', async request => listCorrectedOpeningSources(pool, requireActor(request)));
  app.get('/api/accounting/opening-balances/coverage', async (request, reply) => {
    const report = await readOpeningBalanceCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="cobertura-abertura-contabil.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/opening-balances/:id/reconciliation', async (request, reply) => {
    const report = await reconcileOpeningBalance(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="conferencia-abertura-contabil.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/accounting/opening-balances/:id/export', async (request, reply) => {
    const report = await exportOpeningBalanceDossier(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-abertura-contabil.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/accounting/opening-balances', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'accounting-opening', action: 'create', payload },
      client => createOpeningBalance(client, actor, payload));
    return reply.code(201).send({ batch });
  });
  app.post('/api/accounting/opening-balances/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'accounting-opening', id, action, payload },
      client => actOnOpeningBalance(client, actor, id, action, payload));
    return { batch };
  });

  app.get('/api/planning/policies', async request => {
    const { sku, prefix, cursor, limit, effectiveFrom, effectiveTo } = request.query;
    return listMaterialPolicies(pool, requireActor(request), { sku, prefix, cursor, limit, effectiveFrom, effectiveTo });
  });
  app.get('/api/planning/policies/export', async (request, reply) => {
    const { sku, prefix, cursor, limit, effectiveFrom, effectiveTo } = request.query;
    const report = await exportMaterialPolicies(pool, requireActor(request), { sku, prefix, cursor, limit, effectiveFrom, effectiveTo });
    return reply.header('Content-Disposition', 'attachment; filename="politicas-materiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/planning/policies/compare', async request => {
    const { sku, from, to } = request.query;
    return compareMaterialPolicy(pool, requireActor(request), { sku, from, to });
  });
  app.get('/api/planning/policies/compare/export', async (request, reply) => {
    const { sku, from, to } = request.query;
    const report = await exportMaterialPolicyComparison(pool, requireActor(request), { sku, from, to });
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-politicas-materiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/planning/policies/revision/export', async (request, reply) => {
    const { sku, version } = request.query;
    const report = await exportMaterialPolicyRevision(pool, requireActor(request), { sku, version });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-politica-materiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/planning/policies', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const policy = await mutate(request, actor, { module: 'planning-policy', payload },
      client => saveMaterialPolicy(client, actor, payload));
    return reply.code(201).send({ policy });
  });

  app.get('/api/stock/opening-batches', async request => ({
    batches: await listOpeningStockBatches(pool, requireActor(request), openingBatchFilters(request)),
  }));
  app.get('/api/stock/opening-batches/export', async (request, reply) => {
    const report = await exportOpeningStockBatches(pool, requireActor(request), openingBatchFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="lotes-abertura-estoque.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const openingReconciliationPath = '/api/stock/opening-batches/:id/reconciliations';
  app.get('/api/stock/opening-batches/:id/current-evidence', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool,
      client => readOpeningStockCurrentEvidence(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="evidencia-atual-estoque-inicial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/opening-coverage', async (request, reply) => {
    const report = await readOpeningStockCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-abertura-estoque.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/stock/opening-reconciliations', async request => listOpeningStockReconciliations(
    pool, requireActor(request), undefined, request.query,
  ));
  app.get('/api/stock/opening-reconciliations/export', async (request, reply) => {
    const report = await exportOpeningStockReconciliationQueue(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-conferencias-estoque-inicial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(openingReconciliationPath, async request => listOpeningStockReconciliations(pool, requireActor(request), request.params.id));
  app.get(`${openingReconciliationPath}/:reconciliationId/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, reconciliationId } = request.params;
    const report = await transaction(pool, client => compareOpeningStockReconciliation(client, actor, id, reconciliationId),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-conferencia-estoque-inicial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${openingReconciliationPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportOpeningStockReconciliations(client, actor, request.params.id),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="conferencia-estoque-inicial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(openingReconciliationPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const reconciliation = await mutate(request, actor, { module: 'opening-stock-reconciliation', action: 'create', id, payload },
      client => createOpeningStockReconciliation(client, actor, id, payload));
    return reply.code(201).send({ reconciliation });
  });
  app.post(`${openingReconciliationPath}/:reconciliationId/review`, async request => {
    const actor = requireActor(request);
    const { id, reconciliationId } = request.params;
    const payload = bodyObject(request);
    const reconciliation = await mutate(request, actor, { module: 'opening-stock-reconciliation', action: 'review', id, reconciliationId, payload },
      client => reviewOpeningStockReconciliation(client, actor, id, reconciliationId, payload));
    return { reconciliation };
  });
  app.post('/api/stock/opening-batches/preview', async request => ({
    preview: await previewOpeningStock(pool, requireActor(request), bodyObject(request)),
  }));
  app.post('/api/stock/opening-batches', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'opening-stock', action: 'create', payload },
      client => createOpeningStockBatch(client, actor, payload));
    return reply.code(201).send({ batch });
  });
  app.post('/api/stock/opening-batches/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason } = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'opening-stock', id, action, reason },
      client => actOnOpeningStockBatch(client, actor, id, action, { reason }));
    return { batch };
  });

  app.get('/api/payroll/categories', async request => listPayrollCategories(pool, requireActor(request, { payroll: true })));
  app.get('/api/payroll/categories/export', async (request, reply) => {
    const report = await exportPayrollCategories(pool, requireActor(request, { payroll: true }));
    return reply.header('Content-Disposition', 'attachment; filename="categorias-folha.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/payroll/assignments', async request => listPayrollAssignments(pool, requireActor(request, { payroll: true }), request.query));
  app.get('/api/payroll/inputs', async request => listPayrollInputs(pool, requireActor(request, { payroll: true }), request.query));
  app.get('/api/payroll/inputs/:id', async request => ({
    input: await getPayrollInput(pool, requireActor(request, { payroll: true }), request.params.id, request.query),
  }));
  app.get('/api/payroll/inputs/:id/export', async (request, reply) => {
    const report = await exportPayrollInput(pool, requireActor(request, { payroll: true }), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-apontamento-folha.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/payroll/preview', async request => ({ preview: await previewPayrollMonth(pool, requireActor(request, { payroll: true }), request.query) }));
  app.get('/api/payroll/preview/export', async (request, reply) => {
    const report = await exportPayrollMonthSummary(pool, requireActor(request, { payroll: true }), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="conferencia-mensal-folha.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/payroll/readiness', async (request, reply) => {
    const report = await listPayrollReadiness(pool, requireActor(request, { payroll: true }), request.query);
    reply.header('Cache-Control', 'private, no-store');
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="pendencias-competencia-folha.json"');
    return report;
  });
  for (const [segment, key, create] of [['categories', 'category', createPayrollCategory], ['inputs', 'input', createPayrollInput]]) {
    app.post(`/api/payroll/${segment}`, async (request, reply) => {
      const actor = requireActor(request, { payroll: true });
      const payload = bodyObject(request);
      const record = await mutate(request, actor, { module: 'payroll', segment, payload }, client => create(client, actor, payload));
      return reply.code(201).send({ [key]: record });
    });
  }
  app.post('/api/payroll/inputs/:id/actions/:action', async request => {
    const actor = requireActor(request, { payroll: true });
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const input = await mutate(request, actor, { module: 'payroll', id, action, payload }, client => applyPayrollAction(client, actor, id, action, payload));
    return { input };
  });

  app.get('/api/fiscal/transport/sources', async request => ({ sources: await listTransportFiscalSources(pool, requireActor(request)) }));
  app.get('/api/fiscal/transport/previews', async request => {
    const { filters, ...report } = await readTransportFiscalPreviews(pool, requireActor(request), request.query);
    return report;
  });
  app.get('/api/fiscal/transport/previews/export', async (request, reply) => {
    const report = await exportTransportFiscalPreviews(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="previas-fiscais-transporte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/transport/previews/:id', async request => ({ preview: await getTransportFiscalPreview(pool, requireActor(request), request.params.id) }));
  app.get('/api/fiscal/transport/previews/:id/export', async (request, reply) => {
    const report = await exportTransportFiscalPreviewDossier(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-previa-fiscal-transporte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/transport/previews/:id/comparison', async (request, reply) => {
    const report = await compareTransportFiscalPreview(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-previa-fiscal-transporte.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/fiscal/transport/previews', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const preview = await mutate(request, actor, { module: 'transport-fiscal', action: 'create', payload },
      client => createTransportFiscalPreview(client, actor, payload));
    return reply.code(201).send({ preview });
  });
  app.post('/api/fiscal/transport/previews/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { decision, reason } = bodyObject(request);
    const preview = await mutate(request, actor, { module: 'transport-fiscal', id, decision, reason },
      client => reviewTransportFiscalPreview(client, actor, id, { decision, reason }));
    return { preview };
  });
}
