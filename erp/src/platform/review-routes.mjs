import { compareBankBalanceEvidence, compareBankStatementClosingBalances, compareBankStatementProjectedDocuments, createBankBalanceEvidence, exportBankStatementImportReceipts, exportBankStatementRegistry, getBankBalanceEvidence, getBankStatementEntryDossier, getBankStatementImportReceiptDossier, importBankStatement,
  listBankReconciliationEvents, listBankStatementImportReceipts, listBankStatementMatchCandidates, previewBankStatementImport,
  listBankBalanceEvidence, prepareBankProjectedDocumentMatch, readBankStatementBalance, readBankStatementRegistry, recordBankProjectedDocumentReview,
  reviewBankBalanceEvidence } from '../bank/index.mjs';
import { exportBankReconciliationWorklist, listBankReconciliationWorklist } from '../bank/worklist.mjs';
import { compareFxCoverage, compareFxQuoteVersion, convertFx, createFxQuote, exportFxQuoteDossier, exportFxQuotes, listFxQuotes, readFxCoverage, reviewFxQuote } from '../fx/index.mjs';
import { actOnOutboundFiscalDraft, createOutboundFiscalDraft, exportOutboundFiscalDraftDossier, exportOutboundFiscalDraftRegistry,
  inspectOutboundFiscalDraft, listEligibleOutboundInvoices, readOutboundFiscalDraftPage } from '../fiscal-out/index.mjs';
import { actOnPrivacyRequest, createPrivacyRequest, exportPrivacyRequestDossier, exportPrivacyRequestRegistry,
  getPrivacyRequest, listPrivacyRequestPage } from '../privacy/index.mjs';
import { actOnRegulatoryChange, compareRegulatoryReviewCycles, createRegulatoryChange, exportRegulatoryChangeDossier, exportRegulatoryDeadlines, exportRegulatoryRegistry, getRegulatoryChange,
  listRegulatoryChangeRegistry, listRegulatoryDeadlines } from '../regulatory/index.mjs';
import { actOnRolloutWave, createRolloutWave, exportRolloutWaveRegistry, getRolloutWave, getWaveClosureReadiness,
  listRolloutWaves } from '../rollout/index.mjs';
import { auditParallelCutover, authorizeParallelCutover, compareParallelObservation, createParallelObservation, exportParallelRun, getParallelRun, reviewParallelObservation } from '../rollout/parallel-run.mjs';
import { compareCutoverRehearsal, createCutoverRehearsal, exportCutoverRehearsals, listCutoverRehearsals, reviewCutoverRehearsal } from '../rollout/rehearsals.mjs';
import { createCutoverWindow, exportCutoverWindows, listCutoverWindows, reviewCutoverWindow } from '../rollout/cutover-windows.mjs';
import { actOnRolloutSupportIssue, createRolloutSupportIssue, exportRolloutSupport, listRolloutSupport, readBranchRolloutSupport,
  readRolloutSupportTrend } from '../rollout/support.mjs';
import { createRolloutException, exportRolloutExceptionDossier, exportRolloutExceptions, listRolloutExceptions, reviewRolloutException } from '../rollout/exceptions.mjs';
import { getCutoverEvidenceBundle } from '../rollout/evidence-bundle.mjs';
import { compareEvidenceAttestation, createEvidenceAttestation, exportEvidenceAttestations, getEvidenceAttestation, listEvidenceAttestations,
  exportEvidenceAttestationWorklist, listBranchPilotAcceptances, listEvidenceAttestationWorklist, listPilotAcceptances, readPilotAcceptanceReadiness,
  recordPilotAcceptance, reviewEvidenceAttestation } from '../rollout/evidence-attestations.mjs';
import { actOnServiceFiscalDraft, createServiceFiscalDraft, createServiceFiscalProfile, exportServiceFiscalDrafts, exportServiceFiscalProfiles,
  getServiceFiscalDraftDossier, inspectServiceFiscalDraft, listServiceFiscalRegistry } from '../service-fiscal/index.mjs';
import { buildCompanyEcdPreflight, buildEcdPreflight } from '../sped-preflight/index.mjs';
import { compareTaxRuleVersion, createTaxRule, exportTaxRules, listTaxRules, reviewTaxRule, simulateTaxRule } from '../tax-rules/index.mjs';
import { createTaxCatalogPublication, exportTaxCatalogPublicationDossier, exportTaxCatalogPublications, listTaxCatalogPublications,
  reviewTaxCatalogPublication } from '../tax-rules/publications.mjs';
import { fail } from './errors.mjs';
import { createSalesStore } from './sales-store.mjs';
import { createPurchaseStore, idempotentMutation, transaction } from './store.mjs';

function privacyPayload(input, fields) {
  if (Object.keys(input).some(key => !fields.includes(key))) {
    fail(400, 'A solicitação de privacidade aceita somente os campos do fluxo interno.', 'PRIVACY_EXTRA_FIELDS');
  }
  return input;
}

export function registerReviewRoutes(app, pool, { requireActor, bodyObject, idempotencyKey }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }

  const bankStatementFilters = ({ query }) => ({ accountCode: query.accountCode, reference: query.reference,
    status: query.status, from: query.from, to: query.to, cursor: query.cursor, limit: query.limit,
    currency: query.currency, direction: query.direction, amountMinor: query.amountMinor,
    matchedOrderId: query.matchedOrderId, matchedDocumentType: query.matchedDocumentType, accountTotals: query.accountTotals,
    linkStatus: query.linkStatus, nearDate: query.nearDate, maxDays: query.maxDays, datePosition: query.datePosition,
    pendingAge: query.pendingAge, minimumPendingHours: query.minimumPendingHours, pendingOrigin: query.pendingOrigin,
    ledgerStatus: query.ledgerStatus });
  app.get('/api/bank/statements', async request => readBankStatementRegistry(pool, requireActor(request), bankStatementFilters(request)));
  app.get('/api/bank/statements/balance-check', async (request, reply) => {
    const report = await readBankStatementBalance(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-saldo-extrato.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/bank/statements/balance-check/checkpoints', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const report = await compareBankStatementClosingBalances(pool, requireActor(request), bodyObject(request));
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-saldos-por-data.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const bankEvidencePath = '/api/bank/statements/balance-check/evidence';
  app.get(bankEvidencePath, async (request, reply) => {
    const actor = requireActor(request);
    const report = request.query.validity === '1'
      ? await transaction(pool, client => listBankBalanceEvidence(client, actor, request.query), { consistentSnapshot: true })
      : await listBankBalanceEvidence(pool, actor, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="registro-evidencias-saldo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(bankEvidencePath, { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const evidence = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'bank-balance-evidence', payload },
      client => createBankBalanceEvidence(client, actor, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.get(`${bankEvidencePath}/:id`, async (request, reply) => {
    const evidence = await getBankBalanceEvidence(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="evidencia-saldo-extrato.json"');
    return reply.header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.get(`${bankEvidencePath}/:id/comparison`, async (request, reply) => {
    const actor = requireActor(request);
    const comparison = await transaction(pool, client => compareBankBalanceEvidence(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-evidencia-saldo.json"');
    return reply.header('Cache-Control', 'private, no-store').send(comparison);
  });
  app.post(`${bankEvidencePath}/:id/review`, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const { id } = request.params;
    const evidence = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'bank-balance-evidence-review', id, payload },
      client => reviewBankBalanceEvidence(client, actor, id, payload), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(evidence);
  });
  app.get('/api/bank/statements/:id/match-candidates', async (request, reply) => {
    const report = await listBankStatementMatchCandidates(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="candidatos-conciliacao-bancaria.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/bank/statements/:id/projected-documents', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareBankStatementProjectedDocuments(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="documentos-projetados-extrato.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/bank/statements/:id/projected-documents/review', { bodyLimit: 4096 }, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const { id } = request.params;
    const report = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'bank-projected-document-review', id, payload },
      client => recordBankProjectedDocumentReview(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/bank/statements/:id/projected-documents/reconcile', { bodyLimit: 4096 }, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const { id } = request.params;
    const key = idempotencyKey(request);
    const report = await idempotentMutation(pool, actor, key, { module: 'bank-projected-document-match', id, payload }, async client => {
      const { kind, documentId, reference, input } = await prepareBankProjectedDocumentMatch(client, actor, id, payload);
      const store = kind === 'SUPPLIER_PAYMENT' ? createPurchaseStore(pool) : createSalesStore(pool);
      await store.mutateWithClient(client, { actor, id: documentId, action: 'reconcile', payload: input, key });
      return { schemaVersion: 1, statementEntryId: input.statementEntryId, kind, documentId, reference };
    }, { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const entryDossier = request => getBankStatementEntryDossier(pool, requireActor(request), request.params.id, request.query);
  app.get('/api/bank/statements/:id', async (request, reply) => {
    return reply.header('Cache-Control', 'private, no-store').send(await entryDossier(request));
  });
  app.get('/api/bank/statements/:id/export', async (request, reply) => {
    const dossier = await entryDossier(request);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-lancamento-bancario.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.get('/api/bank/statements/export', async (request, reply) => {
    const report = await exportBankStatementRegistry(pool, requireActor(request), bankStatementFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="extratos-bancarios.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/bank/statements/import-preview', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const report = await transaction(pool, client => previewBankStatementImport(client, actor, payload), { consistentSnapshot: true });
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const importReceiptsPath = '/api/bank/statements/import-receipts';
  const importReceiptFilters = ({ query }) => ({ accountCode: query.accountCode, reconciliationStatus: query.reconciliationStatus,
    cursor: query.cursor, limit: query.limit, from: query.from, to: query.to, reference: query.reference, summarize: query.summarize });
  app.get(importReceiptsPath, async request => listBankStatementImportReceipts(pool, requireActor(request), importReceiptFilters(request)));
  app.get(`${importReceiptsPath}/export`, async (request, reply) => {
    const report = await exportBankStatementImportReceipts(pool, requireActor(request), importReceiptFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="recibos-importacao-extratos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const importReceiptDossier = request => getBankStatementImportReceiptDossier(pool, requireActor(request), request.params.id,
    request.query);
  app.get(`${importReceiptsPath}/:id`, async (request, reply) => reply.header('Cache-Control', 'private, no-store').send(await importReceiptDossier(request)));
  app.get(`${importReceiptsPath}/:id/export`, async (request, reply) => {
    const dossier = await importReceiptDossier(request);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-recibo-importacao-extrato.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  const bankWorklistFilters =
    ({ query: { asOf, from, to, currency, direction, source, accountCode, reference, receiptId, documentId, invoiceId, ageBucket,
      minAmountMinor, maxAmountMinor, minAgeDays, maxAgeDays, sort, cursor, limit, currencyTotals, candidateCoverage, candidateState, candidatePerspective,
      candidateMaxDays, candidateDatePosition, candidateOverlap, candidateAmounts, candidateGap } }) =>
      ({ asOf, from, to, currency, direction, source, accountCode, reference, receiptId, documentId, invoiceId, ageBucket,
        minAmountMinor, maxAmountMinor, minAgeDays, maxAgeDays, sort, cursor, limit, currencyTotals, candidateCoverage, candidateState, candidatePerspective,
        candidateMaxDays, candidateDatePosition, candidateOverlap, candidateAmounts, candidateGap });
  app.get('/api/bank/reconciliation-events', async (request, reply) => {
    const report = await listBankReconciliationEvents(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="trilha-conciliacao-bancaria.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/bank/reconciliation-worklist', async request =>
    listBankReconciliationWorklist(pool, requireActor(request), bankWorklistFilters(request)));
  app.get('/api/bank/reconciliation-worklist/export', async (request, reply) => {
    const report = await exportBankReconciliationWorklist(pool, requireActor(request), bankWorklistFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="fila-conciliacao-bancaria.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/bank/statements', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const imported = await mutate(request, actor, { module: 'bank', payload }, client => importBankStatement(client, actor, payload));
    return reply.code(201).send({ imported });
  });

  app.get('/api/fx/quotes', async request => listFxQuotes(pool, requireActor(request), request.query));
  app.get('/api/fx/coverage', async (request, reply) => {
    const report = await readFxCoverage(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="cobertura-cambial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fx/coverage/comparison', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => compareFxCoverage(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-fontes-cambiais.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fx/quotes/export', async (request, reply) => {
    const report = await exportFxQuotes(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="historico-cotacoes-cambiais.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fx/quotes/:id/export', async (request, reply) => {
    const report = await exportFxQuoteDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-cotacao-cambial.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fx/quotes/:id/comparison', async (request, reply) => {
    const report = await compareFxQuoteVersion(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-versoes-cambiais.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/fx/quotes', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const quote = await mutate(request, actor, { module: 'fx', action: 'create', payload }, client => createFxQuote(client, actor, payload));
    return reply.code(201).send({ quote });
  });
  app.post('/api/fx/quotes/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { decision, reason } = bodyObject(request);
    const quote = await mutate(request, actor, { module: 'fx', id, decision, reason }, client => reviewFxQuote(client, actor, id, { decision, reason }));
    return { quote };
  });
  app.post('/api/fx/conversions', async request => ({ conversion: await convertFx(pool, requireActor(request), bodyObject(request)) }));

  app.get('/api/regulatory/changes', async request => listRegulatoryChangeRegistry(pool, requireActor(request), request.query));
  app.get('/api/regulatory/changes/export', async (request, reply) => {
    const report = await exportRegulatoryRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="mudancas-regulatorias.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/regulatory/changes/deadlines', async request => {
    return listRegulatoryDeadlines(pool, requireActor(request), request.query);
  });
  app.get('/api/regulatory/changes/deadlines/export', async (request, reply) => {
    const report = await exportRegulatoryDeadlines(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-prazos-regulatorios.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/regulatory/changes/:id', async (request, reply) => {
    const change = await getRegulatoryChange(pool, requireActor(request), request.params.id, request.query);
    if (request.query.actions === '1') reply.header('Cache-Control', 'private, no-store');
    return { change };
  });
  app.get('/api/regulatory/changes/:id/export', async (request, reply) => {
    const report = await exportRegulatoryChangeDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-mudanca-regulatoria.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/regulatory/changes/:id/review-comparison', async (request, reply) => {
    const report = await compareRegulatoryReviewCycles(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="ciclos-revisao-regulatoria.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/regulatory/changes', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const change = await mutate(request, actor, { module: 'regulatory', action: 'create', payload },
      client => createRegulatoryChange(client, actor, payload));
    return reply.code(201).send({ change });
  });
  app.post('/api/regulatory/changes/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const change = await mutate(request, actor, { module: 'regulatory', id, action, payload },
      client => actOnRegulatoryChange(client, actor, id, action, payload));
    return { change };
  });

  const taxRuleFilters = ({ query }) => ({ ruleKey: query.ruleKey, cursor: query.cursor, status: query.status });
  app.get('/api/tax-rules', async request => listTaxRules(pool, requireActor(request), taxRuleFilters(request)));
  app.get('/api/tax-rules/export', async (request, reply) => {
    const report = await exportTaxRules(pool, requireActor(request), taxRuleFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="regras-tributarias-sinteticas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/tax-rules/:id/comparison', async (request, reply) => {
    const report = await compareTaxRuleVersion(pool, requireActor(request), request.params.id, {
      baseMinor: request.query.baseMinor, baselineVersion: request.query.baselineVersion,
    });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-versao-tributaria.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const publicationPath = '/api/tax-rules/publications';
  app.get(publicationPath, async (request, reply) => {
    const report = await listTaxCatalogPublications(pool, requireActor(request), request.query);
    if (request.query.reviewAction === '1') reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get(`${publicationPath}/export`, async (request, reply) => {
    const report = await exportTaxCatalogPublications(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="publicacoes-catalogo-tributario-teste.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${publicationPath}/:id/export`, async (request, reply) => {
    const report = await exportTaxCatalogPublicationDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-publicacao-tributaria-teste.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(publicationPath, async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const publication = await mutate(request, actor, { module: 'tax-catalog-publication', action: 'create', payload },
      client => createTaxCatalogPublication(client, actor, payload));
    return reply.code(201).send({ publication });
  });
  app.post(`${publicationPath}/:id/review`, async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const publication = await mutate(request, actor, { module: 'tax-catalog-publication', action: 'review', id, payload },
      client => reviewTaxCatalogPublication(client, actor, id, payload));
    return { publication };
  });
  app.post('/api/tax-rules', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const rule = await mutate(request, actor, { module: 'tax-rule', action: 'create', payload }, client => createTaxRule(client, actor, payload));
    return reply.code(201).send({ rule });
  });
  app.post('/api/tax-rules/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { decision, reason } = bodyObject(request);
    const rule = await mutate(request, actor, { module: 'tax-rule', id, decision, reason }, client => reviewTaxRule(client, actor, id, { decision, reason }));
    return { rule };
  });
  app.post('/api/tax-rules/:id/simulate', async request => ({
    trace: await simulateTaxRule(pool, requireActor(request), request.params.id, bodyObject(request)),
  }));

  app.get('/api/fiscal/outbound/eligible-invoices', async request => ({ invoices: await listEligibleOutboundInvoices(pool, requireActor(request)) }));
  app.get('/api/fiscal/outbound/drafts', async request => readOutboundFiscalDraftPage(pool, requireActor(request), request.query));
  app.get('/api/fiscal/outbound/drafts/export', async (request, reply) => {
    const report = await exportOutboundFiscalDraftRegistry(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="rascunhos-fiscais-saida.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/outbound/drafts/:id/export', async (request, reply) => {
    const report = await exportOutboundFiscalDraftDossier(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-preparacao-fiscal-saida.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/outbound/drafts/:id/comparison', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => inspectOutboundFiscalDraft(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    reply.header('Cache-Control', 'private, no-store');
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-preparacao-fiscal-saida.json"');
    return reply.send(report);
  });
  app.post('/api/fiscal/outbound/drafts', async (request, reply) => {
    const actor = requireActor(request);
    const { saleId, invoiceId } = bodyObject(request);
    const draft = await mutate(request, actor, { module: 'fiscal-out', action: 'create', saleId, invoiceId },
      client => createOutboundFiscalDraft(client, actor, { saleId, invoiceId }));
    return reply.code(201).send({ draft });
  });
  app.post('/api/fiscal/outbound/drafts/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason } = bodyObject(request);
    const draft = await mutate(request, actor, { module: 'fiscal-out', id, action, reason },
      client => actOnOutboundFiscalDraft(client, actor, id, action, { reason }));
    return { draft };
  });

  app.get('/api/privacy/requests', async (request, reply) => {
    const report = await listPrivacyRequestPage(pool, requireActor(request, { privacy: true }), request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/privacy/requests/export', async (request, reply) => {
    const report = await exportPrivacyRequestRegistry(pool, requireActor(request, { privacy: true }), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="solicitacoes-privacidade.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/privacy/requests/:id', async request => ({ request: await getPrivacyRequest(pool, requireActor(request, { privacy: true }), request.params.id) }));
  app.get('/api/privacy/requests/:id/export', async (request, reply) => {
    const report = await exportPrivacyRequestDossier(pool, requireActor(request, { privacy: true }), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="trilha-solicitacao-privacidade.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/privacy/requests', async (request, reply) => {
    const actor = requireActor(request, { privacy: true });
    const payload = privacyPayload(bodyObject(request), ['externalReference', 'requestType', 'receivedDate', 'targetDate']);
    const record = await mutate(request, actor, { module: 'privacy', action: 'create', payload }, client => createPrivacyRequest(client, actor, payload));
    return reply.code(201).send({ request: record });
  });
  app.post('/api/privacy/requests/:id/actions/:action', async request => {
    const actor = requireActor(request, { privacy: true });
    const { id, action } = request.params;
    const payload = privacyPayload(bodyObject(request), ['effectiveDate', 'evidenceReference', 'verificationOutcome', 'decision']);
    const record = await mutate(request, actor, { module: 'privacy', id, action, payload }, client => actOnPrivacyRequest(client, actor, id, action, payload));
    return { request: record };
  });

  app.get('/api/sped/ecd/preflight', async (request, reply) => {
    const report = await buildEcdPreflight(pool, requireActor(request), request.query);
    reply.header('Cache-Control', 'private, no-store');
    if (request.query.download === '1') {
      reply.header('Content-Disposition', `attachment; filename="conferencia-contabil-${report.period}.json"`);
    }
    return { report };
  });

  app.get('/api/sped/ecd/company-preflight', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => buildCompanyEcdPreflight(client, actor, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', `attachment; filename="conferencia-empresa-${report.period}.json"`);
    return reply.header('Cache-Control', 'private, no-store').send({ report });
  });

  app.get('/api/fiscal/services', async request => listServiceFiscalRegistry(pool, requireActor(request), request.query));
  app.get('/api/fiscal/services/drafts/export', async (request, reply) => {
    const report = await exportServiceFiscalDrafts(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="preparacoes-fiscais-servicos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/services/drafts/:id/preflight', async (request, reply) => {
    const report = await inspectServiceFiscalDraft(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="pre-conferencia-servicos.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/services/drafts/:id/dossier', async (request, reply) => {
    const report = await getServiceFiscalDraftDossier(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="dossie-preparacao-fiscal-servicos.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/fiscal/services/profiles/export', async (request, reply) => {
    const report = await exportServiceFiscalProfiles(pool, requireActor(request));
    return reply.header('Content-Disposition', 'attachment; filename="perfis-municipais-servicos-teste.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  for (const [segment, label, create] of [['profiles', 'profile', createServiceFiscalProfile], ['drafts', 'draft', createServiceFiscalDraft]]) {
    app.post(`/api/fiscal/services/${segment}`, async (request, reply) => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const record = await mutate(request, actor, { module: 'service-fiscal', segment, payload }, client => create(client, actor, payload));
      return reply.code(201).send({ [label]: record });
    });
  }
  app.post('/api/fiscal/services/drafts/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason } = bodyObject(request);
    const draft = await mutate(request, actor, { module: 'service-fiscal', id, action, reason },
      client => actOnServiceFiscalDraft(client, actor, id, action, { reason }));
    return { draft };
  });

  app.get('/api/rollout/waves', async request => ({
    waves: await listRolloutWaves(pool, requireActor(request), { status: request.query.status }),
  }));
  app.get('/api/rollout/waves/export', async (request, reply) => {
    const report = await exportRolloutWaveRegistry(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="ondas-implantacao.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/rollout/evidence-attestation-worklist', async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listEvidenceAttestationWorklist(client, actor, request.query), { consistentSnapshot: true });
  });
  app.get('/api/rollout/evidence-attestation-worklist/export', async (request, reply) => {
    const actor = requireActor(request);
    const page = await transaction(pool, client => exportEvidenceAttestationWorklist(client, actor, request.query), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="fila-conferencia-corte.json"')
      .header('Cache-Control', 'private, no-store').send(page);
  });
  app.get('/api/rollout/waves/:id', async request => ({ wave: await getRolloutWave(pool, requireActor(request), request.params.id) }));
  app.get('/api/rollout/waves/:id/closure-readiness', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => getWaveClosureReadiness(client, actor, request.params.id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="prontidao-conclusao-onda.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/rollout/waves/:id/evidence-bundle', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const bundle = await transaction(pool, client => getCutoverEvidenceBundle(client, actor, id), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', `attachment; filename="dossie-corte-${bundle.wave.id}.json"`);
    return { bundle };
  });
  app.get('/api/rollout/waves/:id/pilot-acceptance-readiness', async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => readPilotAcceptanceReadiness(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="prontidao-aceite-piloto.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  const branchPilotAcceptancesPath = '/api/rollout/pilot-acceptances';
  const branchPilotAcceptances = async (request, reply, download = false) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => listBranchPilotAcceptances(client, actor, request.query), { consistentSnapshot: true });
    if (download) reply.header('Content-Disposition', 'attachment; filename="aceites-piloto-filial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  };
  app.get(branchPilotAcceptancesPath, branchPilotAcceptances);
  app.get(`${branchPilotAcceptancesPath}/export`, (request, reply) => branchPilotAcceptances(request, reply, true));
  const pilotAcceptancesPath = '/api/rollout/waves/:id/pilot-acceptances';
  app.get(pilotAcceptancesPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const report = request.query.validity === undefined ? await listPilotAcceptances(pool, actor, id, request.query)
      : await transaction(pool, client => listPilotAcceptances(client, actor, id, request.query), { consistentSnapshot: true });
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="aceites-internos-piloto.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(pilotAcceptancesPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const acceptance = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'rollout-pilot-acceptance', id, payload },
      client => recordPilotAcceptance(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).header('Cache-Control', 'private, no-store').send({ acceptance });
  });
  const attestationPath = '/api/rollout/waves/:id/evidence-attestations';
  app.get(attestationPath, async (request, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(
      await listEvidenceAttestations(pool, requireActor(request), request.params.id, request.query)));
  app.get(`${attestationPath}/export`, async (request, reply) => {
    const history = await exportEvidenceAttestations(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="historico-conferencias-corte.json"')
      .header('Cache-Control', 'private, no-store').send(history);
  });
  const comparisonPath = `${attestationPath}/:attestationId/comparison`;
  const loadAttestationComparison = request => {
    const actor = requireActor(request);
    const { id, attestationId } = request.params;
    return transaction(pool, client => compareEvidenceAttestation(client, actor, id, attestationId), { consistentSnapshot: true });
  };
  app.get(comparisonPath, async request => ({ comparison: await loadAttestationComparison(request) }));
  app.get(`${comparisonPath}/export`, async (request, reply) => {
    const comparison = await loadAttestationComparison(request);
    return reply.header('Content-Disposition', `attachment; filename="comparacao-conferencia-corte-${comparison.attestationId}.json"`)
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, comparison });
  });
  app.get(`${attestationPath}/:attestationId`, async (request, reply) => {
    const { id, attestationId } = request.params;
    const attestation = await getEvidenceAttestation(pool, requireActor(request), id, attestationId);
    if (request.query.download === '1') reply.header('Content-Disposition', `attachment; filename="ateste-corte-${attestation.id}.json"`);
    return { attestation };
  });
  app.post(attestationPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const attestation = await idempotentMutation(pool, actor, idempotencyKey(request), { module: 'rollout-evidence-attestation', action: 'create', id, payload },
      client => createEvidenceAttestation(client, actor, id, payload), { consistentSnapshot: true });
    return reply.code(201).send({ attestation });
  });
  app.post(`${attestationPath}/:attestationId/review`, async request => {
    const actor = requireActor(request);
    const { id, attestationId } = request.params;
    const payload = bodyObject(request);
    const attestation = await mutate(request, actor, { module: 'rollout-evidence-attestation', action: 'review', id, attestationId, payload },
      client => reviewEvidenceAttestation(client, actor, id, attestationId, payload));
    return { attestation };
  });
  const parallelRunFilters = ({ query: {
    from, to, registeredFrom, registeredTo, reviewedFrom, reviewedTo, status, revision, reconciliation, metric, metricResult, cursor, limit,
  } }) => ({ from, to, registeredFrom, registeredTo, reviewedFrom, reviewedTo, status, revision, reconciliation, metric, metricResult, cursor, limit });
  app.get('/api/rollout/waves/:id/parallel-run', async request =>
    getParallelRun(pool, requireActor(request), request.params.id, parallelRunFilters(request)));
  app.get('/api/rollout/waves/:id/parallel-run/export', async (request, reply) => {
    const report = await exportParallelRun(pool, requireActor(request), request.params.id, parallelRunFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="operacao-paralela.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/rollout/waves/:id/parallel-run/observations/:observationId/comparison', async (request, reply) => {
    const { id, observationId } = request.params;
    const report = await compareParallelObservation(pool, requireActor(request), id, observationId);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-revisoes-operacao-paralela.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/rollout/waves/:id/parallel-run/authorization-audit', async (request, reply) => {
    const report = await auditParallelCutover(pool, requireActor(request), request.params.id);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="conferencia-autorizacao-corte.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post('/api/rollout/waves/:id/parallel-run/observations', async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const observation = await mutate(request, actor, { module: 'rollout-parallel', action: 'observe', id, payload },
      client => createParallelObservation(client, actor, id, payload));
    return reply.code(201).send({ observation });
  });
  app.post('/api/rollout/waves/:id/parallel-run/observations/:observationId/review', async request => {
    const actor = requireActor(request);
    const { id, observationId } = request.params;
    const payload = bodyObject(request);
    const observation = await mutate(request, actor, { module: 'rollout-parallel', action: 'review', id, observationId, payload },
      client => reviewParallelObservation(client, actor, id, observationId, payload));
    return { observation };
  });
  app.post('/api/rollout/waves/:id/parallel-run/authorize', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const cutover = await mutate(request, actor, { module: 'rollout-parallel', action: 'authorize', id, payload },
      client => authorizeParallelCutover(client, actor, id, payload));
    return { cutover };
  });
  const rehearsalPath = '/api/rollout/waves/:id/rehearsals';
  const rehearsalFilters = ({ query }) => ({ status: query.status, outcome: query.outcome, reference: query.reference,
    failureCause: query.failureCause, diagnosis: query.diagnosis, reviewActions: query.reviewActions,
    asOf: query.asOf, createdFrom: query.createdFrom, createdTo: query.createdTo, limit: query.limit, cursor: query.cursor });
  app.get(rehearsalPath, async (request, reply) => {
    const filters = rehearsalFilters(request);
    const report = await listCutoverRehearsals(pool, requireActor(request), request.params.id, filters);
    if (filters.reviewActions) reply.header('Cache-Control', 'private, no-store');
    return report;
  });
  app.get(`${rehearsalPath}/export`, async (request, reply) => {
    const report = await exportCutoverRehearsals(pool, requireActor(request), request.params.id, rehearsalFilters(request));
    return reply.header('Content-Disposition', 'attachment; filename="ensaios-corte-retorno.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${rehearsalPath}/:rehearsalId/comparison`, async (request, reply) => {
    const { id, rehearsalId } = request.params;
    const report = await compareCutoverRehearsal(pool, requireActor(request), id, rehearsalId, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-ensaios-corte-retorno.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(rehearsalPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const rehearsal = await mutate(request, actor, { module: 'rollout-rehearsals', action: 'create', id, payload },
      client => createCutoverRehearsal(client, actor, id, payload));
    return reply.code(201).send({ rehearsal });
  });
  app.post(`${rehearsalPath}/:rehearsalId/review`, async request => {
    const actor = requireActor(request);
    const { id, rehearsalId } = request.params;
    const payload = bodyObject(request);
    const rehearsal = await mutate(request, actor, { module: 'rollout-rehearsals', action: 'review', id, rehearsalId, payload },
      client => reviewCutoverRehearsal(client, actor, id, rehearsalId, payload));
    return { rehearsal };
  });
  const windowPath = '/api/rollout/waves/:id/cutover-windows';
  app.get(windowPath, async (request, reply) => {
    if (request.query.reviewAction === '1') reply.header('Cache-Control', 'private, no-store');
    return listCutoverWindows(pool, requireActor(request), request.params.id, request.query);
  });
  app.get(`${windowPath}/export`, async (request, reply) => {
    const report = await exportCutoverWindows(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="janelas-comunicacao-corte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(windowPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const window = await mutate(request, actor, { module: 'rollout-cutover-windows', action: 'create', id, payload },
      client => createCutoverWindow(client, actor, id, payload));
    return reply.code(201).send({ window });
  });
  app.post(`${windowPath}/:windowId/review`, async request => {
    const actor = requireActor(request);
    const { id, windowId } = request.params;
    const payload = bodyObject(request);
    const window = await mutate(request, actor, { module: 'rollout-cutover-windows', action: 'review', id, windowId, payload },
      client => reviewCutoverWindow(client, actor, id, windowId, payload));
    return { window };
  });
  const supportPath = '/api/rollout/waves/:id/support';
  app.get('/api/rollout/support/overview', async (request, reply) => {
    const report = await readBranchRolloutSupport(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="pendencias-pos-corte-filial.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(supportPath, async request => listRolloutSupport(pool, requireActor(request), request.params.id, request.query));
  app.get(`${supportPath}/trend`, async (request, reply) => {
    const report = await readRolloutSupportTrend(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="evolucao-pos-corte.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${supportPath}/export`, async (request, reply) => {
    const report = await exportRolloutSupport(pool, requireActor(request), request.params.id, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="ocorrencias-pos-corte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(supportPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const issue = await mutate(request, actor, { module: 'rollout-support', action: 'create', id, payload },
      client => createRolloutSupportIssue(client, actor, id, payload));
    return reply.code(201).send({ issue });
  });
  app.post(`${supportPath}/:issueId/actions/:action`, async request => {
    const actor = requireActor(request);
    const { id, issueId, action } = request.params;
    const { reason, evidenceReference } = bodyObject(request);
    const payload = { action, reason, evidenceReference };
    const issue = await mutate(request, actor, { module: 'rollout-support', id, issueId, payload },
      client => actOnRolloutSupportIssue(client, actor, id, issueId, payload));
    return { issue };
  });
  const rolloutExceptionPath = '/api/rollout/waves/:id/exceptions';
  app.get(rolloutExceptionPath, async request => {
    const actor = requireActor(request);
    return transaction(pool, client => listRolloutExceptions(client, actor, request.params.id, request.query), { consistentSnapshot: true });
  });
  app.get(`${rolloutExceptionPath}/export`, async (request, reply) => {
    const actor = requireActor(request);
    const report = await transaction(pool, client => exportRolloutExceptions(client, actor, request.params.id, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="decisoes-excecao-corte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${rolloutExceptionPath}/:exceptionId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, exceptionId } = request.params;
    const report = await transaction(pool, client => exportRolloutExceptionDossier(client, actor, id, exceptionId, request.query),
      { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-decisao-excecao-corte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(rolloutExceptionPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const exception = await mutate(request, actor, { module: 'rollout-exception', action: 'create', id, payload },
      client => createRolloutException(client, actor, id, payload));
    return reply.code(201).send({ exception });
  });
  app.post(`${rolloutExceptionPath}/:exceptionId/review`, async request => {
    const actor = requireActor(request);
    const { id, exceptionId } = request.params;
    const payload = bodyObject(request);
    const exception = await mutate(request, actor, { module: 'rollout-exception', action: 'review', id, exceptionId, payload },
      client => reviewRolloutException(client, actor, id, exceptionId, payload));
    return { exception };
  });
  app.post('/api/rollout/waves', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const wave = await mutate(request, actor, { module: 'rollout', action: 'create', payload }, client => createRolloutWave(client, actor, payload));
    return reply.code(201).send({ wave });
  });
  app.post('/api/rollout/waves/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const wave = await mutate(request, actor, { module: 'rollout', id, action, payload }, client => actOnRolloutWave(client, actor, id, action, payload));
    return { wave };
  });
}
