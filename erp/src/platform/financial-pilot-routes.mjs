import { actOnAsset, createAsset, exportAssetDossier, exportAssetRegistry, exportAssetSchedule, getAsset, getAssetSchedule, listAssetRegistry } from '../assets/index.mjs';
import { createAssetAcquisition, exportAssetAcquisition, exportAssetAcquisitionPosting, listAssetAcquisition,
  previewAssetPurchaseAcquisition, reviewAssetAcquisition } from '../assets/acquisition.mjs';
import { createAssetDisposal, exportAssetDisposal, exportAssetDisposalPosting, listAssetDisposal,
  previewAssetDisposal, previewAssetSaleDisposal, reviewAssetDisposal } from '../assets/disposal.mjs';
import { createAssetDepreciation, exportAssetDepreciation, exportAssetDepreciationPosting, listAssetDepreciation, readDepreciationCoverage,
  reviewAssetDepreciation } from '../assets/depreciation.mjs';
import { createAccountingCorrection, exportAccountingCorrectionDossier, exportAccountingCorrections, listAccountingCorrections, listCorrectionSources,
  reviewAccountingCorrection } from '../accounting/corrections.mjs';
import {
  approveBudget, createBudget, createCostCenter, exportBudgetAllocationDossier, exportBudgetRegistry,
  exportBudgetUsage, getBudgetAllocationDossier, getBudgetInvoiceLedgerEvidence, getBudgetPeriodUsage, getBudgetUsage, listBudgetRegistry,
} from '../budget/index.mjs';
import {
  exportConsolidatedTrialBalance, exportEliminationLines, getConsolidatedTrialBalance, listConsolidationGroups, listEliminationLines, previewElimination,
  readConsolidationBranchIssues, readConsolidationBranchReview, readConsolidationMappingGaps,
} from '../consolidation/index.mjs';
import { compareIntercompanyReconciliation, createIntercompanyReconciliation, exportIntercompanyReconciliation, exportIntercompanyReconciliationRegistry, listIntercompanyReconciliations,
  reviewIntercompanyReconciliation } from '../consolidation/reconciliation.mjs';
import { compareLiquidityBankOpening, compareLiquidityBankOpenings, compareLiquidityPlanScenario, createLiquidityPlan, exportLiquidityPlanDay, exportLiquidityPlanProjection, exportLiquidityPlanRegistry,
  exportLiquidityPlanDossier, exportLiquidityPlanExclusions, exportLiquidityPlanScenario, getLiquidityPlanDay, getLiquidityPlanExclusions,
  listLiquidityPlans, projectLiquidityPlan, reviewLiquidityPlan } from '../treasury/liquidity.mjs';
import { idempotentMutation, transaction } from './store.mjs';

export function registerFinancialPilotRoutes(app, pool, { requireActor, bodyObject, idempotencyKey }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }
  const liquidityPath = '/api/treasury/liquidity-plans';
  app.get(liquidityPath, async (request, reply) => {
    const report = await listLiquidityPlans(pool, requireActor(request), request.query);
    if (request.query.reviewAction === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get(`${liquidityPath}/:id/bank-opening`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareLiquidityBankOpening(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-abertura-liquidez.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(`${liquidityPath}/:id/bank-opening/accounts`, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const report = await transaction(pool, client => compareLiquidityBankOpenings(client, actor, request.params.id, payload),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-abertura-liquidez.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/export`, async (request, reply) => {
    const report = await exportLiquidityPlanRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="planos-liquidez.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/export`, async (request, reply) => {
    const dossier = await exportLiquidityPlanDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-plano-liquidez.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.get(`${liquidityPath}/:id/projection`, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => projectLiquidityPlan(client, actor, request.params.id, request.query), { consistentSnapshot: true });
  });
  app.get(`${liquidityPath}/:id/projection/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportLiquidityPlanProjection(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="projecao-liquidez.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/days/:date`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, date } = request.params;
    const report = await transaction(pool, client => getLiquidityPlanDay(client, actor, id, date, request.query), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/days/:date/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, date } = request.params;
    const report = await transaction(pool, client => exportLiquidityPlanDay(client, actor, id, date, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="liquidez-documentos-do-dia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/exclusions`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => getLiquidityPlanExclusions(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/exclusions/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportLiquidityPlanExclusions(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="liquidez-documentos-fora-da-projecao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/scenario`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareLiquidityPlanScenario(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${liquidityPath}/:id/scenario/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportLiquidityPlanScenario(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="comparacao-cenarios-liquidez.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(liquidityPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const plan = await mutate(request, actor, { module: 'liquidity-plan', action: 'create', payload }, client => createLiquidityPlan(client, actor, payload));
    return reply.code(201).send({ plan });
  });
  app.post(`${liquidityPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const plan = await mutate(request, actor, { module: 'liquidity-plan', action: 'review', id, payload }, client => reviewLiquidityPlan(client, actor, id, payload));
    return { plan };
  });
  const correctionPath = '/api/accounting/corrections';
  app.get(correctionPath, async request => listAccountingCorrections(pool, requireActor(request), request.query));
  app.get(`${correctionPath}/export`, async (request, reply) => {
    const report = await exportAccountingCorrections(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="retificacoes-contabeis.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${correctionPath}/sources`, async (request, reply) => {
    const report = await listCorrectionSources(pool, requireActor(request), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${correctionPath}/:id/export`, async (request, reply) => {
    const report = await exportAccountingCorrectionDossier(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-retificacao-contabil.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(correctionPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const correction = await mutate(request, actor, { module: 'accounting-corrections', action: 'create', payload },
      client => createAccountingCorrection(client, actor, payload));
    return reply.code(201).send({ correction });
  });
  app.post(`${correctionPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const correction = await mutate(request, actor, { module: 'accounting-corrections', action: 'review', id, payload },
      client => reviewAccountingCorrection(client, actor, id, payload));
    return { correction };
  });

  app.get('/api/consolidation/groups', async request => listConsolidationGroups(pool, requireActor(request, { group: true })));
  app.get('/api/consolidation/groups/:id/trial-balance', async request => ({
    report: await getConsolidatedTrialBalance(pool, requireActor(request, { group: true }), {
      groupId: request.params.id, period: request.query.period, balances: request.query.balances, asOf: request.query.asOf,
    }),
  }));
  app.get('/api/consolidation/groups/:id/trial-balance/export', async (request, reply) => {
    const report = await exportConsolidatedTrialBalance(pool, requireActor(request, { group: true }), {
      groupId: request.params.id, period: request.query.period, balances: request.query.balances, asOf: request.query.asOf,
    });
    return reply.header('Content-Disposition', 'attachment; filename="balancete-consolidado.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/consolidation/groups/:id/branch-review', async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const report = await readConsolidationBranchReview(pool, actor, { ...request.query, groupId: request.params.id });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-filiais-grupo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/consolidation/groups/:id/branch-review/issues', async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const report = await readConsolidationBranchIssues(pool, actor, { ...request.query, groupId: request.params.id });
    const { download } = request.query;
    if (download === '1') reply.header('Content-Disposition', 'attachment; filename="ocorrencias-filial-grupo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/consolidation/groups/:id/mapping-gaps', async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const report = await readConsolidationMappingGaps(pool, actor, { ...request.query, groupId: request.params.id });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="contas-sem-equivalencia.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/consolidation/groups/:id/elimination-preview', async request => listEliminationLines(
    pool, requireActor(request, { group: true }), { ...request.query, groupId: request.params.id },
  ));
  app.get('/api/consolidation/groups/:id/elimination-preview/export', async (request, reply) => {
    const report = await exportEliminationLines(pool, requireActor(request, { group: true }), {
      ...request.query, groupId: request.params.id,
    });
    return reply.header('Content-Disposition', 'attachment; filename="lancamentos-eliminacao-intercompanhia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/consolidation/groups/:id/elimination-preview', async request => {
    const actor = requireActor(request, { group: true });
    const { period, lines } = bodyObject(request);
    const preview = await previewElimination(pool, actor, { groupId: request.params.id, period, lines });
    return { preview };
  });
  const reconciliationPath = '/api/consolidation/groups/:id/reconciliations';
  const reconciliationFilters = ({ params, query }) => ({ groupId: params.id, period: query.period, status: query.status,
    evidenceReference: query.evidenceReference, recordId: query.recordId, currency: query.currency, asOf: query.asOf,
    minAmountMinor: query.minAmountMinor, maxAmountMinor: query.maxAmountMinor,
    minPendingHours: query.minPendingHours,
    decidedFrom: query.decidedFrom, decidedTo: query.decidedTo,
    cursor: query.cursor, limit: query.limit });
  app.get(reconciliationPath, async request => listIntercompanyReconciliations(pool, requireActor(request, { group: true }), reconciliationFilters(request)));
  app.get(`${reconciliationPath}/export`, async (request, reply) => {
    const report = await exportIntercompanyReconciliationRegistry(pool, requireActor(request, { group: true }), reconciliationFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="conciliacoes-intercompanhia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${reconciliationPath}/:recordId/export`, async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const report = await exportIntercompanyReconciliation(pool, actor,
      { groupId: request.params.id, id: request.params.recordId, asOf: request.query.asOf });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-conciliacao-intercompanhia.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${reconciliationPath}/:recordId/comparison`, async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const selection = { groupId: request.params.id, id: request.params.recordId, detail: request.query.detail };
    const comparison = await transaction(pool, client => compareIntercompanyReconciliation(client, actor, selection),
      { consistentSnapshot: true });
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="comparacao-conciliacao-intercompanhia.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(comparison);
  });
  app.post(reconciliationPath, async (request, reply) => {
    const actor = requireActor(request, { group: true });
    const { period, lines, evidence, reason } = bodyObject(request);
    const payload = { groupId: request.params.id, period, lines, evidence, reason };
    const record = await mutate(request, actor, { module: 'intercompany-reconciliation', action: 'create', payload },
      client => createIntercompanyReconciliation(client, actor, payload));
    return reply.code(201).send({ record });
  });
  app.post(`${reconciliationPath}/:recordId/review`, async request => {
    const actor = requireActor(request, { group: true });
    const { decision, reason } = bodyObject(request);
    const payload = { groupId: request.params.id, id: request.params.recordId, decision, reason };
    const record = await mutate(request, actor, { module: 'intercompany-reconciliation', action: 'review', payload },
      client => reviewIntercompanyReconciliation(client, actor, payload));
    return { record };
  });

  app.get('/api/budget/registry', async (request, reply) => {
    const report = await listBudgetRegistry(pool, requireActor(request), request.query);
    if (request.query.approvalAction === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get('/api/budget/registry/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportBudgetRegistry(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="cadastro-orcamentario.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const budgetPeriodUsagePath = '/api/budget/period-usage';
  app.get(budgetPeriodUsagePath, async (request, reply) => {
    const report = await getBudgetPeriodUsage(pool, requireActor(request), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${budgetPeriodUsagePath}/export`, async (request, reply) => {
    const report = await getBudgetPeriodUsage(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="execucao-orcamentaria-por-competencia.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
  });
  app.get('/api/budget/allocations/:id/usage', async request => getBudgetUsage(pool, requireActor(request), request.params.id, request.query));
  app.get('/api/budget/allocations/:id/invoice-ledger', async (request, reply) => {
    const report = await getBudgetInvoiceLedgerEvidence(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-contabil-notas-orcamento.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/budget/allocations/:id/usage/export', async (request, reply) => {
    const report = await exportBudgetUsage(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="execucao-orcamentaria.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const budgetDossierPath = '/api/budget/allocations/:id/usage/purchases/:purchaseId/revisions/:revision';
  app.get(budgetDossierPath, async (request, reply) => {
    const { id, purchaseId, revision } = request.params;
    const dossier = await getBudgetAllocationDossier(pool, requireActor(request), id, purchaseId, revision);
    return reply.header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.get(`${budgetDossierPath}/export`, async (request, reply) => {
    const { id, purchaseId, revision } = request.params;
    const dossier = await exportBudgetAllocationDossier(pool, requireActor(request), id, purchaseId, revision);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-alocacao-orcamentaria.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  for (const [path, key, create] of [['/api/budget/centers', 'center', createCostCenter], ['/api/budget/allocations', 'budget', createBudget]]) {
    app.post(path, async (request, reply) => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const record = await mutate(request, actor, { module: 'budget', key, payload }, client => create(client, actor, payload));
      return reply.code(201).send({ [key]: record });
    });
  }
  app.post('/api/budget/allocations/:id/actions/approve', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { reason } = bodyObject(request);
    const budget = await mutate(request, actor, { module: 'budget', id, action: 'approve', reason },
      client => approveBudget(client, actor, id, { reason }));
    return { budget };
  });

  app.get('/api/assets', async request => listAssetRegistry(pool, requireActor(request), request.query));
  app.get('/api/assets/depreciation-coverage', async (request, reply) => {
    const report = await readDepreciationCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-depreciacao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/export', async (request, reply) => {
    const report = await exportAssetRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="cadastro-patrimonial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id', async request => ({ asset: await getAsset(pool, requireActor(request), request.params.id, request.query) }));
  app.get('/api/assets/:id/export', async (request, reply) => {
    const report = await exportAssetDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-cadastro-patrimonial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/schedule', async request => ({
    schedule: await getAssetSchedule(pool, requireActor(request), request.params.id, request.query),
  }));
  app.get('/api/assets/:id/schedule/export', async (request, reply) => {
    const report = await exportAssetSchedule(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="cronograma-depreciacao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/disposal/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportAssetDisposal(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-baixa-patrimonial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/disposal/sale-preview', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => previewAssetSaleDisposal(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="previa-alienacao-patrimonial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/disposal/preview', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => previewAssetDisposal(client, actor, request.params.id), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="previa-baixa-sem-receita.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/acquisition/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportAssetAcquisition(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-aquisicao-patrimonial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/acquisition/purchase-preview', async (request, reply) => {
    const actor = requireActor(request);
    const { purchaseId, invoiceId, sku, download } = request.query;
    const report = await transaction(pool, client => previewAssetPurchaseAcquisition(client, actor, request.params.id, { purchaseId, invoiceId, sku }),
      { consistentSnapshot: true });
    if (download === '1') reply.header('Content-Disposition', 'attachment; filename="previa-aquisicao-por-compra.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/assets/:id/depreciation/export', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportAssetDepreciation(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-depreciacao-patrimonial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  for (const [kind, list, create, review, exportPosting, filename] of [
    ['acquisition', listAssetAcquisition, createAssetAcquisition, reviewAssetAcquisition, exportAssetAcquisitionPosting, 'aquisicao'],
    ['depreciation', listAssetDepreciation, createAssetDepreciation, reviewAssetDepreciation, exportAssetDepreciationPosting, 'depreciacao'],
    ['disposal', listAssetDisposal, createAssetDisposal, reviewAssetDisposal, exportAssetDisposalPosting, 'baixa'],
  ]) {
    const path = `/api/assets/:id/${kind}`;
    const module = `asset-${kind}`;
    app.get(path, async (request, reply) => {
      const actor = requireActor(request);
      const { id } = request.params;
      if (kind === 'depreciation' || request.query.reviewActions !== '1') return list(pool, actor, id, request.query);
      const report = await transaction(pool, client => list(client, actor, id, request.query), { consistentSnapshot: true });
      return reply.header('Cache-Control', 'private, no-store').send(report);
    });
    app.get(`${path}/:postingId/export`, async (request, reply) => {
      const report = await exportPosting(pool, requireActor(request), request.params.id, request.params.postingId, request.query);
      return reply.header('Content-Disposition', `attachment; filename="dossie-lancamento-${filename}.json"`)
        .header('Cache-Control', 'private, no-store').send(report);
    });
    app.post(path, async (request, reply) => {
      const actor = requireActor(request);
      const { id } = request.params;
      const payload = bodyObject(request);
      const posting = await mutate(request, actor, { module, action: 'create', id, payload }, client => create(client, actor, id, payload));
      return reply.code(201).send({ posting });
    });
    app.post(`${path}/:postingId/review`, async request => {
      const actor = requireActor(request);
      const { id, postingId } = request.params;
      const payload = bodyObject(request);
      const posting = await mutate(request, actor, { module, action: 'review', id, postingId, payload },
        client => review(client, actor, id, postingId, payload));
      return { posting };
    });
  }
  app.post('/api/assets', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const asset = await mutate(request, actor, { module: 'fixed-assets', action: 'create', payload }, client => createAsset(client, actor, payload));
    return reply.code(201).send({ asset });
  });
  app.post('/api/assets/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { effectiveDate, reason } = bodyObject(request);
    const asset = await mutate(request, actor, { module: 'fixed-assets', id, action, effectiveDate, reason },
      client => actOnAsset(client, actor, id, action, { effectiveDate, reason }));
    return { asset };
  });
}
