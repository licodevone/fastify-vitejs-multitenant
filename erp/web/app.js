import { renderGovernance, renderHr, renderTransport } from './enterprise.js';
import { renderHrStaffingComparison, renderHrStaffingHistory, renderHrStaffingMovements, renderHrStaffingSummary } from './hr-staffing-summary.js';
import { renderAccountingCorrections, renderBudgets, renderConsolidation, renderFixedAssets, renderLiquidityPlans } from './finance-pilot.js';
import { renderBank, renderFx, renderRegulatory } from './review-pilot.js';
import { renderFiscalOutbound, renderPrivacy, renderTaxRules } from './compliance.js';
import { renderEcdPreflight, renderRollout, renderServiceFiscal } from './rollout-pilot.js';
import { renderDemandBacktest } from './demand-backtest.js';
import { renderMaintenanceDeadlines } from './maintenance-deadlines.js';
import { renderMaintenancePlanCoverage } from './maintenance-plan-coverage.js';
import { renderMaintenanceDowntime, renderMaintenanceOrderWorklist } from './maintenance-order-worklist.js';
import { renderSupplierDeliveryWorklist } from './supplier-delivery-worklist.js';
import { renderPurchaseReceiptReview } from './purchase-receipt-review.js';
import { renderMaintenancePartCostEvidence } from './maintenance-part-cost-evidence.js';
import { renderMaintenancePartCostBasis, renderMaintenancePartCostBasisQueue } from './maintenance-part-cost-basis.js';
import { renderMaintenancePartPostingPreview } from './maintenance-part-posting-preview.js';
import { renderMaintenancePartPostingDrafts, renderMaintenancePartPostingDraftQueue } from './maintenance-part-posting-drafts.js';
import { renderMaintenancePartAccountMappings } from './maintenance-part-account-mappings.js';
import { renderSupplierCorrectiveActions } from './supplier-corrective-actions.js';
import { renderSupplierCorrectiveActionSummary } from './supplier-corrective-action-summary.js';
import { renderPurchaseQuarantineSampling } from './purchase-quarantine-sampling.js';
import { renderPurchaseQuarantineSamplingReport } from './purchase-quarantine-sampling-report.js';
import { renderInventoryAdjustmentPostingRules, renderInventoryAdjustmentReview,
  renderInventoryValuationReconciliationQueue } from './inventory-adjustment-review.js';
import { renderProductionLotStockQueue } from './production-lot-stock-queue.js';
import { renderProductionRouteWorklist } from './production-route-worklist.js';
import { renderStockLocationCoverage } from './stock-location-coverage.js';
import { renderProjectIndirectCosts } from './project-indirect-costs.js';
import { renderServiceEscalationQueue } from './service-escalation-queue.js';
import { renderTransferredLotTrace } from './transferred-lot-trace.js';
import { buildProjectLookup, renderProjectMilestoneDeadlines } from './project-milestone-deadlines.js';
import { renderMilestoneAcceptance } from './milestone-acceptance.js';
import { renderControlCheckQueue } from './control-check-queue.js';
import { renderControlTestSchedules } from './control-test-schedules.js';
import { renderCarrierPerformance } from './carrier-performance.js';
import { renderTransportLoadDeadlines } from './transport-load-deadlines.js';
import { renderCustodyIssues } from './custody-issues.js';
import { renderCustodyIssueReversals } from './custody-issue-reversals.js';
import { renderControlTestRecurrences } from './control-test-recurrences.js';
import { renderProjectFinancialOverview } from './project-financial-overview.js';
import { renderProjectBudgetRevisions } from './project-budget-revisions.js';
import { renderCustodyReconciliation } from './custody-reconciliation.js';
import { renderSalesReturnsReview } from './sales-returns-review.js';
import { downloadJson, renderCrossBorderPreflight, renderOpeningStock, renderOpeningStockReconciliations, renderPayroll, renderTransportFiscal } from './migration-pilot.js';
import { renderDemandForecast, renderDispatchPacking, renderMaintenanceAssetLinks, renderMaintenanceParts, renderMaintenancePlans, renderMaintenanceReversalQueue, renderManufacturingCapacity,
  renderManufacturingRoutings, renderProductionLots, renderProductionSchedule, renderProductionLotQuality, renderProductionLotStock,
  renderPurchaseQuarantine, renderQualitySpecifications, renderReplenishmentPurchaseProposals, renderReplenishmentProposals, renderRouteExecution, renderShipmentBillingCoverage, renderShipmentPackaging, renderStockMovements,
  renderStockLocations, renderStockSerials, renderStockTransfers } from './operations-worklists.js';
import { renderAccessReviews, renderCommercialContacts, renderCommercialQuotations, renderCustomerPortal, renderCustomerPortalGrant, renderQuotationsForSale,
  renderServiceLevelPolicies, renderServiceTickets } from './access-and-contacts.js';

const select = (id) => document.getElementById(id);
const state = { actor: null, purchases: [], selected: null, command: null, loading: true, selectionVersion: 0,
  view: "compras", sales: [], selectedSale: null, stock: [], inventoryCounts: { counts: [] }, accounting: null, accountingPeriod: null, treasury: null, catalog: null, bills: [] };
const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const money = (minor = 0) => currency.format(minor / 100);
const accountingLabels = { close: "Fechar período", reopen: "Reabrir período" };
const roleLabels = {
  requester: "Solicitação",
  approver: "Aprovação",
  warehouse: "Almoxarifado",
  accounts: "Contas a pagar",
  treasury: "Tesouraria",
  controller: "Controladoria",
  accounting_manager: "Gerência contábil", master_data: "Cadastros mestres",
  sales: "Vendas", sales_manager: "Gestão de vendas", billing: "Faturamento",
  manufacturing_planner: "Planejamento de produção", manufacturing_manager: "Gestão da produção",
  production_operator: "Produção", quality_inspector: "Inspeção", quality_manager: "Gestão da qualidade",
  quality_operator: "Tratamento de qualidade", maintenance_planner: "Planejamento de manutenção", maintenance_technician: "Manutenção técnica",
  project_manager: "Gestão de projetos", project_member: "Equipe de projeto", crm_agent: "Atendimento comercial", crm_manager: "Gestão de relacionamento",
  operations: "Operação técnica",
  hr_manager: "Gestão de pessoas", hr_reader: "Consulta de RH", transport_dispatcher: "Despacho", transport_receiver: "Entrega",
  risk_owner: "Responsável de risco", risk_reviewer: "Revisão de riscos",
  budget_manager: "Gestão orçamentária", budget_approver: "Aprovação de orçamento", asset_registrar: "Cadastro patrimonial",
  asset_manager: "Gestão patrimonial", group_controller: "Controladoria do grupo", group_reviewer: "Revisão do grupo",
  fx_maker: "Cadastro de câmbio", fx_checker: "Revisão de câmbio", regulatory_analyst: "Análise regulatória",
  regulatory_reviewer: "Revisão regulatória", regulatory_release: "Registro de ativação",
  tax_rule_maker: "Cadastro de regra fiscal", tax_rule_checker: "Revisão de regra fiscal", fiscal_reviewer: "Revisão fiscal de saída",
  privacy_intake: "Recepção de privacidade", privacy_officer: "Verificação de privacidade",
  privacy_decider: "Decisão de privacidade", privacy_closer: "Encerramento de privacidade",
  rollout_planner: "Planejamento de implantação", rollout_approver: "Revisão de implantação",
  payroll_preparer: "Preparação de folha", payroll_officer: "Revisão de folha",
  access_review_requester: "Solicitação de revisão de acesso", access_review_reviewer: "Revisão de acesso",
  customer_portal: "Portal do cliente",
  transport_fiscal_preparer: "Preparação fiscal de transporte", transport_fiscal_reviewer: "Revisão fiscal de transporte",
};
const statusLabels = {
  DRAFT: "Rascunho", SUBMITTED: "Em aprovação", APPROVED: "Aprovado", REJECTED: "Rejeitado",
  CANCELLED: "Cancelado", PARTIALLY_RECEIVED: "Recebido em parte", RECEIVED: "Recebido",
  OPEN: "Em aberto", BLOCKED: "Com divergência", PAID: "Quitado", PARTIALLY_PAID: "Pago em parte",
  RECORDED: "Registrado", RECONCILED: "Conciliado", REVERSED: "Estornado",
  CONFIRMED: "Confirmado", PARTIALLY_SHIPPED: "Expedido em parte", SHIPPED: "Expedido",
  SETTLED: "Liquidada", PARTIALLY_COLLECTED: "Recebida em parte", REFUND_DUE: "Com reembolso pendente", RETURNED: "Devolvida",
};
const salesLabels = {
  create: "Nova venda", confirm: "Confirmar pedido", allocate: "Reservar estoque", ship: "Registrar expedição",
  invoice: "Registrar fatura comercial", collect: "Registrar recebimento", return: "Registrar devolução",
  refund: "Registrar reembolso", release: "Liberar reserva", cancel: "Cancelar venda",
  reconcile: "Conciliar recebimento", unreconcile: "Desconciliar recebimento",
};
const views = {
  compras: ["Compras", "Acompanhe pedidos, recebimentos e pagamentos."],
  estoque: ["Estoque", "Consulte os saldos físicos e as reservas da filial."],
  vendas: ["Vendas", "Acompanhe pedidos, expedição e recebimentos comerciais."],
  contabilidade: ["Contabilidade", "Consulte lançamentos e acompanhe o fechamento mensal."],
  tesouraria: ["Tesouraria", "Consulte contas a pagar e a receber por vencimento."],
  cadastros: ["Cadastros", "Gerencie os parceiros e produtos da empresa."],
  manufatura: ["Manufatura", "Revise estruturas de produto e calcule necessidades de materiais."],
  qualidade: ["Qualidade", "Registre inspeções e acompanhe ações corretivas."],
  manutencao: ["Manutenção", "Acompanhe ativos, ordens de serviço e indisponibilidade."],
  projetos: ["Projetos", "Acompanhe orçamentos, marcos e horas aprovadas."],
  "alertas-operacionais": ["Alertas operacionais", "Registre, reconheça e encerre alertas da filial."],
  "entregas-fornecedores": ["Entregas de fornecedores", "Confira prazos e recebimentos dos pedidos aprovados."],
  crm: ["CRM", "Acompanhe oportunidades e seus pedidos de venda."],
  "revisao-acessos": ["Revisão de acessos", "Confira perfis da filial e registre pareceres."],
  "portal-cliente": ["Portal do cliente", "Consulte os pedidos e chamados do perfil de demonstração."],
  "operacoes-internacionais": ["Operações internacionais", "Confira os dados de origem e destino entre Brasil e Portugal."],
  indicadores: ["Indicadores", "Consulte a situação operacional da filial."],
  rh: ["RH", "Organize equipes, posições e histórico de atribuições."],
  transporte: ["Transporte", "Acompanhe despachos, ocorrências e entregas."],
  riscos: ["Riscos", "Registre avaliações, medidas e pareceres operacionais."],
  orcamentos: ["Orçamentos", "Acompanhe limites, reservas e compromissos por centro de custo."],
  patrimonio: ["Patrimônio", "Cadastre ativos e consulte a projeção de depreciação."],
  grupo: ["Grupo", "Consulte o balancete das empresas autorizadas no grupo."],
  extratos: ["Extratos", "Importe lançamentos e concilie saídas com pagamentos da filial."],
  cambio: ["Câmbio", "Registre, revise e consulte cotações por data e fonte."],
  regulatorio: ["Regulatório", "Acompanhe mudanças, evidências e decisões de revisão."],
  "regras-fiscais": ["Regras fiscais", "Cadastre versões sintéticas e compare cenários."],
  "saida-fiscal": ["Saída fiscal", "Prepare dados de saída com base em faturas comerciais."],
  privacidade: ["Privacidade", "Acompanhe a tramitação interna por referência opaca."],
  escrituracao: ["Escrituração", "Confira os movimentos contábeis por período."],
  "servicos-fiscais": ["Serviços fiscais", "Prepare e revise dados de serviços para cenários internos."],
  implantacao: ["Implantação", "Registre critérios e evidências para cada onda."],
  "estoque-inicial": ["Saldos iniciais", "Confira lotes de abertura antes de aplicar quantidades na filial."],
  folha: ["Folha", "Prepare movimentos internos por competência."],
  "fiscal-transporte": ["Fiscal de transporte", "Preserve e revise dados de expedições para conferência interna."],
};
const actionLabels = {
  create: "Nova compra", submit: "Enviar para aprovação", approve: "Aprovar",
  amend: "Revisar pedido", reject: "Rejeitar",
  receive: "Registrar recebimento", invoice: "Registrar nota", resolve: "Resolver divergência",
  pay: "Registrar pagamento", reconcile: "Conciliar pagamento", unreconcile: "Desconciliar pagamento",
  reverse: "Estornar registro", cancel: "Cancelar pedido",
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className = "secondary") {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function feedback(message = "", error = false) {
  const node = select("feedback");
  node.textContent = message;
  node.classList.toggle("error", error);
}

async function api(path, body, key) {
  const options = {};
  if (body !== undefined) {
    options.method = "POST";
    options.body = JSON.stringify(body);
    options.headers = { "Content-Type": "application/json" };
    if (key) options.headers["Idempotency-Key"] = key;
  }
  const response = await fetch(path, options);
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || "A operação não pôde ser concluída.");
  return result;
}

function applySession(session) {
  state.actor = session.actor;
  const personas = session.personas || [];
  state.personas = personas;
  select("persona-area").hidden = !personas.length;
  const profiles = personas.map((person) => {
    const option = element("option", `${person.name} · ${roleLabels[person.role] ?? person.role} · ${person.branchName ?? person.branchId}`);
    option.value = person.id;
    return option;
  });
  select("persona").replaceChildren(...profiles);
  select("persona").value = state.actor.id;
  select("scope").textContent = [state.actor.companyName ?? state.actor.companyId, state.actor.branchName ?? state.actor.branchId].filter(Boolean).join(" / ");
  select("nav-contabilidade").hidden = !canReadAccounting();
  select("nav-tesouraria").hidden = !canReadTreasury();
  select("nav-cadastros").hidden = !canManageCatalog();
  select("nav-manufatura").hidden = !canReadManufacturing();
  select("nav-qualidade").hidden = !canReadQuality();
  select("nav-manutencao").hidden = !canReadMaintenance();
  select("nav-projetos").hidden = !canReadProjects();
  select("nav-crm").hidden = !canReadCrm();
  select("nav-revisao-acessos").hidden = !canReadAccessReviews();
  select("nav-portal-cliente").hidden = !canReadCustomerPortal();
  select("nav-operacoes-internacionais").hidden = !canReadAccounting();
  select("nav-indicadores").hidden = !canReadAccounting();
  select("nav-alertas-operacionais").hidden = !canReadOperationalAlerts();
  select("nav-entregas-fornecedores").hidden = !canReadSupplierDelivery();
  select("nav-rh").hidden = !canReadHr();
  select("nav-transporte").hidden = !canReadTransport();
  select("nav-riscos").hidden = !canReadRisks();
  select("nav-orcamentos").hidden = !canReadBudgets();
  select("nav-patrimonio").hidden = !canReadFixedAssets();
  select("nav-grupo").hidden = !canReadGroup();
  select("nav-extratos").hidden = !canReadBank();
  select("nav-cambio").hidden = !canReadFx();
  select("nav-regulatorio").hidden = !canReadRegulatory();
  select("nav-regras-fiscais").hidden = !canReadTaxRules();
  select("nav-saida-fiscal").hidden = !canReadFiscalOutbound();
  select("nav-privacidade").hidden = !canReadPrivacy();
  select("nav-escrituracao").hidden = !canReadAccounting();
  select("nav-servicos-fiscais").hidden = !canReadFiscalOutbound();
  select("nav-implantacao").hidden = !canReadRollout();
  select("nav-estoque-inicial").hidden = !canReadInventoryCounts();
  select("nav-folha").hidden = !canReadPayroll();
  select("nav-fiscal-transporte").hidden = !canReadTransportFiscal();
  for (const name of ["compras", "estoque", "vendas"]) select(`nav-${name}`).hidden = canReadGroup() || canReadPrivacy() || canReadPayroll()
    || hasDedicatedAccessReview() || canReadCustomerPortal() || state.actor.role === "operations";
  updateCreate();
}

function updateCreate() {
  const action = select("create");
  const sales = state.view === "vendas";
  action.textContent = sales ? salesLabels.create : actionLabels.create;
  action.hidden = !(sales && state.actor?.role === "sales" || state.view === "compras" && state.actor?.role === "requester");
}

async function loadView() {
  const hash = location.hash.slice(1);
  const restricted = { contabilidade: canReadAccounting, tesouraria: canReadTreasury, cadastros: canManageCatalog,
    manufatura: canReadManufacturing, qualidade: canReadQuality, manutencao: canReadMaintenance,
    projetos: canReadProjects, crm: canReadCrm, indicadores: canReadAccounting, rh: canReadHr, transporte: canReadTransport, riscos: canReadRisks,
    orcamentos: canReadBudgets, patrimonio: canReadFixedAssets, grupo: canReadGroup,
    extratos: canReadBank, cambio: canReadFx, regulatorio: canReadRegulatory,
    "regras-fiscais": canReadTaxRules, "saida-fiscal": canReadFiscalOutbound, privacidade: canReadPrivacy,
    escrituracao: canReadAccounting, "servicos-fiscais": canReadFiscalOutbound, implantacao: canReadRollout,
    "estoque-inicial": canReadInventoryCounts, folha: canReadPayroll, "fiscal-transporte": canReadTransportFiscal,
    "revisao-acessos": canReadAccessReviews, "portal-cliente": canReadCustomerPortal, "operacoes-internacionais": canReadAccounting,
    "alertas-operacionais": canReadOperationalAlerts, "entregas-fornecedores": canReadSupplierDelivery };
  const allowed = !Object.hasOwn(restricted, hash) || restricted[hash]();
  const dedicated = canReadGroup() ? "grupo" : canReadPrivacy() ? "privacidade" : canReadPayroll() ? "folha"
    : hasDedicatedAccessReview() ? "revisao-acessos" : canReadCustomerPortal() ? "portal-cliente"
      : state.actor.role === "operations" ? "alertas-operacionais" : null;
  const view = dedicated ?? (Object.hasOwn(views, hash) && allowed ? hash : "compras");
  const version = ++state.selectionVersion;
  state.view = view;
  const [title, subtitle] = views[view];
  document.title = `${title} · Nexo ERP`;
  select("workspace-title").textContent = title;
  select("workspace-subtitle").textContent = subtitle;
  for (const name of Object.keys(views)) {
    const link = select(`nav-${name}`);
    if (name === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  updateCreate();
  const purchases = view === "compras";
  const proposalPanel = select("purchase-proposals");
  proposalPanel.hidden = !purchases || state.actor.role !== "requester";
  const testCoveragePanel = select("nfe-internal-test-coverage");
  testCoveragePanel.hidden = !purchases || !["accounts", "controller"].includes(state.actor.role);
  testCoveragePanel.replaceChildren(...(testCoveragePanel.hidden ? [] : [
    incomingNfeInternalTestCoverage(), incomingNfeInternalTestValidityPage(), incomingNfeInternalTestTrail(),
  ]));
  select("purchase-list").hidden = !purchases;
  select("summary").hidden = !purchases;
  select("alternate-view").hidden = purchases;
  if (purchases) {
    renderDetail();
    const loadProposals = async () => {
      if (proposalPanel.hidden) return;
      proposalPanel.replaceChildren(element("p", "Consultando sugestões de compra…"));
      try {
        const registry = await api("/api/planning/proposals/purchases?limit=50");
        if (version === state.selectionVersion) renderReplenishmentPurchaseProposals(proposalPanel, registry, {
          api, element, field, button, makeTable, openOperationalForm, purchaseNumber, partnerPicker, asMinor, accountingMoney,
        });
      } catch (error) {
        if (version === state.selectionVersion) proposalPanel.textContent = error.message;
      }
    };
    await Promise.all([reloadPurchases(), loadProposals()]);
    return;
  }
  select("detail").hidden = true;
  select("alternate-view").replaceChildren(element("p", "Carregando…", "empty"));
  if (view === "contabilidade") {
    await loadAccounting(version);
  } else if (view === "tesouraria") {
    await loadTreasury(version, { ...state.treasury?.filters, ...(state.treasury?.asOf ? { asOf: state.treasury.asOf } : {}) });
  } else if (view === "cadastros") {
    await loadCatalog(version);
  } else if (view === "manufatura") {
    const [{ bills }, productionPage, policyRegistry, proposalRegistry, { routings }, productionResources] = await Promise.all([
      state.actor.role === "production_operator" ? { bills: [] } : api("/api/manufacturing/boms"), api("/api/production/orders?limit=100"),
      canPlanMaterials() ? api("/api/planning/policies") : { policies: [] },
      canPlanMaterials() ? api("/api/planning/proposals?limit=50") : { proposals: [] },
      canPlanMaterials() ? api("/api/manufacturing/routings") : { routings: [] },
      canPlanMaterials() ? api("/api/planning/resources") : { resources: [] },
    ]);
    if (version !== state.selectionVersion) return;
    state.bills = bills;
    state.production = productionPage.orders;
    state.productionPage = productionPage;
    state.materialPolicies = policyRegistry;
    state.replenishmentProposals = proposalRegistry;
    state.manufacturingRoutings = routings;
    state.productionResources = productionResources;
  } else if (view === "qualidade") {
    const [inspectionPage, { orders }, specifications] = await Promise.all([
      api("/api/quality/inspections?limit=100&assignmentScope=ALL"), state.actor.role === "quality_inspector" ? api("/api/quality/inspectable-orders") : { orders: [] },
      api("/api/quality/specifications?summary=1"),
    ]);
    if (version !== state.selectionVersion) return;
    state.quality = { ...inspectionPage, orders, specifications };
  } else if (view === "manutencao") {
    const [assets, orders, plans, assetLinks, eligibleAssets] = await Promise.all([
      api("/api/maintenance/assets"), api("/api/maintenance/orders"), api("/api/maintenance/plans"), api("/api/maintenance/asset-links"),
      state.actor.role === "maintenance_planner" ? api("/api/maintenance/asset-links/eligible-assets") : { assets: [] },
    ]);
    if (version !== state.selectionVersion) return;
    state.maintenance = { assets, orders, plans, assetLinks, eligibleAssets };
  } else if (view === "projetos") {
    const { projects } = await api("/api/projects");
    if (version !== state.selectionVersion) return;
    state.projects = projects;
  } else if (view === "crm") {
    const [opportunityRegistry, contacts, quotations, serviceTickets, serviceLevels, portalGrant] = await Promise.all([
      api("/api/crm/opportunities?limit=100"), api("/api/crm/contacts"), api("/api/crm/quotations"), api("/api/crm/service-tickets?limit=50"), api("/api/crm/service-levels"),
      state.actor.role === "crm_manager" ? api("/api/crm/customer-portal/grant") : null,
    ]);
    if (version !== state.selectionVersion) return;
    state.opportunityRegistry = opportunityRegistry;
    state.commercialContacts = contacts;
    state.commercialQuotations = quotations;
    state.serviceTickets = serviceTickets;
    state.serviceLevels = serviceLevels;
    state.portalGrant = portalGrant;
  } else if (view === "portal-cliente") {
    const data = await api("/api/customer-portal");
    if (version !== state.selectionVersion) return;
    state.customerPortal = data;
  } else if (view === "operacoes-internacionais") {
    const [data, evidence] = await Promise.all([api("/api/localization/cross-border/sources"), api("/api/localization/cross-border/evidence?limit=100&summarizeIssues=1")]);
    if (version !== state.selectionVersion) return;
    state.crossBorderSources = { ...data, evidence };
  } else if (view === "revisao-acessos") {
    const [{ grants }, registry] = await Promise.all([api("/api/access-review/grants"),
      api("/api/access-review/reviews?limit=50&evidenceAction=1&verificationAction=1")]);
    if (version !== state.selectionVersion) return;
    state.accessReview = { grants, registry };
  } else if (view === "indicadores") {
    const { analytics } = await api("/api/analytics/operations");
    if (version !== state.selectionVersion) return;
    state.analytics = analytics;
  } else if (view === "alertas-operacionais") {
    const registry = await api("/api/ops/alerts?alertActions=1");
    if (version !== state.selectionVersion) return;
    state.operationalAlerts = registry;
  } else if (view === "rh") {
    const registry = await api("/api/hr/registry?limit=50");
    if (version !== state.selectionVersion) return;
    state.hr = registry;
  } else if (view === "transporte") {
    const dispatcher = state.actor.role === "transport_dispatcher";
    const [registry, { shipments }, { carriers }, loads, loadRecords] = await Promise.all([api("/api/transport/records?limit=50"),
      dispatcher ? api("/api/transport/eligible-shipments") : { shipments: [] },
      dispatcher ? api("/api/transport/carriers") : { carriers: [] },
      api("/api/transport/loads"),
      dispatcher ? api("/api/transport/loads/eligible-records") : { records: [] },
    ]);
    if (version !== state.selectionVersion) return;
    state.transport = { ...registry, shipments, carriers, loads, loadRecords };
  } else if (view === "riscos") {
    const risks = await api("/api/governance/risks");
    if (version !== state.selectionVersion) return;
    state.governance = risks;
  } else if (["orcamentos", "patrimonio", "grupo"].includes(view)) {
    const endpoints = { orcamentos: "/api/budget/registry?limit=50&approvalAction=1", patrimonio: "/api/assets?limit=50", grupo: "/api/consolidation/groups" };
    const [data, assetLinks] = await Promise.all([api(endpoints[view]),
      view === "patrimonio" && state.actor.role === "asset_manager" ? api("/api/maintenance/asset-links") : null]);
    if (version !== state.selectionVersion) return;
    state.financialView = data;
    state.financialAssetLinks = assetLinks;
  } else if (view === "extratos") {
    const [statementRegistry, { purchases }, { orders }] = await Promise.all([api("/api/bank/statements?accountTotals=1"),
      state.actor.role === "controller" ? api("/api/purchases") : { purchases: [] },
      state.actor.role === "controller" ? api("/api/sales") : { orders: [] },
    ]);
    if (version !== state.selectionVersion) return;
    state.reviewData = { statementRegistry, purchases, orders };
  } else if (["cambio", "regulatorio"].includes(view)) {
    const data = await api(view === "cambio" ? "/api/fx/quotes?limit=50" : "/api/regulatory/changes?limit=100&summary=1&reviewOutcome=ALL");
    if (version !== state.selectionVersion) return;
    state.reviewData = data;
  } else if (view === "saida-fiscal") {
    const [registry, { invoices }] = await Promise.all([api("/api/fiscal/outbound/drafts?limit=50"),
      state.actor.role === "billing" ? api("/api/fiscal/outbound/eligible-invoices") : { invoices: [] },
    ]);
    if (version !== state.selectionVersion) return;
    state.complianceData = { ...registry, invoices };
  } else if (["regras-fiscais", "privacidade"].includes(view)) {
    const data = await api(view === "regras-fiscais" ? "/api/tax-rules" : "/api/privacy/requests?limit=50&stageAge=1&summary=1");
    if (version !== state.selectionVersion) return;
    state.complianceData = data;
  } else if (["servicos-fiscais", "implantacao"].includes(view)) {
    const data = await api(view === "servicos-fiscais" ? "/api/fiscal/services?limit=100" : "/api/rollout/waves");
    if (version !== state.selectionVersion) return;
    state.rolloutPilotData = data;
  } else if (view === "estoque-inicial") {
    const data = await api("/api/stock/opening-batches");
    if (version !== state.selectionVersion) return;
    state.migrationPilotData = data;
  } else if (view === "fiscal-transporte") {
    const [previewRegistry, { sources }, loads] = await Promise.all([api("/api/fiscal/transport/previews"),
      state.actor.role === "transport_fiscal_preparer" ? api("/api/fiscal/transport/sources") : { sources: [] },
      api("/api/fiscal/transport/loads"),
    ]);
    if (version !== state.selectionVersion) return;
    state.migrationPilotData = { ...previewRegistry, sources, loads };
  } else if (view === "estoque") {
    const [stock, inventory] = await Promise.all([api("/api/stock"),
      canReadInventoryCounts() ? api("/api/inventory/counts?limit=50") : { counts: [] }]);
    if (version !== state.selectionVersion) return;
    state.stock = stock.positions;
    state.inventoryCounts = inventory;
  } else if (view === "vendas") {
    const [{ orders }, quotationOrders] = await Promise.all([api("/api/sales"),
      state.actor.role === "sales" ? api("/api/crm/quotations/sale-readiness") : null]);
    if (version !== state.selectionVersion) return;
    state.sales = orders;
    state.quotationOrders = quotationOrders;
  }
  if (version !== state.selectionVersion) return;
  renderAlternate();
}

function renderAlternate() {
  const container = select("alternate-view");
  if (state.view === "contabilidade") {
    renderAccounting(container);
    return;
  }
  if (state.view === "tesouraria") {
    renderTreasury(container);
    return;
  }
  if (state.view === "cadastros") {
    renderCatalog(container);
    return;
  }
  if (state.view === "manufatura") {
    renderManufacturing(container);
    return;
  }
  if (state.view === "qualidade") {
    renderQuality(container);
    return;
  }
  if (state.view === "manutencao") {
    renderMaintenance(container);
    return;
  }
  if (state.view === "projetos") return renderProjects(container);
  if (state.view === "crm") return renderCrm(container);
  if (state.view === "portal-cliente") return renderCustomerPortal(container, state.customerPortal, {
    api, element, makeTable, activityDate, accountingMoney, purchaseNumber, statusText,
  });
  if (state.view === "operacoes-internacionais") return renderCrossBorderPreflight(container, state.crossBorderSources, {
    actor: state.actor, api, element, field, button, makeTable, accountingMoney, statusText, purchaseNumber, openOperationalForm, activityDate,
  });
  if (state.view === "revisao-acessos") return renderAccessReviews(container, {
    actor: state.actor, ...state.accessReview, personas: state.personas, roleLabels, api, element, field, button, makeTable, openOperationalForm, money,
  });
  if (state.view === "indicadores") return renderAnalytics(container);
  if (state.view === "alertas-operacionais") return renderOperationalAlerts(container);
  if (state.view === "entregas-fornecedores") return renderSupplierDelivery(container);
  if (["rh", "transporte", "riscos"].includes(state.view)) {
    const options = { actor: state.actor, personas: state.personas, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney };
    if (state.view === "rh") {
      renderHr(container, { ...options, data: state.hr });
      container.append(renderHrStaffingSummary(options), renderHrStaffingMovements(options, state.hr.teams),
        renderHrStaffingHistory(options, state.hr.teams), renderHrStaffingComparison(options, state.hr.teams));
      return;
    }
    if (state.view === "transporte") {
      renderTransport(container, { ...options, data: state.transport });
      container.append(renderTransportLoadDeadlines(options), renderCarrierPerformance(options));
      return;
    }
    renderGovernance(container, { ...options, data: state.governance });
    container.append(renderControlTestSchedules({ ...options, data: state.governance }), renderControlTestRecurrences(options), renderControlCheckQueue(options));
    return;
  }
  if (["orcamentos", "patrimonio", "grupo"].includes(state.view)) {
    const options = { actor: state.actor, data: state.financialView, api, element, field, button, makeTable,
      openOperationalForm, activityDate, accountingMoney, initialMonth: currentAccountingMonth() };
    if (state.view === "orcamentos") return renderBudgets(container, options);
    if (state.view === "patrimonio") {
      renderFixedAssets(container, options);
      if (state.financialAssetLinks) container.append(renderMaintenanceAssetLinks(state.financialAssetLinks, [], { assets: [] }, options));
      return;
    }
    return renderConsolidation(container, options);
  }
  if (["extratos", "cambio", "regulatorio"].includes(state.view)) {
    const options = { actor: state.actor, data: state.reviewData, api, element, field, button, makeTable, activityDate,
      openOperationalForm, accountingMoney, openBankMatch };
    if (state.view === "extratos") {
      const worklistSelection = state.bankWorklistSelection;
      state.bankWorklistSelection = null;
      renderBank(container, { ...options, worklistSelection });
      container.append(renderSalesReturnsReview({ api, element, field, button, makeTable, accountingMoney }));
      return;
    }
    if (state.view === "cambio") return renderFx(container, options);
    return renderRegulatory(container, options);
  }
  if (["regras-fiscais", "saida-fiscal", "privacidade"].includes(state.view)) {
    const options = { actor: state.actor, data: state.complianceData, api, element, field, button, makeTable, openOperationalForm, accountingMoney };
    if (state.view === "regras-fiscais") return renderTaxRules(container, options);
    if (state.view === "saida-fiscal") return renderFiscalOutbound(container, options);
    return renderPrivacy(container, options);
  }
  if (["escrituracao", "servicos-fiscais", "implantacao"].includes(state.view)) {
    const options = { actor: state.actor, data: state.rolloutPilotData, api, element, field, button, makeTable, openOperationalForm,
      accountingMoney, activityDate, initialMonth: currentAccountingMonth() };
    if (state.view === "escrituracao") return renderEcdPreflight(container, options);
    if (state.view === "servicos-fiscais") return renderServiceFiscal(container, options);
    return renderRollout(container, options);
  }
  if (["estoque-inicial", "folha", "fiscal-transporte"].includes(state.view)) {
    const options = { actor: state.actor, data: state.migrationPilotData, api, element, field, button, makeTable, openOperationalForm,
      initialMonth: state.payrollPeriod ?? currentAccountingMonth(), periodChanged: period => { state.payrollPeriod = period; }, reload: loadView, feedback };
    if (state.view === "estoque-inicial") return renderOpeningStock(container, options);
    if (state.view === "folha") return renderPayroll(container, options);
    return renderTransportFiscal(container, options);
  }
  const heading = element("div", undefined, "panel-head");
  const stock = state.view === "estoque";
  const title = element("h2", stock ? "Posições da filial" : "Pedidos de venda");
  title.id = "alternate-title";
  heading.append(title);
  container.replaceChildren(heading);
  if (stock) {
    if (!state.stock.length) container.append(element("p", "Nenhuma posição de estoque nesta filial.", "empty"));
    else container.append(makeTable(["SKU", "Saldo físico", "Reservado", "Protegido, sem reserva", "Disponível genérico"], state.stock.map((position) =>
      [position.sku, position.onHand, position.reserved, position.lotTracked ?? 0, position.onHand - position.reserved - (position.lotTracked ?? 0)])));
    if (canReadInventoryCounts()) container.append(renderInventoryCounts(), renderProductionLotStockQueue({ api, element, field, makeTable }), renderProductionLotStock({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderStockMovements({
      api, element, field, button, makeTable, activityDate,
    }), renderStockTransfers({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderTransferredLotTrace({ api, element, field, makeTable, activityDate }), renderCustodyIssues({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderCustodyReconciliation({ api, element, field, makeTable }), renderCustodyIssueReversals({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderStockLocationCoverage({ api, element, field, makeTable }), renderStockLocations({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderStockSerials({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }));
    if (state.actor.role === "controller") container.append(renderInventoryAdjustmentReview({
      actor: state.actor, api, element, field, button, makeTable, activityDate, openOperationalForm,
    }),
      renderSupplierCorrectiveActionSummary({ api, element, field, makeTable }));
    if (state.actor.role === "controller") container.append(renderMaintenanceReversalQueue({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderMaintenancePartCostBasisQueue({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate }),
    renderMaintenancePartPostingDraftQueue({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
    if (canReadInventoryCounts()) container.append(renderPurchaseQuarantine({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderPurchaseQuarantineSamplingReport({ api, element, field, makeTable }));
    return;
  }
  if (!state.sales.length) container.append(element("p", "Nenhum pedido de venda nesta filial.", "empty"));
  else container.append(makeTable(["Pedido", "Cliente", "Situação", "Valor"], state.sales.map((order) => [
    button(purchaseNumber(order), () => openSale(order.id), "table-button"),
    order.customer, statusText(order.status), money(order.totalMinor),
  ])));
  if (state.quotationOrders) container.append(renderQuotationsForSale(state.quotationOrders, {
    api, element, field, button, makeTable, accountingMoney, openOperationalForm, purchaseNumber,
  }));
  if (["controller", "treasury", "sales_manager"].includes(state.actor.role)) {
    container.append(renderSalesReturnsReview({ api, element, field, button, makeTable, accountingMoney }));
  }
  renderSale();
}

function canReadAccounting() {
  return ["controller", "accounting_manager"].includes(state.actor?.role);
}

function canReadManufacturing() {
  return ["manufacturing_planner", "manufacturing_manager", "production_operator", "warehouse", "controller"].includes(state.actor?.role);
}

function canReadQuality() { return ["quality_inspector", "quality_manager", "quality_operator"].includes(state.actor?.role); }
function canReadMaintenance() { return ["maintenance_planner", "maintenance_technician"].includes(state.actor?.role); }
function canReadProjects() { return ["project_manager", "project_member", "controller"].includes(state.actor?.role); }
function canReadOperationalAlerts() { return ["operations", "controller"].includes(state.actor?.role); }
function canReadSupplierDelivery() { return ["controller", "accounting_manager", "approver"].includes(state.actor?.role); }
function canReadCrm() { return ["crm_agent", "crm_manager"].includes(state.actor?.role); }
function hasDedicatedAccessReview() { return ["access_review_requester", "access_review_reviewer"].includes(state.actor?.role); }
function canReadAccessReviews() { return hasDedicatedAccessReview() || state.actor?.role === "risk_reviewer"; }
function canReadCustomerPortal() { return state.actor?.role === "customer_portal"; }
function canReadHr() { return ["hr_manager", "hr_reader"].includes(state.actor?.role); }
function canReadTransport() { return ["transport_dispatcher", "transport_receiver"].includes(state.actor?.role); }
function canReadRisks() { return ["risk_owner", "risk_reviewer", "controller"].includes(state.actor?.role); }
function canReadBudgets() { return ["budget_manager", "budget_approver", "controller", "requester"].includes(state.actor?.role); }
function canReadFixedAssets() { return ["asset_registrar", "asset_manager", "accounting_manager"].includes(state.actor?.role); }
function canReadGroup() { return ["group_controller", "group_reviewer"].includes(state.actor?.role); }
function canReadBank() { return ["treasury", "controller"].includes(state.actor?.role); }
function canReadFx() { return ["fx_maker", "fx_checker", "controller", "accounting_manager", "treasury"].includes(state.actor?.role); }
function canReadRegulatory() { return ["regulatory_analyst", "regulatory_reviewer", "regulatory_release"].includes(state.actor?.role); }
function canReadTaxRules() { return ["tax_rule_maker", "tax_rule_checker", "controller", "accounting_manager"].includes(state.actor?.role); }
function canReadFiscalOutbound() { return ["billing", "fiscal_reviewer"].includes(state.actor?.role); }
function canReadPrivacy() { return ["privacy_intake", "privacy_officer", "privacy_decider", "privacy_closer"].includes(state.actor?.role); }
function canReadRollout() { return ["rollout_planner", "rollout_approver"].includes(state.actor?.role); }
function canReadPayroll() { return ["payroll_preparer", "payroll_officer"].includes(state.actor?.role); }
function canReadTransportFiscal() { return ["transport_fiscal_preparer", "transport_fiscal_reviewer"].includes(state.actor?.role); }

function canPlanMaterials() {
  return ["manufacturing_planner", "manufacturing_manager"].includes(state.actor?.role);
}

function renderManufacturing(container) {
  if (state.actor.role === "production_operator") {
    container.replaceChildren(renderProductionOrders(), renderProductionRouteWorklist({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm,
    }));
    return;
  }
  const heading = element("div", undefined, "panel-head");
  const title = element("h2", "Estruturas de produto");
  title.id = "alternate-title";
  heading.append(title);
  const create = state.actor.role === "manufacturing_planner" ? button("Criar revisão", () => openManufacturingCommand("draft")) : null;
  if (create) heading.append(create);
  const labels = { DRAFT: "Rascunho", ACTIVE: "Ativa", RETIRED: "Retirada" };
  const billRow = (bill, historical) => {
    let control = "—";
    if (!historical && state.actor.role === "manufacturing_manager" && ["DRAFT", "ACTIVE"].includes(bill.status)) {
      const action = bill.status === "DRAFT" ? "activate" : "retire";
      control = button(action === "activate" ? "Ativar revisão" : "Retirar revisão", () => openManufacturingCommand(action, bill));
    }
    return [bill.sku, bill.revision, labels[bill.status], bill.components.map(line => `${line.sku} × ${line.quantity}`).join(" · "),
      ...(historical ? [] : [control])];
  };
  const base = "/api/manufacturing/boms";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar estruturas", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU do produto", { optional: true, maxLength: 80 }),
    field("componentSku", "SKU do componente direto", { optional: true, maxLength: 80 }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("status", "Situação da revisão", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  function showBills({ bills, total, nextCursor, asOf }, params = new URLSearchParams()) {
    if (create) create.hidden = Boolean(asOf);
    const download = element("a", "Baixar este recorte de estruturas em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    results.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []), bills.length
      ? makeTable(["Produto", "Revisão", "Situação", "Componentes", ...(asOf ? [] : ["Ação"])], bills.map(bill => billRow(bill, Boolean(asOf))))
      : element("p", "Nenhuma estrutura de produto neste recorte.", "empty"), download);
    if (params.has("cursor")) {
      const first = new URLSearchParams(params);
      first.delete("cursor");
      results.append(button("Primeira página", () => void loadBills(first)));
    }
    if (nextCursor) {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      results.append(button("Próximas revisões", () => void loadBills(next)));
    }
    if (total !== undefined) status.textContent = `${total} revisões no recorte. ${bills.length} nesta página.`;
  }
  async function loadBills(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      showBills(await api(`${base}?${params}`), params);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    void loadBills(params);
  });
  showBills({ bills: state.bills });
  container.replaceChildren(heading, form, status, results);
  if (canPlanMaterials()) container.append(renderManufacturingRoutings(state.manufacturingRoutings, {
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm,
  }), renderDemandForecast({ api, element, field, makeTable }), renderDemandBacktest({ api, element, field, makeTable }), renderMaterialsPlanning(),
  renderManufacturingCapacity(state.production, { api, element, button, field, makeTable }), renderProductionSchedule(
    state.productionResources, state.production, { actor: state.actor, api, element, button, field, makeTable, openOperationalForm },
  ), renderReplenishmentProposals(state.replenishmentProposals, {
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
  }), renderMaterialPolicies(state.materialPolicies));
  container.append(renderProductionRouteWorklist({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm }), renderProductionOrders());
}

function renderMaterialsPlanning() {
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const submit = element("button", "Calcular necessidades", "secondary");
  submit.type = "submit";
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  form.append(field("sku", "SKU da demanda"), field("quantity", "Quantidade", { type: "number", min: 1 }),
    field("asOf", "Data de referência", { type: "date", value: today }), field("dueDate", "Data necessária", { type: "date" }),
    field("bomAsOf", "Data de corte das estruturas em UTC", { type: "date", optional: true }), submit);
  section.append(element("h3", "Planejamento de materiais"),
    element("p", "Informe demanda ainda sem reserva. O cenário considera o saldo disponível da filial e as estruturas ativas."), form, result);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const fields = new FormData(form);
    submit.disabled = true;
    result.textContent = "Calculando…";
    try {
      const bomAsOf = fields.get("bomAsOf");
      const scenario = { asOf: fields.get("asOf"), ...(bomAsOf ? { bomAsOf } : {}), demands: [{
        sku: fields.get("sku").trim(), quantity: Number(fields.get("quantity")), dueDate: fields.get("dueDate"),
      }] };
      const { plan } = await api("/api/planning/materials", scenario);
      result.replaceChildren(plan.suggestions.length ? makeTable(["SKU", "Sugestão", "Quantidade", "Necessário em", "Liberar em", "Prazo"],
        plan.suggestions.map(row => [row.sku, row.action === "PURCHASE" ? "Comprar" : "Fabricar", row.quantity,
          row.dueDate, row.releaseDate, row.late ? "Em atraso" : "No prazo"])) : element("p", "A demanda informada está coberta pelo cenário."));
      if (plan.bomBasis) {
        result.append(element("p", `Estruturas em ${plan.bomBasis.asOf} (UTC), com estoque atual da filial. Cenário para consulta.`));
        if (plan.bomBasis.revisions.length) result.append(makeTable(["Produto", "Revisão da estrutura"],
          plan.bomBasis.revisions.map(row => [row.sku, row.revision])));
      }
      if (plan.policyVersions.length) result.append(makeTable(["SKU", "Versão da política", "Vigência", "Situação"],
        plan.policyVersions.map(policy => [policy.sku, policy.version, policy.effectiveFrom, policy.active ? "Ativa" : "Desativada"])));
      const download = button("Baixar planejamento em JSON", async () => {
        download.disabled = true;
        try {
          const report = await api("/api/planning/materials/export", scenario);
          downloadJson(element, report, "planejamento-materiais.json");
          feedback();
        } catch (error) { feedback(error.message, true); }
        finally { download.disabled = false; }
      });
      result.append(download);
      const [{ sku, dueDate, quantity }] = scenario.demands;
      if (dueDate >= scenario.asOf) result.append(renderMaterialPurchaseReceipts(sku, scenario.asOf, dueDate, quantity));
      result.append(renderMaterialPlanComparison(scenario), renderMaterialPolicySelection(scenario), renderMaterialPolicyGeneration(scenario));
      if (!bomAsOf && plan.suggestions.length && state.actor.role === "manufacturing_planner") result.append(button("Enviar proposta para revisão",
        () => openOperationalForm("Registrar proposta de reposição", "/api/planning/proposals",
          [{ name: "reference", label: "Referência" }, { name: "reason", label: "Justificativa" }],
          "O sistema recalcula o cenário com os dados atuais e grava as sugestões para a revisão.", scenario)));
    } catch (error) {
      result.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  return section;
}

function renderMaterialPurchaseReceipts(sku, asOf, dueDate, demandQuantity) {
  const path = "/api/planning/materials/purchase-receipts";
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const statusNames = { IN_HORIZON: "No horizonte", OVERDUE: "Anterior à data-base", UNDATED: "Sem previsão" };
  const coverageNames = { COVERED: "Coberta pelas compras previstas", PARTIAL: "Coberta parcialmente", NO_PURCHASE_RECEIPTS: "Sem compras previstas no horizonte" };
  const dueCoverageNames = { COVERED: "Coberta até a data", PARTIAL: "Parcialmente coberta até a data", NO_PURCHASE_RECEIPTS: "Sem compras previstas até a data" };
  const submit = element("button", "Consultar recebimentos pendentes", "secondary");
  submit.type = "submit";
  const outcome = element("div");
  outcome.setAttribute("aria-live", "polite");
  const supplierField = field("supplierId", "ID do fornecedor vinculado", { optional: true });
  const supplierInput = supplierField.querySelector("input");
  form.append(field("through", "Fim do horizonte", { type: "date", min: asOf, value: dueDate }),
    field("requiredBy", "Data de necessidade", { type: "date", min: asOf, value: dueDate, optional: true }),
    field("window", "Previsão de entrega", { optional: true, choices: [["", "Todas"], ...Object.entries(statusNames)] }),
    supplierField, submit);
  async function loadPage(selection) {
    if (submit.disabled) return;
    outcome.textContent = "Consultando recebimentos…";
    submit.disabled = true;
    try {
      const report = await api(`${path}?${selection}`);
      const download = element("a", "Baixar recebimentos em JSON", "secondary");
      download.href = `${path}/export?${selection}`;
      const { coverage, coverageDate, coverageByRequiredDate } = report;
      outcome.replaceChildren();
      if (coverageByRequiredDate) {
        const { requiredBy, quantityThroughDate, quantityAfterDate, uncoveredQuantity, status } = coverageByRequiredDate;
        outcome.append(makeTable(["Data de necessidade", "Previsto até a data", "Previsto depois no horizonte",
          "Demanda sem cobertura na data", "Cobertura até a data"],
        [[requiredBy, quantityThroughDate, quantityAfterDate, uncoveredQuantity, dueCoverageNames[status]]]));
      }
      outcome.append(makeTable(["Demanda informada", "Compras no horizonte", "Demanda sem cobertura por compras", "Cobertura"],
        [[coverage.demandQuantity, coverage.inHorizonQuantity, coverage.uncoveredQuantity, coverageNames[coverage.status]]]),
      coverageDate ? makeTable(["Primeira data de cobertura", "Previsto antes da data", "Previsto até a data"],
        [[coverageDate.date, coverageDate.quantityBeforeDate, coverageDate.quantityThroughDate]])
        : element("p", "As compras previstas não alcançam a demanda dentro do horizonte."),
      makeTable(["Previsão", "Pedidos", "Quantidade pendente"],
        report.summary.map(row => [statusNames[row.status], row.orderCount, row.remainingQuantity])),
        report.orders.length ? makeTable(["Pedido", "Revisão", "Entrega prevista", "Qtd. pedida", "Recebida", "Pendente"],
          report.orders.map(row => [row.purchaseId, row.purchaseRevision, row.dueDate ?? "—",
            row.orderedQuantity, row.receivedQuantity, row.remainingQuantity]))
          : element("p", "Nenhum recebimento pendente no recorte."), download);
      outcome.append(element("p", `${report.filteredCount} pedidos no recorte. Os totais cobrem todo o horizonte.`));
      if (selection.has("cursor")) {
        const first = new URLSearchParams(selection);
        first.delete("cursor");
        outcome.append(button("Primeira página de pedidos", () => loadPage(first)));
      }
      if (report.nextCursor) {
        const next = new URLSearchParams(selection);
        next.set("cursor", report.nextCursor);
        outcome.append(button("Próxima página de pedidos", () => loadPage(next)));
      }
      const { suppliers, supplierCount, truncated } = report.supplierBreakdown;
      if (suppliers.length) {
        const breakdown = element("details");
        breakdown.append(element("summary", "Quantidades pendentes por fornecedor"), makeTable(
          ["Fornecedor", "Pedidos", "No horizonte", "Anterior à data-base", "Sem previsão"],
          suppliers.map(row => {
            const name = row.supplierName || row.supplierId || "Sem fornecedor vinculado";
            const supplier = row.supplierId && !report.supplierId ? button(`Filtrar por ${name}`, () => {
              supplierInput.value = row.supplierId;
              supplierInput.focus();
              form.requestSubmit();
            }) : name;
            return [supplier, row.orderCount, row.inHorizonQuantity, row.overdueQuantity, row.undatedQuantity];
          })));
        if (truncated) breakdown.append(element("p", `Exibindo 100 de ${supplierCount} grupos de fornecedor.`));
        outcome.append(breakdown);
      }
      if (report.coverageTimeline.dates.length) {
        const timeline = element("details");
        timeline.append(element("summary", "Cobertura por data prevista"),
          makeTable(["Data", "Previsto no dia", "Previsto acumulado", "Demanda sem cobertura"],
            report.coverageTimeline.dates.map(row => [row.date, row.expectedQuantity, row.cumulativeQuantity, row.uncoveredQuantity])));
        if (report.coverageTimeline.truncated) timeline.append(element("p", `Exibindo as primeiras 100 de ${report.coverageTimeline.dateCount} datas previstas.`));
        outcome.append(timeline);
      }
    } catch (error) { outcome.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const { through, requiredBy, window, supplierId } = Object.fromEntries(new FormData(form));
    const selection = new URLSearchParams({ sku, asOf, through, demandQuantity, timeline: "1", limit: "50", supplierBreakdown: "1" });
    if (requiredBy) selection.set("requiredBy", requiredBy);
    if (window) selection.set("window", window);
    if (supplierId.trim()) selection.set("supplierId", supplierId.trim());
    void loadPage(selection);
  });
  details.append(element("summary", `Conferir compras em aberto de ${sku}`),
    element("p", "A cobertura compara a demanda informada com as compras previstas no horizonte. O saldo de estoque e os pedidos sem data ou em atraso ficam fora desse cálculo."), form, outcome);
  return details;
}

const materialObjectives = [
  ["FEWEST_LATE_SUGGESTIONS", "Menos sugestões em atraso"], ["FEWEST_PURCHASE_SUGGESTIONS", "Menos sugestões de compra"],
];

function renderMaterialPlanComparison(scenario) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar cenários", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.append(field("sku", "SKU da política alternativa", { value: scenario.demands[0].sku }),
    field("safetyStock", "Estoque de segurança alternativo", { type: "number", min: 0, value: 0 }),
    field("leadTimeDays", "Prazo alternativo em dias", { type: "number", min: 0, value: 0 }),
    field("objective", "Objetivo da comparação", { choices: materialObjectives }), submit);
  details.append(element("summary", "Comparar política alternativa"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando cenários…";
    const data = new FormData(form);
    try {
      const report = await api("/api/planning/materials/compare", { ...scenario, objective: data.get("objective"), alternativePolicies: [{
        sku: data.get("sku").trim(), safetyStock: Number(data.get("safetyStock")), leadTimeDays: Number(data.get("leadTimeDays")),
      }] });
      const results = { BASE: "Cenário base favorecido", ALTERNATIVE: "Cenário alternativo favorecido", TIE: "Empate no objetivo selecionado" };
      const download = button("Baixar comparação em JSON", () => downloadJson(element, report, "comparacao-planejamento-materiais.json"));
      output.replaceChildren(element("p", results[report.preferred]),
        makeTable(["Cenário", "Sugestões", "Em atraso", "Compras", "Fabricação"],
          [["Base", report.base.metrics], ["Alternativo", report.alternative.metrics]].map(([label, metrics]) =>
            [label, metrics.suggestions, metrics.lateSuggestions, metrics.purchaseSuggestions, metrics.manufactureSuggestions])),
        download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

function renderMaterialPolicySelection(scenario) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Avaliar cenários", "secondary");
  submit.type = "submit";
  const ids = ["A", "B"];
  const labels = { BASE: "Base", A: "Alternativa A", B: "Alternativa B" };
  for (const id of ids) {
    const candidate = element("fieldset");
    candidate.append(element("legend", labels[id]),
      field(`sku${id}`, "SKU", { value: scenario.demands[0].sku }),
      field(`stock${id}`, "Estoque de segurança", { type: "number", min: 0, value: 0 }),
      field(`lead${id}`, "Prazo em dias", { type: "number", min: 0, value: 0 }));
    form.append(candidate);
  }
  form.append(field("objective", "Objetivo da seleção", { choices: materialObjectives }),
    ...materialSelectionLimitFields(), submit);
  details.append(element("summary", "Selecionar política com limite de atraso"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Avaliando cenários…";
    const data = new FormData(form);
    try {
      const candidates = ids.map(id => ({ id, policies: [{
        sku: data.get(`sku${id}`).trim(),
        safetyStock: Number(data.get(`stock${id}`)),
        leadTimeDays: Number(data.get(`lead${id}`)),
      }] }));
      const selection = {
        ...scenario, objective: data.get("objective"), ...materialSelectionLimits(data), candidates,
      };
      const report = await api("/api/planning/materials/select", selection);
      showMaterialPolicySelection(output, report, labels, selection);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

function showMaterialPolicySelection(output, report, labels, selection) {
  const outcome = {
    INFEASIBLE: "Nenhum cenário atende aos limites informados.",
    SELECTED: `Cenário selecionado: ${labels[report.selectedId] ?? report.selectedId}.`,
    TIE: `Empate entre ${report.bestIds.map(id => labels[id] ?? id).join(", ")}.`,
  };
  const restrictions = { MAX_LATE_SUGGESTIONS_EXCEEDED: "Acima do limite de atrasos",
    MAX_PURCHASE_SUGGESTIONS_EXCEEDED: "Acima do limite de sugestões de compra" };
  output.replaceChildren(element("p", outcome[report.status]),
    makeTable(["Cenário", "Restrições", "Em atraso", "Compras", "Fabricação"], report.candidates.map(({ id, feasible, metrics, violations }) =>
      [labels[id] ?? id, feasible ? "Dentro dos limites" : violations.map(code => restrictions[code] ?? code).join(" · "), metrics.lateSuggestions,
        metrics.purchaseSuggestions, metrics.manufactureSuggestions])),
    button("Baixar seleção em JSON", () => downloadJson(element, report, "selecao-politica-reposicao.json")));
  if (!selection.bomAsOf && state.actor.role === "manufacturing_planner" && report.status === "SELECTED"
    && report.candidates.some(row => row.id === report.selectedId && row.metrics.suggestions > 0)) {
    output.append(button("Criar proposta para revisão", () => openOperationalForm("Propor reposição do cenário selecionado",
      "/api/planning/proposals/from-selection", [
        { name: "reference", label: "Referência", options: { maxLength: 120 } },
        { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
      ], "A seleção será recalculada com os dados atuais antes de registrar a proposta em revisão.",
      { selection, expectedSelectedId: report.selectedId })));
  }
}

function materialSelectionLimitFields() {
  return [
    field("secondaryObjective", "Critério de desempate (opcional)",
      { choices: [["", "Sem critério adicional"], ...materialObjectives], optional: true }),
    field("maxLate", "Máximo de sugestões em atraso", { type: "number", min: 0, max: 50000, value: 0 }),
    field("maxPurchase", "Máximo de sugestões de compra (opcional)", { type: "number", min: 0, max: 50000, optional: true }),
  ];
}

function materialSelectionLimits(data) {
  const maxPurchase = data.get("maxPurchase");
  const secondaryObjective = data.get("secondaryObjective");
  return { maxLateSuggestions: Number(data.get("maxLate")),
    ...(secondaryObjective ? { secondaryObjective } : {}),
    ...(maxPurchase === "" ? {} : { maxPurchaseSuggestions: Number(maxPurchase) }) };
}

function renderMaterialPolicyGeneration(scenario) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Gerar e avaliar combinações", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU", { value: scenario.demands[0].sku }),
    field("stocks", "Estoques de segurança, separados por vírgula", { value: "0, 10" }),
    field("days", "Prazos em dias, separados por vírgula", { value: "0, 7" }),
    field("objective", "Objetivo da seleção", { choices: materialObjectives }),
    ...materialSelectionLimitFields(), submit);
  details.append(element("summary", "Gerar alternativas de política"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Avaliando combinações…";
    const data = new FormData(form);
    const integers = value => value.split(",").map(item => /^\s*\d+\s*$/.test(item) ? Number(item) : null);
    try {
      const selection = {
        ...scenario, objective: data.get("objective"), ...materialSelectionLimits(data),
        grid: { sku: data.get("sku").trim(), safetyStocks: integers(data.get("stocks")), leadTimeDays: integers(data.get("days")) },
      };
      const report = await api("/api/planning/materials/generate", selection);
      const labels = { BASE: "Base" };
      for (const { id, policies: [policy] } of report.generatedCandidates) {
        labels[id] = `Estoque de segurança ${policy.safetyStock} · Prazo de ${policy.leadTimeDays} dias`;
      }
      showMaterialPolicySelection(output, report, labels, selection);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

function renderMaterialPolicies(initialRegistry) {
  const base = "/api/planning/policies";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Políticas de planejamento por SKU"));
  const manager = state.actor.role === "manufacturing_manager";
  function edit(policy) {
    const fields = [
      { name: "effectiveFrom", label: "Início da vigência", options: { type: "date", value: policy?.effectiveFrom } },
      { name: "safetyStock", label: "Estoque de segurança", options: { type: "number", min: 0, value: policy?.safetyStock ?? 0 } },
      { name: "leadTimeDays", label: "Prazo em dias", options: { type: "number", min: 0, value: policy?.leadTimeDays ?? 0 } },
      { name: "active", label: "Situação", boolean: true, options: { value: String(policy?.active ?? true), choices: [["true", "Ativa"], ["false", "Desativada"]] } },
      { name: "reason", label: "Justificativa" },
    ];
    if (!policy) fields.unshift({ name: "sku", label: "SKU" });
    openOperationalForm(policy ? `Revisar política de ${policy.sku}` : "Cadastrar política", base, fields, "",
      policy ? { sku: policy.sku, version: policy.version } : { version: 0 });
  }
  if (manager) header.append(button("Cadastrar política", () => edit(null)));
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar políticas", "secondary");
  submit.type = "submit";
  form.append(field("scope", "Consulta", { choices: [["prefix", "Versões recentes por prefixo"], ["sku", "Histórico de um SKU"]] }),
    field("term", "SKU ou prefixo", { optional: true }),
    field("effectiveFrom", "Vigência a partir de", { type: "date", optional: true }),
    field("effectiveTo", "Vigência até", { type: "date", optional: true }), submit);
  const output = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  const next = button("Carregar mais", () => load(true));
  let query = new URLSearchParams();
  let cursor = initialRegistry.nextCursor;
  const render = (registry, more, params) => {
    const editable = manager && !params.has("sku") && !params.has("effectiveFrom") && !params.has("effectiveTo");
    const table = registry.policies.length ? makeTable(["SKU", "Versão", "Vigência", "Estoque de segurança", "Prazo em dias", "Situação", "Justificativa", "Ações"],
      registry.policies.map(policy => {
        const actions = element("div", undefined, "filter");
        const dossier = element("a", "Baixar dossiê da versão em JSON", "secondary");
        dossier.href = `${base}/revision/export?${new URLSearchParams({ sku: policy.sku, version: policy.version })}`;
        actions.append(dossier);
        if (editable) actions.append(button("Revisar política", () => edit(policy)));
        return [policy.sku, policy.version, policy.effectiveFrom, policy.safetyStock, policy.leadTimeDays,
          policy.active ? "Ativa" : "Desativada", policy.reason, actions];
      }))
      : element("p", "Nenhuma política neste recorte.");
    const download = element("a", "Baixar esta página de políticas em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    if (more) output.append(table, download);
    else output.replaceChildren(table, download);
    cursor = registry.nextCursor;
    next.hidden = !cursor;
  };
  async function load(more, selected = query) {
    submit.disabled = next.disabled = true;
    try {
      const params = new URLSearchParams(selected);
      if (more) params.set("cursor", cursor);
      const registry = await api(`${base}?${params}`);
      render(registry, more, params);
      if (!more) query = selected;
      status.textContent = `${registry.policies.length} revisão(ões) carregada(s).`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = next.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (submit.disabled) return;
    const fields = new FormData(form);
    const scope = fields.get("scope");
    const term = fields.get("term").trim();
    if (scope === "sku" && !term) {
      status.textContent = "Informe o SKU para consultar o histórico.";
      return;
    }
    const params = new URLSearchParams(term ? [[scope, term]] : []);
    for (const bound of ["effectiveFrom", "effectiveTo"]) {
      if (fields.get(bound)) params.set(bound, fields.get(bound));
    }
    void load(false, params);
  });
  render(initialRegistry, false, query);
  section.append(header, form, status, output, next, renderMaterialPolicyComparison(base));
  return section;
}

function renderMaterialPolicyComparison(base) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU"), field("from", "Primeira data", { type: "date" }), field("to", "Segunda data", { type: "date" }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const params = new URLSearchParams(new FormData(form));
      params.set("sku", params.get("sku").trim());
      const result = await api(`${base}/compare?${params}`);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${base}/compare/export?${params}`;
      download.download = "comparacao-politicas-materiais.json";
      output.replaceChildren(element("p", result.changed ? "A versão vigente mudou entre as datas." : "A versão vigente é a mesma nas duas datas."),
        makeTable(["Data consultada", "Versão", "Situação", "Estoque de segurança", "Prazo em dias"], [result.from, result.to].map(({ asOf, policy }) => [
          asOf, policy?.version ?? "—", policy ? (policy.active ? "Ativa" : "Desativada") : "Sem política",
          policy?.safetyStock ?? "—", policy?.leadTimeDays ?? "—",
        ])), download);
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  details.append(element("summary", "Comparar política em duas datas"), form, output);
  return details;
}

function openOperationalForm(title, path, fields, note = "", initial = {}) {
  state.command = { operationalForm: true, path, fields, initial };
  select("command-title").textContent = title;
  select("command-error").textContent = "";
  const inputs = fields.map(({ name, label, options, customer, supplier, country, serviceSale }) => {
    if (serviceSale) return field(name, "Venda vinculada (opcional)", { optional: true, choices: [["", "Nenhuma"]] });
    if (supplier) return partnerPicker(name, false, null, "supplier");
    return customer ? partnerPicker(name, options?.optional, country) : field(name, label, options);
  });
  if (note) inputs.unshift(element("p", note));
  const fieldsNode = select("command-fields");
  fieldsNode.replaceChildren(...inputs);
  if (fields.some(input => input.serviceSale)) configureServiceSale(fieldsNode);
  select("command-dialog").showModal();
}

function configureServiceSale(fieldsNode) {
  const customer = fieldsNode.querySelector('select[name="partnerId"]');
  const salesOrder = fieldsNode.querySelector('select[name="salesOrderId"]');
  const status = element("p");
  status.setAttribute("role", "status");
  salesOrder.after(status);
  let version = 0;
  customer.addEventListener("change", async () => {
    const selected = customer.value;
    const requestVersion = ++version;
    const empty = element("option", "Nenhuma");
    empty.value = "";
    salesOrder.replaceChildren(empty);
    status.textContent = "";
    if (!selected) return;
    try {
      const { orders, truncated } = await api(`/api/crm/service-tickets/eligible-sales?partnerId=${encodeURIComponent(selected)}`);
      if (version !== requestVersion || customer.value !== selected) return;
      for (const order of orders) {
        const option = element("option", `${purchaseNumber(order)} · ${statusText(order.status)} · ${accountingMoney(order.totalMinor, order.currency)}`);
        option.value = order.id;
        salesOrder.append(option);
      }
      if (truncated) status.textContent = "Exibindo as vendas mais recentes.";
    } catch (error) {
      if (version === requestVersion) status.textContent = error.message;
    }
  });
}

function openBankMatch(title, statementEntryId, choices, direction) {
  const labels = { CREDIT: "Recebimento disponível", DEBIT: "Pagamento disponível", REFUND: "Reembolso disponível" };
  const fields = [{ name: "document", label: labels[direction], unpack: true, options: { choices } }];
  if (direction !== "DEBIT") fields.push({ name: "reason", label: "Justificativa" });
  openOperationalForm(title, null, fields, "", { statementEntryId });
}

function renderProductionInputCost(order, path) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  form.append(field("currency", "Moeda", { value: "BRL", maxLength: 3 }));
  const costField = sku => field(`cost-${sku}`, `Preço unitário de ${sku} em unidades mínimas da moeda`,
    { optional: true, inputMode: "numeric", maxLength: 26 });
  const knownSkus = new Set(order.components.map(({ sku }) => sku));
  for (const sku of knownSkus) form.append(costField(sku));
  const submit = element("button", "Calcular prévia", "secondary");
  submit.type = "submit";
  form.append(submit);
  const message = element("p");
  message.setAttribute("role", "status");
  const result = element("div");
  form.addEventListener("input", () => {
    result.replaceChildren();
    message.textContent = "";
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const values = new FormData(form);
    const unitCosts = Array.from(knownSkus).flatMap(sku => {
      const unitCostMinor = values.get(`cost-${sku}`).trim();
      return unitCostMinor ? [{ sku, unitCostMinor }] : [];
    });
    const scenario = { currency: values.get("currency"), unitCosts, includeMovementTrace: true, includeLotTrace: true,
      includeCostVariance: true, includeMovementCost: true };
    submit.disabled = true;
    const inputs = form.querySelectorAll("input");
    for (const input of inputs) input.disabled = true;
    result.replaceChildren();
    message.textContent = "Calculando a prévia.";
    try {
      const preview = await api(path, scenario);
      const number = new Intl.NumberFormat("pt-BR");
      const format = amount => amount === null ? "Sem preço" : number.format(BigInt(amount));
      const unit = `unidades mínimas de ${preview.currency}`;
      message.textContent = preview.complete ? `Total estimado de insumos: ${format(preview.totalMinor)} ${unit}.`
        : `Subtotal com preços informados: ${format(preview.pricedSubtotalMinor)} ${unit}. Informe os preços dos demais insumos para calcular o total.`;
      const { inputs: varianceInputs, pricedSubtotals, complete: varianceComplete } = preview.costVariance;
      const costs = new Map(varianceInputs.map(row => [row.sku, row]));
      const { processedQuantity, inputs: comparison } = preview.comparison;
      for (const { sku } of [...comparison, ...preview.movementCosts.inputs]) {
        if (knownSkus.has(sku)) continue;
        knownSkus.add(sku);
        submit.before(costField(sku));
      }
      result.append(element("p", `Quantidade apontada após estornos, incluindo perdas: ${format(processedQuantity)}.`));
      if (comparison.length) {
        result.append(makeTable(["Insumo", "Consumo de referência", "Consumo líquido", "Diferença", "Preço unitário",
          "Custo de referência", "Custo do consumo", "Desvio de custo"],
          comparison.map(row => {
            const cost = costs.get(row.sku);
            return [row.sku, format(row.expectedQuantity), format(row.consumedQuantity), format(row.varianceQuantity),
              ...["unitCostMinor", "expectedMinor", "consumedMinor", "varianceMinor"].map(key => cost ? format(cost[key]) : "—")];
          })));
      }
      if (varianceInputs.length) {
        const label = varianceComplete ? "Desvio total" : "Desvio parcial dos insumos com preço";
        result.append(element("p", `${label}: ${format(pricedSubtotals.varianceMinor)} ${unit}.`));
      }
      if (preview.movementTrace?.length) {
        const origins = {
          production_order: "Ordem de produção", production_report: "Apontamento de produção", production_loss: "Apontamento de perda",
          production_loss_reversal: "Estorno de perda", production_output_reversal: "Estorno de produção",
        };
        const { complete, pricedSubtotals: totals, inputs: movementCosts } = preview.movementCosts;
        const valuedMovements = new Map(movementCosts.flatMap(row => row.origins.map(origin =>
          [JSON.stringify([row.sku, origin.sourceType]), origin])));
        const trace = element("details");
        trace.append(element("summary", "Baixas, devoluções e custos por origem"),
          element("p", `Valores em ${unit}${complete ? "." : ". Os totais incluem os insumos com preço informado."}`),
          makeTable(["Insumo", "Origem do movimento", "Baixado", "Devolvido", "Custo da baixa", "Custo devolvido", "Custo líquido"],
            preview.movementTrace.flatMap(row => row.origins.map(origin => {
              const valued = valuedMovements.get(JSON.stringify([row.sku, origin.sourceType]));
              return [row.sku, origins[origin.sourceType] ?? origin.sourceType, format(origin.issuedQuantity), format(origin.returnedQuantity),
                format(valued.issuedMinor), format(valued.returnedMinor), format(valued.netMinor)];
            }))),
          makeTable(["Custo total das baixas", "Custo total devolvido", "Custo líquido total"],
            [[format(totals.issuedMinor), format(totals.returnedMinor), format(totals.netMinor)]]));
        result.append(trace);
      }
      if (preview.lotTrace?.length) {
        const trace = element("details");
        trace.append(element("summary", "Conferir insumos por identificação de lote"), makeTable(
          ["Insumo", "Baixas físicas", "Baixas com lote", "Baixas sem lote", "Devoluções físicas", "Devoluções com lote", "Devoluções sem lote", "Conferência"],
          preview.lotTrace.map(row => [row.sku, format(row.physicalIssued), format(row.lotIssued), format(row.untrackedIssued),
            format(row.physicalReturned), format(row.lotReturned), format(row.untrackedReturned),
            row.status === "DIVERGENT" ? "Vínculos excedem movimentos físicos" : "Vínculos dentro das quantidades físicas"]),
        ));
        result.append(trace);
      }
      const exportStatus = element("p", "O download usa os preços desta consulta e recalcula com o consumo vigente.");
      exportStatus.setAttribute("role", "status");
      const download = button("Baixar prévia em JSON", async () => {
        download.disabled = true;
        exportStatus.textContent = "Preparando arquivo.";
        try {
          const report = await api(`${path}/export`, scenario);
          downloadJson(element, report, "previa-custo-insumos.json");
          exportStatus.textContent = "Arquivo preparado.";
        } catch (error) {
          exportStatus.textContent = error.message;
        } finally {
          download.disabled = false;
        }
      });
      result.append(download, exportStatus);
    } catch (error) {
      message.textContent = error.message;
    } finally {
      for (const input of inputs) input.disabled = false;
      submit.disabled = false;
    }
  });
  panel.append(element("summary", "Prévia de custo dos insumos"),
    element("p", "Informe preços de referência em centavos para BRL. A prévia usa o consumo registrado líquido de estornos."),
    form, message, result);
  return panel;
}

function renderProductionOrderYield(path) {
  const panel = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar apontamentos", "secondary");
  submit.type = "submit";
  filters.append(field("from", "Apontamentos a partir de (UTC)", { type: "date", optional: true }),
    field("to", "Apontamentos até (UTC)", { type: "date", optional: true }),
    field("dateBasis", "Data usada para os estornos", { optional: true, choices: [
      ["", "Data do apontamento original"], ["EVENT_DATE", "Data do estorno"],
    ] }), submit);
  panel.append(element("summary", "Conferir rendimento"), filters, output);
  const percent = new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 2 });
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
    query.set("daily", "1");
    output.textContent = "Conferindo o rendimento da ordem…";
    try {
      const report = await api(`${path}?${query}`);
      const download = element("a", "Baixar rendimento em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      const row = (label, values, share) => [label, values.gross, values.reversed, values.net, values.recorded,
        values.difference, share === null ? "—" : percent.format(share / 10000)];
      output.replaceChildren(element("p", report.status === "MATCHED" ? "Apontamentos conferem com a ordem." : "Apontamentos divergem da ordem."),
        element("p", `Planejado ${report.planned} · Processado ${report.processed} · Pendente ${report.pending}`),
        makeTable(["Tipo", "Bruto", "Estornado", "Líquido", "Na ordem", "Diferença", "Parcela processada"], [
          row("Produzidas", report.output, report.outputShareBasisPoints), row("Perdidas", report.loss, report.lossShareBasisPoints),
        ]), download);
      if (report.period) output.append(element("p", `No intervalo selecionado, produção líquida ${report.period.output.net} e perda líquida ${report.period.loss.net}.`));
      if (report.daily.length) output.append(makeTable([
        report.dateBasis === "EVENT_DATE" ? "Data do evento (UTC)" : "Data do apontamento (UTC)",
        "Produção bruta", "Produção estornada", "Produção líquida", "Perda bruta", "Perda estornada", "Perda líquida",
      ], report.daily.map(({ date, output: produced, loss }) => [date, produced.gross, produced.reversed, produced.net,
        loss.gross, loss.reversed, loss.net])));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => { event.preventDefault(); void load(); });
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });
  return panel;
}

function renderProductionOrders() {
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Ordens de produção"));
  section.append(header);
  const active = state.bills.filter(bill => bill.status === "ACTIVE");
  const base = "/api/production/orders";
  if (state.actor.role === "manufacturing_planner" && active.length) {
    header.append(button("Criar ordem", () => openOperationalForm("Criar ordem de produção", base, [
      { name: "sku", label: "Produto com estrutura ativa", options: { choices: active.map(bill => [bill.sku, bill.sku]) } },
      { name: "quantity", label: "Quantidade a produzir", options: { type: "number", min: 1 } },
    ])));
  }
  const states = { DRAFT: "Rascunho", RELEASED: "Liberada", COMPLETED: "Concluída", CANCELLED: "Cancelada" };
  const actions = { release: "Liberar ordem", cancel: "Cancelar ordem", complete: "Concluir produção", report: "Apontar produção", loss: "Registrar perda" };
  const orderRow = order => {
    const controls = element("div", undefined, "filter");
    const keys = [];
    if (state.actor.role === "manufacturing_manager") {
      if (order.status === "DRAFT") keys.push("release");
      if (["DRAFT", "RELEASED"].includes(order.status) && !order.producedQuantity && !order.lostQuantity) keys.push("cancel");
    }
    if (state.actor.role === "production_operator" && order.status === "RELEASED") keys.push("report", "loss", "complete");
    for (const key of keys) controls.append(button(actions[key], () => {
      const fields = [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }];
      if (["report", "loss"].includes(key)) fields.unshift({ name: "reference", label: "Referência do apontamento" },
        { name: "quantity", label: key === "loss" ? "Quantidade perdida" : "Quantidade fabricada", options: { type: "number", min: 1, max: order.remainingQuantity } });
      if (["report", "complete"].includes(key)) {
        fields.unshift({ name: "lotCode", label: "Código do lote fabricado", options: { optional: true } });
        fields.push({ name: "inputLots", label: "Lotes de insumos em JSON (opcional)", jsonArray: true,
          options: { optional: true, multiline: true, maxLength: 12000, placeholder: '[{"sku":"INSUMO","lotCode":"LOTE-01","quantity":1}]' } });
      }
      openOperationalForm(actions[key], `${base}/${encodeURIComponent(order.id)}/actions/${key}`, fields,
        key === "complete" ? `A conclusão registra as ${order.remainingQuantity} unidades restantes e consome os insumos. Ao informar lotes de insumos, preencha o código do lote fabricado.`
          : key === "loss" ? "O registro consome os insumos correspondentes e reduz o saldo a apontar."
            : key === "report" ? "Ao informar lotes de insumos, preencha o código do lote fabricado." : "");
    }));
    controls.append(renderProductionOrderYield(`${base}/${encodeURIComponent(order.id)}/yield`));
    if (order.reports?.length) {
      const reports = element("details");
      reports.append(element("summary", "Apontamentos"), makeTable(["Referência", "Tipo", "Quantidade", "Lote", "Data", "Justificativa", "Estorno", "Dossiê"],
        order.reports.map(report => {
          let reversal = report.reversal ? `${activityDate(report.reversal.reversedAt)} · ${report.reversal.reason}` : "—";
          if (!report.reversal && report.kind === "LOSS" && state.actor.role === "manufacturing_manager" && ["RELEASED", "COMPLETED"].includes(order.status)) {
            reversal = button("Estornar perda", () => openOperationalForm("Estornar perda de produção", `${base}/${encodeURIComponent(order.id)}/actions/reverse-loss`,
              [{ name: "reason", label: "Justificativa" }], "O estorno devolve os insumos e reabre o saldo da ordem quando permitido.", { reportId: report.id }));
          }
          if (!report.reversal && report.kind === "OUTPUT" && report.lotCode && state.actor.role === "manufacturing_manager"
            && ["RELEASED", "COMPLETED"].includes(order.status)) {
            reversal = button("Estornar produção", () => openOperationalForm("Estornar produção do lote", `${base}/${encodeURIComponent(order.id)}/actions/reverse-output`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }],
              "Após conferir o saldo do produto acabado, o ERP restitui os insumos, inclusive às origens identificadas por lote.", { reportId: report.id }));
          }
          const path = `${base}/${encodeURIComponent(order.id)}/reports/${encodeURIComponent(report.id)}/export?reconciliation=1`;
          const dossier = element("details");
          const reconciliation = element("div");
          reconciliation.setAttribute("aria-live", "polite");
          const download = element("a", "Baixar dossiê do apontamento em JSON", "secondary");
          download.href = path;
          dossier.append(element("summary", "Conferir movimentos"), reconciliation, download);
          dossier.addEventListener("toggle", async () => {
            if (!dossier.open || dossier.dataset.loaded || dossier.dataset.loading) return;
            dossier.dataset.loading = "true";
            reconciliation.textContent = "Conferindo movimentos…";
            try {
              const { reconciliation: evidence } = await api(path);
              const rows = evidence.rows.map(row => [row.sku, row.phase === "ORIGINAL" ? "Original" : "Estorno", row.expectedOnHandDelta,
                row.recordedOnHandDelta, row.difference, row.movementCount, row.hasReservationChange ? "Sim" : "Não", row.status === "MATCHED" ? "Conferido" : "Divergente"]);
              const statements = { MATCHED: "Movimentos conferidos.", DIVERGENT: "Há divergências nos movimentos.",
                UNAVAILABLE: "A ordem não tem estrutura congelada disponível para conferir os movimentos." };
              reconciliation.replaceChildren(element("p", statements[evidence.status]));
              if (rows.length) reconciliation.append(makeTable(["SKU", "Etapa", "Delta esperado", "Delta registrado", "Diferença", "Movimentos", "Afetou reserva", "Situação"], rows));
              dossier.dataset.loaded = "true";
            } catch (error) { reconciliation.textContent = error.message; }
            finally { delete dossier.dataset.loading; }
          });
          return [report.reference ?? "Conclusão", report.kind === "LOSS" ? "Perda" : "Produção", report.quantity, report.lotCode ?? "—",
            activityDate(report.reportedAt), report.reason, reversal, dossier];
        })));
      if (order.reportHistoryTruncated) reports.append(element("p", "Exibindo os 50 apontamentos mais recentes."));
      controls.append(reports);
    }
    if (["manufacturing_planner", "manufacturing_manager", "controller"].includes(state.actor.role)) {
      controls.append(renderProductionInputCost(order, `${base}/${encodeURIComponent(order.id)}/input-cost-preview`));
    }
    const routing = order.routing ? renderRouteExecution(order, {
      actor: state.actor, api, element, button, makeTable, openOperationalForm, activityDate,
    }) : "—";
    return [order.id, order.createdAt.slice(0, 10), order.sku, order.quantity, order.producedQuantity, order.lostQuantity, order.remainingQuantity, order.billRevision, routing, states[order.status],
      order.components.map(row => `${row.sku} × ${row.quantity}`).join(" · "), controls];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar ordens", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da ordem", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("orderId", "Identificador da ordem", { optional: true, maxLength: 36 }),
    field("sku", "SKU fabricado", { optional: true, maxLength: 80 }),
    field("componentSku", "SKU do insumo", { optional: true, maxLength: 80 }),
    field("createdFrom", "Criação inicial (UTC)", { optional: true, type: "date" }),
    field("createdTo", "Criação final (UTC)", { optional: true, type: "date" }), submit);
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const output = element("div");
  const show = ({ orders, total, nextCursor }, params) => {
    const download = element("a", "Baixar esta página de ordens em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    output.replaceChildren(orders.length ? makeTable(["Ordem", "Criação (UTC)", "Produto", "Planejado", "Fabricado", "Perdido", "Restante", "Estrutura", "Roteiro", "Situação", "Insumos", "Ações"], orders.map(orderRow))
      : element("p", "Nenhuma ordem de produção neste recorte da filial.", "empty"), download);
    feedback.textContent = `${total} ordens no recorte.`;
    if (params.has("cursor")) output.append(button("Voltar à primeira página", () => {
      const first = new URLSearchParams(params);
      first.delete("cursor");
      void load(first);
    }));
    if (nextCursor) output.append(button("Próxima página", () => {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      void load(next);
    }));
  };
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    feedback.textContent = "Consultando ordens de produção…";
    try {
      show(await api(`${base}?${params}`), params);
    } catch (error) { feedback.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
    params.set("limit", "100");
    void load(params);
  });
  show(state.productionPage, new URLSearchParams({ limit: "100" }));
  section.append(filters, feedback, output);
  section.append(renderProductionLots({ api, element, field, makeTable, activityDate }));
  return section;
}

function renderQuality(container) {
  const base = "/api/quality/inspections";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Inspeções de produção"));
  const { orders, inspections, specifications } = state.quality;
  const tools = [];
  if (state.actor.role === "quality_inspector" && orders.length) {
    const orderChoices = orders.map(order => {
      const { specification } = order;
      const selection = { productionOrderId: order.id };
      if (specification) selection.specificationId = specification.id;
      const criteria = specification ? ` · amostra mín. ${specification.minSampleQuantity}, defeituosas máx. ${specification.maxDefectiveQuantity}` : "";
      return [JSON.stringify(selection), `${order.sku} · ${order.producedQuantity} unidades · ${order.id.slice(0, 8)}${criteria}`];
    });
    const sampleFields = [
      { name: "inspectedQuantity", label: "Unidades inspecionadas", options: { type: "number", min: 1 } },
      { name: "defectiveQuantity", label: "Unidades com defeito", options: { type: "number", min: 0 } },
    ];
    heading.append(button("Registrar inspeção", () => openOperationalForm("Registrar inspeção", base, [
      { name: "order", label: "Ordem concluída", unpack: true, options: { choices: orderChoices } },
      ...sampleFields,
      { name: "observations", label: "Observações", options: { maxLength: 400, optional: true } },
    ])));
    const details = element("details", undefined, "accounting-section");
    const previewForm = element("form", undefined, "filter");
    const calculate = element("button", "Conferir amostra", "secondary");
    calculate.type = "submit";
    const previewResult = element("p");
    previewResult.setAttribute("role", "status");
    previewForm.append(field("order", "Ordem concluída", { choices: orderChoices }),
      ...sampleFields.map(({ name, label, options }) => field(name, label, options)), calculate);
    let version = 0;
    previewForm.addEventListener("input", () => {
      version += 1;
      previewResult.textContent = "";
    });
    previewForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (calculate.disabled) return;
      const current = ++version;
      const values = new FormData(previewForm);
      calculate.disabled = true;
      previewResult.textContent = "Conferindo os critérios da inspeção…";
      try {
        const preview = await api(`${base}/preview`, { ...JSON.parse(values.get("order")),
          inspectedQuantity: Number(values.get("inspectedQuantity")), defectiveQuantity: Number(values.get("defectiveQuantity")) });
        if (current !== version) return;
        const result = preview.opensCorrectiveTreatment ? "A amostra seria reprovada e abriria um tratamento corretivo." : "A amostra seria aprovada.";
        previewResult.textContent = `${result} Amostra mínima de ${preview.minSampleQuantity} e limite de ${preview.maxDefectiveQuantity} unidades com defeito.`;
      } catch (error) {
        if (current === version) previewResult.textContent = error.message;
      } finally {
        calculate.disabled = false;
      }
    });
    details.append(element("summary", "Simular o resultado da inspeção"), previewForm, previewResult);
    tools.push(details);
  }
  const eligible = state.personas.filter(person => person.branchId === state.actor.branchId && person.companyId === state.actor.companyId &&
    ["quality_manager", "quality_operator"].includes(person.role));
  const ownerNames = new Map(eligible.map(person => [person.id, person.name]));
  const labels = { OPEN: "Aguardando responsável", ASSIGNED: "Em tratamento", RESOLVED: "Resolvido" };
  const targetLabels = { PENDING_ON_TIME: "Pendente no prazo", PENDING_OVERDUE: "Pendente em atraso",
    RESOLVED_ON_TIME: "Resolvido no prazo", RESOLVED_LATE: "Resolvido com atraso" };
  const treatmentEventLabels = { OPEN: "Abertura", ASSIGN: "Atribuição", RESOLVE: "Resolução" };
  const showPerson = id => ownerNames.get(id) ?? id ?? "—";
  function treatmentHistory(inspectionPath, asOf) {
    const details = element("details");
    const output = element("div");
    const evidencePath = `${inspectionPath}/treatment-evidence`;
    const selection = { treatmentActions: "1", ...(asOf ? { asOf } : {}) };
    const issueLabels = { EVENT_TIME_OUT_OF_ORDER: "Datas dos eventos fora de sequência",
      UNEXPECTED_TRANSITION: "Mudança de situação fora de sequência", OPENING_AUTHOR_MISMATCH: "Autor da abertura diferente do inspetor",
      RESOLUTION_OWNER_MISMATCH: "Resolução registrada por pessoa diferente do responsável atribuído",
      TREATMENT_RESULT_MISMATCH: "Tratamento incompatível com o resultado da inspeção",
      TREATMENT_STATUS_MISMATCH: "Situação do tratamento diferente da situação registrada na trilha",
      ASSIGNMENT_SNAPSHOT_MISMATCH: "Atribuição do tratamento diferente da atribuição registrada na trilha",
      RESOLUTION_SNAPSHOT_MISMATCH: "Resolução do tratamento diferente da resolução registrada na trilha" };
    const blockerLabels = { QUALITY_ACCESS_DENIED: "A ação exige outro perfil de qualidade.",
      QUALITY_TREATMENT_NOT_FOUND: "A inspeção está sem tratamento corretivo.",
      QUALITY_TREATMENT_RESOLVED: "O tratamento já está resolvido.",
      QUALITY_TREATMENT_NOT_ASSIGNED: "A resolução exige um tratamento atribuído e pendente.",
      QUALITY_TREATMENT_OWNER_REQUIRED: "A resolução exige o responsável atribuído.",
      QUALITY_TREATMENT_HISTORICAL_READ_ONLY: "As ações ficam disponíveis na consulta atual." };
    output.setAttribute("aria-live", "polite");
    details.append(element("summary", "Ver histórico do tratamento"), output);
    let loading = false;
    details.addEventListener("toggle", async () => {
      if (!details.open || loading) return;
      loading = true;
      output.textContent = "Consultando histórico do tratamento…";
      try {
        const { events, issues, assignmentCount, minutesToResolve, treatmentActions } =
          await api(`${evidencePath}?${new URLSearchParams(selection)}`);
        const download = element("a", "Baixar evidência do tratamento em JSON", "secondary");
        download.href = `${evidencePath}?${new URLSearchParams({ ...selection, download: "1" })}`;
        const findings = element("ul");
        for (const issue of issues) findings.append(element("li", issueLabels[issue] ?? issue));
        const success = asOf ? `A trilha está consistente até o fim de ${asOf} (UTC).`
          : "A trilha corresponde ao registro atual do tratamento.";
        output.replaceChildren(issues.length ? findings : element("p", success),
          element("p", `${assignmentCount} atribuição(ões) registrada(s).${minutesToResolve === null ? "" : ` ${minutesToResolve} minuto(s) completos entre a abertura e a resolução.`}`),
          events.length
          ? makeTable(["Evento", "Registrado em", "Autor", "Responsável", "Registro"], events.map(event => [
            treatmentEventLabels[event.action] ?? event.action, activityDate(event.occurredAt), showPerson(event.actorId),
            showPerson(event.ownerId), event.note ?? "—",
          ]))
          : element("p", "Nenhum evento de tratamento registrado."));
        const path = `${inspectionPath}/actions`;
        const commands = [
          { action: "assign", label: "Atribuir ação", title: "Atribuir ação corretiva", fields: [
            { name: "ownerId", label: "Responsável da filial", options: { choices: eligible.map(person => [person.id, person.name]) } },
            { name: "actionPlan", label: "Ação corretiva", options: { maxLength: 400 } },
          ] },
          { action: "resolve", label: "Registrar resolução", title: "Registrar resolução", fields: [
            { name: "resolution", label: "Resolução", options: { maxLength: 400 } },
          ] },
        ];
        if (asOf) output.append(element("p", blockerLabels.QUALITY_TREATMENT_HISTORICAL_READ_ONLY));
        else for (const { action, label, title, fields } of commands) {
          const { allowed, blocker } = treatmentActions[action];
          output.append(allowed ? button(label, () => openOperationalForm(title, `${path}/${action}`, fields))
            : element("p", `${label} · ${blockerLabels[blocker] ?? blocker}`));
        }
        output.append(download);
      } catch (error) {
        output.textContent = error.message;
      } finally {
        loading = false;
      }
    });
    return details;
  }
  function specificationComparison(inspectionPath, asOf) {
    const endpoint = `${inspectionPath}/specification-comparison`;
    const selection = asOf ? { asOf } : {};
    const panel = element("details");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    const results = { PASS: "Aprovada", FAIL: "Reprovada", INSUFFICIENT_SAMPLE: "Amostra insuficiente" };
    const revisions = { UNCHANGED: "Critério original vigente", ACTIVATED: "Especificação ativada após a inspeção",
      RETIRED: "Especificação original sem substituta vigente", REVISED: "Revisão vigente diferente da original" };
    let loading = false;
    panel.addEventListener("toggle", async () => {
      if (!panel.open || loading) return;
      loading = true;
      output.textContent = "Comparando especificações…";
      try {
        const { comparison, recorded, current } = await api(asOf ? `${endpoint}?${new URLSearchParams(selection)}` : endpoint);
        const revisionLabel = row => row.revision === null ? "Critério padrão" : `Revisão ${row.revision}`;
        const download = element("a", "Baixar comparação de especificações em JSON", "secondary");
        download.href = `${endpoint}?${new URLSearchParams({ ...selection, download: "1" })}`;
        output.replaceChildren(element("p", revisions[comparison]), makeTable(["Critério", "Registrado",
          asOf ? `Simulado com a regra vigente em ${asOf} (UTC)` : "Simulado com a regra vigente"], [
          ["Especificação", revisionLabel(recorded), revisionLabel(current)],
          ["Amostra mínima", recorded.minSampleQuantity, current.minSampleQuantity],
          ["Máximo de unidades defeituosas", recorded.maxDefectiveQuantity, current.maxDefectiveQuantity],
          ["Resultado", results[recorded.result], results[current.simulatedResult]],
        ]), download);
      } catch (error) {
        output.textContent = error.message;
      } finally {
        loading = false;
      }
    });
    panel.append(element("summary", "Comparar critérios da inspeção"), output);
    return panel;
  }
  const inspectionRow = (inspection, { showExcess, showResolution, showResolutionTarget, asOf }) => {
    const treatment = inspection.treatment;
    const actions = element("div", undefined, "filter");
    const identifiers = element("details");
    const identityFields = element("dl");
    identityFields.append(element("dt", "UUID da ordem de produção"), element("dd", inspection.productionOrderId),
      element("dt", "UUID da inspeção"), element("dd", inspection.id));
    if (inspection.specification) identityFields.append(element("dt", "UUID da revisão de qualidade"),
      element("dd", inspection.specification.id));
    identifiers.append(element("summary", "Ver identificadores"), identityFields);
    const inspectionPath = `${base}/${encodeURIComponent(inspection.id)}`;
    const dossier = element("a", "Baixar dossiê da inspeção em JSON", "secondary");
    dossier.href = `${inspectionPath}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ""}`;
    actions.append(identifiers, dossier);
    actions.append(specificationComparison(inspectionPath, asOf));
    if (treatment || (asOf && inspection.result === "FAIL")) actions.append(treatmentHistory(inspectionPath, asOf));
    return [inspection.sku, inspection.inspectedAt?.slice(0, 10) ?? "—", inspection.specification?.revision ?? "—",
      inspection.inspectedQuantity, inspection.specification?.minSampleQuantity ?? 1, inspection.defectiveQuantity,
      ...(showExcess ? [inspection.excessDefects] : []),
      inspection.result === "PASS" ? "Aprovada" : "Reprovada",
      labels[treatment?.status] ?? "—", treatment?.pendingDays ?? "—", treatment?.assignedDays ?? "—",
      ...(showResolution ? [treatment?.resolutionHours ?? "—"] : []),
      ...(showResolutionTarget ? [targetLabels[treatment?.resolutionTargetStatus] ?? "—"] : []),
      treatment?.assignmentCount ?? "—", showPerson(treatment?.ownerId),
      [inspection.observations, treatment?.actionPlan, treatment?.resolution].filter(Boolean).join(" · ") || "—", actions];
  };
  const results = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  const download = element("a", "Baixar este recorte de inspeções em JSON", "secondary");
  function renderInspections(records, summary, assignmentSummary, {
    showExcess = false, showResolution = false, resolutionTargetSummary, asOf,
  } = {}) {
    results.replaceChildren();
    if (assignmentSummary) results.append(makeTable(["Histórico de atribuições no recorte", "Tratamentos"], [
      ["Sem atribuição", assignmentSummary.unassignedCount],
      ["Uma atribuição", assignmentSummary.assignedOnceCount],
      ["Reatribuídos", assignmentSummary.reassignedCount],
    ]));
    if (resolutionTargetSummary) results.append(makeTable(["Situação na meta de resolução", "Tratamentos no recorte"], [
      [targetLabels.PENDING_ON_TIME, resolutionTargetSummary.pendingOnTimeCount],
      [targetLabels.PENDING_OVERDUE, resolutionTargetSummary.pendingOverdueCount],
      [targetLabels.RESOLVED_ON_TIME, resolutionTargetSummary.resolvedOnTimeCount],
      [targetLabels.RESOLVED_LATE, resolutionTargetSummary.resolvedLateCount],
    ]));
    if (summary.length) results.append(makeTable(["Resultado", "Tratamento", "Inspeções no recorte", "Unidades inspecionadas",
      "Unidades com defeito", ...(showExcess ? ["Acima da tolerância"] : []),
      ...(showResolution ? ["Maior tempo até resolução (h)"] : []), "Inspeção mais antiga (UTC)"], summary.map(row => [row.result === "PASS" ? "Aprovada" : "Reprovada",
      labels[row.treatmentStatus] ?? "Sem tratamento", row.inspectionCount, row.inspectedQuantity, row.defectiveQuantity,
      ...(showExcess ? [row.excessDefects] : []),
      ...(showResolution ? [row.maxResolutionHours] : []),
      row.oldestInspectedAt.slice(0, 10)])));
    results.append(records.length
      ? makeTable(["Produto", "Data da inspeção (UTC)", "Revisão", "Inspecionadas", "Amostra mínima", "Com defeito",
        ...(showExcess ? ["Acima da tolerância"] : []), "Resultado", "Tratamento", "Dias pendentes", "Dias na atribuição atual",
        ...(showResolution ? ["Tempo até resolução (h)"] : []),
        ...(resolutionTargetSummary ? ["Situação na meta de resolução"] : []), "Atribuições", "Responsável", "Registros", "Ações"],
        records.map(row => inspectionRow(row, { showExcess, showResolution, showResolutionTarget: Boolean(resolutionTargetSummary), asOf })))
      : element("p", "Nenhuma inspeção nesta página.", "empty"));
  }
  const form = element("form", undefined, "filter");
  const submit = element("button", "Filtrar inspeções", "secondary");
  submit.type = "submit";
  let currentParams = new URLSearchParams({ limit: "100", assignmentScope: "ALL" });
  let nextCursor = state.quality.nextCursor;
  const navigation = element("div", undefined, "filter");
  const first = button("Primeira página de inspeções", () => {
    const params = new URLSearchParams(currentParams);
    params.delete("cursor");
    return loadInspections(params);
  });
  const next = button("Próxima página de inspeções", () => {
    if (!nextCursor) return;
    const params = new URLSearchParams(currentParams);
    params.set("cursor", nextCursor);
    return loadInspections(params);
  });
  navigation.append(first, next, download);
  function updateNavigation() {
    first.disabled = submit.disabled || !currentParams.has("cursor");
    next.disabled = submit.disabled || !nextCursor;
    download.href = `${base}/export?${currentParams}`;
  }
  form.append(field("result", "Resultado", { optional: true, choices: [
    ["", "Todos"], ["PASS", "Aprovadas"], ["FAIL", "Reprovadas"],
  ] }), field("sku", "SKU completo", { optional: true, maxLength: 120 }),
  field("productionOrderId", "UUID da ordem de produção", { optional: true, maxLength: 36 }),
  field("inspectionId", "UUID da inspeção", { optional: true, maxLength: 36 }),
  field("specification", "UUID da revisão ou DEFAULT para o critério padrão", { optional: true, maxLength: 36 }),
  field("sampleCoverage", "Tamanho da amostra", { optional: true, choices: [
    ["", "Todas"], ["AT_MINIMUM", "No mínimo registrado"], ["ABOVE_MINIMUM", "Acima do mínimo registrado"],
  ] }),
  field("minExcessDefects", "Mínimo de unidades com defeito acima da tolerância", { optional: true, inputMode: "numeric", maxLength: 16 }),
  field("minDefectRateBps", "Taxa mínima de defeitos em pontos-base (100 = 1%)", { optional: true, type: "number", min: 0, max: 10000 }),
  field("maxDefectRateBps", "Taxa máxima de defeitos em pontos-base (100 = 1%)", { optional: true, type: "number", min: 0, max: 10000 }),
  field("inspectedFrom", "Inspecionadas a partir de (UTC)", { type: "date", optional: true }),
  field("inspectedTo", "Inspecionadas até (UTC)", { type: "date", optional: true }),
  field("asOf", "Situação no fim da data de corte (UTC)", { type: "date", optional: true }),
  field("resolvedFrom", "Tratamentos resolvidos a partir de (UTC)", { type: "date", optional: true }),
  field("resolvedTo", "Tratamentos resolvidos até (UTC)", { type: "date", optional: true }),
  field("minResolutionHours", "Mínimo de horas até resolução", { optional: true, type: "number", min: 0, max: 87600 }),
  field("maxResolutionHours", "Máximo de horas até resolução", { optional: true, type: "number", min: 0, max: 87600 }),
  field("targetResolutionHours", "Meta interna de resolução (horas)", { optional: true, type: "number", min: 1, max: 87600 }),
  field("resolutionTargetStatus", "Situação na meta de resolução", { optional: true, choices: [
    ["", "Todas"], ...Object.entries(targetLabels),
  ] }),
  field("treatmentStatus", "Situação do tratamento", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
  field("pendingDays", "Idade mínima do tratamento pendente em dias", { optional: true, inputMode: "numeric", maxLength: 4 }),
  field("assignedDays", "Mínimo de dias na atribuição atual", { optional: true, inputMode: "numeric", maxLength: 4 }),
  field("assignedFrom", "Última atribuição a partir de (UTC)", { type: "date", optional: true }),
  field("assignedTo", "Última atribuição até (UTC)", { type: "date", optional: true }),
  field("assignmentScope", "Histórico de atribuições", { choices: [
    ["ALL", "Todas as inspeções"], ["UNASSIGNED", "Tratamento sem atribuição"],
    ["ASSIGNED_ONCE", "Uma atribuição"], ["REASSIGNED", "Duas ou mais atribuições"],
  ] }),
  field("treatmentOwnerId", "Responsável pelo tratamento", { optional: true, choices: [["", "Todos"],
    ...eligible.map(person => [person.id, person.id === state.actor.id ? `${person.name} (eu)` : person.name])] }), submit);
  async function loadInspections(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    updateNavigation();
    try {
      const { inspections: records, nextCursor: followingCursor, summary, assignmentSummary, resolutionTargetSummary } = await api(`${base}?${params}`);
      currentParams = params;
      nextCursor = followingCursor;
      const asOf = params.get("asOf");
      renderInspections(records, summary, assignmentSummary, {
        showExcess: params.has("minExcessDefects"),
        showResolution: params.has("minResolutionHours") || params.has("maxResolutionHours"), resolutionTargetSummary, asOf,
      });
      status.textContent = asOf
        ? `Inspeções exibidas no fim de ${asOf} (UTC): ${records.length}.`
        : `Inspeções exibidas: ${records.length}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
      updateNavigation();
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "100");
    return loadInspections(params);
  });
  renderInspections(inspections, state.quality.summary, state.quality.assignmentSummary);
  updateNavigation();
  container.replaceChildren(heading, ...tools, form, status, results, navigation, renderQualitySpecifications(specifications, {
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm,
    }), renderQualitySpecificationUsage());
  if (["quality_inspector", "quality_manager"].includes(state.actor.role)) container.append(renderProductionLotQuality(inspections, {
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
  }));
  if (["quality_inspector", "quality_manager"].includes(state.actor.role)) container.append(renderPurchaseQuarantine({
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
  }), renderPurchaseQuarantineSampling({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm }),
  renderPurchaseQuarantineSamplingReport({ api, element, field, makeTable }), renderSupplierCorrectiveActionSummary({ api, element, field, makeTable }));
  container.append(renderSupplierCorrectiveActions({
    api, actor: state.actor, personas: state.personas, element, button, field, makeTable, openOperationalForm, activityDate,
  }));
}

function renderQualitySpecificationUsage() {
  const path = "/api/quality/inspections/specification-usage";
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const today = new Date().toISOString().slice(0, 10);
  const submit = element("button", "Consultar uso", "secondary");
  submit.type = "submit";
  form.append(field("inspectedFrom", "Inspecionadas a partir de (UTC)", { type: "date", value: today.slice(0, 7) + "-01" }),
    field("inspectedTo", "Inspecionadas até (UTC)", { type: "date", value: today }),
    field("asOf", "Situação ao fim de (UTC)", { type: "date", optional: true }),
    field("sku", "SKU completo", { optional: true, maxLength: 120 }),
    field("result", "Resultado registrado", { optional: true, choices: [["", "Todos"], ["PASS", "Aprovada"], ["FAIL", "Reprovada"]] }),
    field("specification", "UUID da revisão ou DEFAULT", { optional: true, maxLength: 36 }), submit);
  const labels = ["Inspeções", "Reprovadas", "Unidades inspecionadas", "Unidades com defeito", "Tratamentos pendentes"];
  const values = row => [row.inspectionCount, row.failedInspectionCount, row.inspectedQuantity, row.defectiveQuantity, row.pendingTreatmentCount];
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando especificações usadas…";
    try {
      const { groups, summary, filters, nextOffset, pageSize } = await api(`${path}?${params}`);
      output.replaceChildren(makeTable(labels, [values(summary)]));
      if (filters.asOf) output.prepend(element("p", `Situação ao fim de ${filters.asOf} (UTC).`));
      if (groups.length) output.append(makeTable(["SKU", "Revisão aplicada", "Amostra mínima", "Tolerância", ...labels],
        groups.map(row => [row.sku, row.revision ?? "Padrão", row.minSampleQuantity, row.maxDefectiveQuantity, ...values(row)])));
      else output.append(element("p", "Nenhuma inspeção nesta página."));
      const download = element("a", "Baixar página em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.append(download);
      const goTo = position => {
        const page = new URLSearchParams(params);
        page.set("offset", position);
        void load(page);
      };
      if (filters.offset) output.append(button("Página anterior", () => goTo(Math.max(0, filters.offset - pageSize))));
      if (nextOffset !== null) output.append(button("Próxima página", () => goTo(nextOffset)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const entries = [...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value);
    void load(new URLSearchParams(entries));
  });
  panel.append(element("summary", "Uso das especificações nas inspeções"), form, output);
  return panel;
}

function renderMaintenance(container) {
  const assetBase = "/api/maintenance/assets";
  const base = "/api/maintenance/orders";
  const { assets, orders, plans, assetLinks, eligibleAssets } = state.maintenance;
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Ativos da filial"));
  const registry = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  const assetSearch = element("form", undefined, "filter");
  const assetSubmit = element("button", "Consultar ativos", "secondary");
  assetSubmit.type = "submit";
  assetSearch.append(field("q", "Nome ou código do ativo", { optional: true, maxLength: 160 }), assetSubmit);
  let cursor;
  let assetQuery = "";
  const next = button("Carregar mais ativos", () => loadAssetPage(assetQuery, cursor));
  async function loadAssetPage(q, after) {
    if (assetSubmit.disabled) return;
    assetSubmit.disabled = next.disabled = true;
    try {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (after) params.set("cursor", after);
      const page = await api(params.size ? `${assetBase}?${params}` : assetBase);
      if (!after) registry.replaceChildren();
      appendPage(page, params);
      assetQuery = q;
      status.textContent = `Ativos carregados nesta página: ${page.assets.length}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      assetSubmit.disabled = next.disabled = false;
    }
  }
  assetSearch.addEventListener("submit", event => {
    event.preventDefault();
    void loadAssetPage(new FormData(assetSearch).get("q").trim());
  });
  function appendPage(page, params) {
    const table = page.assets.length ? makeTable(["Código", "Ativo", "Descrição"],
      page.assets.map(asset => [asset.code, asset.name, asset.description || "—"]))
      : element("p", "Nenhum ativo nesta página.", "empty");
    const download = element("a", "Baixar esta página de ativos em JSON", "secondary");
    download.href = `${assetBase}/export${params.size ? `?${params}` : ""}`;
    registry.append(table, download);
    cursor = page.nextCursor;
    next.hidden = !cursor;
  }
  appendPage(assets, new URLSearchParams());
  const sections = [header, assetSearch, registry, next, status];
  const work = element("section", undefined, "accounting-section");
  const workHeader = element("div", undefined, "panel-head");
  workHeader.append(element("h2", "Ordens de manutenção"));
  work.append(workHeader);
  if (state.actor.role === "maintenance_planner") {
    header.append(button("Cadastrar ativo", () => openOperationalForm("Cadastrar ativo operacional", assetBase, [
      { name: "code", label: "Código" }, { name: "name", label: "Nome" }, { name: "description", label: "Descrição", options: { optional: true } },
    ])));
    if (assets.assets.length) workHeader.append(button("Abrir ordem", () => openOperationalForm("Abrir ordem de manutenção", base, [
      { name: "assetCode", label: "Ativo da filial", options: { choices: assets.assets.map(asset => [asset.code, `${asset.code} · ${asset.name}`]) } },
      { name: "type", label: "Tipo de manutenção", options: { choices: [["corrective", "Corretiva"], ["preventive", "Preventiva"]] } },
      { name: "summary", label: "Serviço solicitado" },
    ])));
  }
  const states = { REQUESTED: "Solicitada", IN_PROGRESS: "Em execução", COMPLETED: "Concluída", CANCELLED: "Cancelada" };
  const completionLabels = { ON_TIME: "No prazo", LATE: "Após o prazo", NO_DEADLINE: "Sem prazo registrado" };
  const actionLabels = { request: "Solicitação", start: "Início", finish: "Conclusão", cancel: "Cancelamento" };
  const history = element("section", undefined, "accounting-section");
  const orderRow = order => {
    const controls = element("div", undefined, "filter");
    const path = `${base}/${encodeURIComponent(order.id)}`;
    const actions = `${path}/actions`;
    const dossier = element("a", "Baixar dossiê da ordem em JSON", "secondary");
    dossier.href = `${path}/export?orderActions=1`;
    controls.append(dossier);
    controls.append(renderMaintenanceParts(order, { actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
    controls.append(renderMaintenancePartCostEvidence(order, { api, element, makeTable }));
    controls.append(renderMaintenancePartCostBasis(order, { actor: state.actor, api, element, button, makeTable, openOperationalForm, activityDate }));
    controls.append(renderMaintenancePartPostingPreview(order, { api, element, makeTable }));
    controls.append(renderMaintenancePartPostingDrafts(order, { actor: state.actor, api, element, button, makeTable, openOperationalForm, activityDate }));
    controls.append(button("Histórico e ações", () => {
      const historyForm = element("form", undefined, "filter");
      const historySubmit = element("button", "Consultar histórico", "secondary");
      historySubmit.type = "submit";
      historyForm.append(field("asOf", "Situação até (UTC)", { type: "date", optional: true }), historySubmit);
      const output = element("div");
      output.setAttribute("aria-live", "polite");
      async function loadHistory() {
        const date = new FormData(historyForm).get("asOf");
        const suffix = `?${new URLSearchParams({ orderActions: "1", ...(date ? { asOf: date } : {}) })}`;
        historySubmit.disabled = true;
        output.textContent = "Carregando histórico…";
        try {
          const { order: detail } = await api(`${path}${suffix}`);
          const download = element("a", "Baixar histórico consultado em JSON", "secondary");
          download.href = `${path}/export${suffix}`;
          output.replaceChildren(element("p", `${detail.summary} · ${states[detail.status]}`), download);
          if (!detail.asOf) {
            const { start, startDowntime, finish, cancel } = detail.orderActions;
            const startChoices = [["false", "Não", start], ["true", "Sim", startDowntime]].filter(([, , option]) => option.allowed)
              .map(([value, label]) => [value, label]);
            if (startChoices.length) output.append(button("Iniciar", () => openOperationalForm("Iniciar manutenção", `${actions}/start`, [
              { name: "downtime", label: "O ativo ficará indisponível?", boolean: true, options: { choices: startChoices } },
            ])));
            if (startDowntime.blocker === "ASSET_DOWNTIME_CONFLICT") {
              output.append(element("p", "Já existe uma indisponibilidade em andamento para este ativo."));
            }
            if ([start, finish].some(option => option.blocker === "MAINTENANCE_SEGREGATION_REQUIRED")) {
              output.append(element("p", "A execução da ordem exige uma pessoa distinta do solicitante."));
            }
            if (finish.allowed) output.append(button("Concluir", () => openOperationalForm("Concluir manutenção", `${actions}/finish`, [
              { name: "reason", label: "Serviço realizado" },
            ])));
            if (cancel.allowed) output.append(button("Cancelar", () => openOperationalForm("Cancelar manutenção", `${actions}/cancel`, [
              { name: "reason", label: "Justificativa" },
            ])));
          }
          if (detail.history.length) output.append(makeTable(["Ação", "Data", "Responsável", "Registro"],
            detail.history.map(event => [actionLabels[event.action] ?? event.action, activityDate(event.occurredAt),
              state.personas.find(person => person.id === event.actorId)?.name ?? event.actorId, event.reason || "—"])));
          else output.append(element("p", "Nenhuma transição registrada no recorte."));
        } catch (error) { output.textContent = error.message; }
        finally { historySubmit.disabled = false; }
      }
      historyForm.addEventListener("submit", event => { event.preventDefault(); void loadHistory(); });
      history.replaceChildren(element("h3", `Histórico de ${order.assetCode}`), historyForm, output);
      void loadHistory();
    }));
    return [order.assetCode, order.type === "preventive" ? "Preventiva" : "Corretiva", order.summary, states[order.status],
      order.status === "IN_PROGRESS" && order.downtime ? "Indisponível" : "—",
      ...(order.completionStatus ? [completionLabels[order.completionStatus]] : []), controls];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar ordens de manutenção", "secondary");
  submit.type = "submit";
  form.append(field("assetCode", "Código do ativo", { optional: true }),
    field("status", "Situação da ordem", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("completionStatus", "Prazo de conclusão", { optional: true,
      choices: [["", "Qualquer ordem"], ["ALL", "Todas as concluídas"], ...Object.entries(completionLabels)] }), submit);
  const results = element("div");
  const notice = element("p");
  notice.setAttribute("role", "status");
  let selection = new URLSearchParams();
  let orderCursor = orders.nextCursor;
  const more = button("Carregar mais ordens", () => loadOrders(selection, orderCursor));
  function showOrders(page, query = new URLSearchParams(), append = false) {
    if (!append) results.replaceChildren();
    const downloadPage = element("a", "Baixar esta página de ordens em JSON", "secondary");
    downloadPage.href = query.size ? `${base}/export?${query}` : `${base}/export`;
    results.append(page.workOrders.length
      ? makeTable(["Ativo", "Tipo", "Serviço", "Situação", "Disponibilidade", ...(query.has("completionStatus") ? ["Prazo de conclusão"] : []),
        "Ações"], page.workOrders.map(orderRow))
      : element("p", "Nenhuma ordem de manutenção neste recorte.", "empty"), downloadPage);
    orderCursor = page.nextCursor;
    more.hidden = !orderCursor;
  }
  async function loadOrders(params, cursor = null) {
    if (submit.disabled) return;
    submit.disabled = more.disabled = true;
    const query = new URLSearchParams(params);
    if (cursor) query.set("cursor", cursor);
    try {
      const page = await api(query.size ? `${base}?${query}` : base);
      showOrders(page, query, Boolean(cursor));
      selection = params;
      notice.textContent = page.total === undefined ? `Ordens nesta página: ${page.workOrders.length}.`
        : `${page.total} ordens no recorte. ${page.workOrders.length} nesta página.`;
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = more.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const entries = [...new FormData(form)].map(([name, value]) => [name, value.trim()]);
    void loadOrders(new URLSearchParams(entries.filter(([, value]) => value)));
  });
  showOrders(orders);
  work.append(form, notice, results, more);
  container.replaceChildren(...sections, renderMaintenanceAssetLinks(assetLinks, assets.assets, eligibleAssets, {
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm,
  }), renderMaintenanceOrderWorklist({ api, element, field, makeTable, activityDate }),
  renderMaintenanceDowntime({ api, element, field, makeTable }), renderMaintenancePlanCoverage({ api, element, field, makeTable }),
  renderMaintenanceDeadlines({ actor: state.actor, api, element, button, field, makeTable, openOperationalForm }), renderMaintenancePlans(plans, assets.assets, {
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
  }), work, history);
}

function renderProjects(container) {
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Projetos da filial"));
  const base = "/api/projects";
  const manager = state.actor.role === "project_manager";
  if (manager) header.append(button("Criar projeto", () => openOperationalForm("Criar projeto", base, [
    { name: "name", label: "Nome" }, { name: "description", label: "Descrição", options: { optional: true } },
    { name: "budgetMinor", label: "Orçamento (R$)", minor: true, options: { inputMode: "decimal" } },
    { name: "dueDate", label: "Prazo", options: { type: "date" } },
  ])));
  container.replaceChildren(header);
  if (["project_manager", "controller"].includes(state.actor.role)) {
    container.append(renderProjectMilestoneDeadlines({ api, element, field, makeTable, activityDate, projects: state.projects }));
  }
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar projetos", "secondary");
  submit.type = "submit";
  form.append(field("q", "Nome ou código completo do projeto", { optional: true, maxLength: 120 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  const download = element("a", "Baixar este recorte de projetos em JSON", "secondary");
  function showProjects(projects, query = "") {
    download.href = `${base}/export${query}`;
    results.replaceChildren(...(projects.length ? projects.map(renderProject)
      : [element("p", "Nenhum projeto neste recorte da filial.", "empty")]));
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const q = new FormData(form).get("q").trim();
    const query = q ? `?${new URLSearchParams({ q })}` : "";
    submit.disabled = true;
    try {
      const { projects } = await api(`${base}${query}`);
      showProjects(projects, query);
      status.textContent = `Projetos exibidos: ${projects.length}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  showProjects(state.projects);
  if (state.actor.role === "controller") container.append(renderProjectBillingFiscalQueue());
  container.append(form, status, download, results);

  function renderProject(project) {
    const path = `${base}/${encodeURIComponent(project.id)}`;
    const section = element("section", undefined, "accounting-section");
    const heading = element("div", undefined, "panel-head");
    heading.append(element("h3", project.name));
    if (manager) heading.append(button("Adicionar marco", () => openOperationalForm("Adicionar marco", `${path}/milestones`, [
      { name: "name", label: "Marco" }, { name: "dueDate", label: "Prazo", options: { type: "date", max: project.dueDate } },
    ])));
    if (state.actor.role === "project_member" && project.milestones.length) heading.append(button("Apontar tempo",
      () => openOperationalForm("Apontar tempo trabalhado", `${path}/time`, [
        { name: "milestoneId", label: "Marco", options: { choices: project.milestones.map(item => [item.id, item.name]) } },
        { name: "workDate", label: "Data do trabalho", options: { type: "date" } },
        { name: "minutes", label: "Minutos trabalhados", options: { type: "number", min: 1 } }, { name: "description", label: "Atividade" },
      ])));
    section.append(heading, element("p", `Prazo ${project.dueDate} · Orçamento ${accountingMoney(project.budgetMinor, project.currency)} · ${project.approvedMinutes} min aprovados`));
    if (project.description) section.append(element("p", project.description));
    if (project.milestones.length) {
      const canReview = manager || state.actor.role === "controller";
      const columns = canReview ? ["Marco", "Prazo", "Aceite"] : ["Marco", "Prazo"];
      section.append(makeTable(columns, project.milestones.map(item => {
        const row = [item.name, item.dueDate];
        if (canReview) row.push(renderMilestoneAcceptance(project, item, {
          actor: state.actor, api, element, button, makeTable, openOperationalForm, activityDate,
        }));
        return row;
      })));
    }
    const labels = { SUBMITTED: "Em análise", PENDING: "Em análise", APPROVED: "Aprovado", REJECTED: "Rejeitado" };
    const rows = project.timeEntries.map(entry => {
      const actions = element("div", undefined, "filter");
      if (manager && ["SUBMITTED", "PENDING"].includes(entry.status)) {
        for (const [action, title] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
          actions.append(button(title, () => openOperationalForm(`${title} apontamento`,
            `${path}/time/${encodeURIComponent(entry.id)}/actions/${action}`, [{ name: "reason", label: "Justificativa" }])));
        }
      }
      const milestone = project.milestones.find(item => item.id === entry.milestoneId);
      return [entry.workDate, milestone?.name ?? "—", entry.description, entry.minutes, labels[entry.status] ?? entry.status, entry.reviewReason || "—", actions];
    });
    if (rows.length) section.append(makeTable(["Data", "Marco", "Atividade", "Minutos", "Situação", "Parecer", "Ações"], rows));
    if (["project_manager", "controller"].includes(state.actor.role)) section.append(
      renderProjectFinancialOverview(project, { api, element, field, makeTable, accountingMoney }),
      renderProjectBudgetRevisions(project, { actor: state.actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney, activityDate }),
      renderProjectStaffing(project), renderProjectLaborCosts(project), renderProjectIndirectCosts(project, {
        actor: state.actor, api, element, field, button, makeTable, openOperationalForm, currentAccountingMonth,
        renderPostingPreview: renderProjectPostingPreview, activityDate,
      }), renderProjectContract(project),
    );
    return section;
  }
}

function renderProjectContract(project) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/contract`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Contrato e medições internas"), output);
  const actor = state.actor;
  const status = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const reviewBlockers = { PROJECT_CONTRACT_ACCESS_DENIED: "Revisão reservada à controladoria",
    PROJECT_MEASUREMENT_SEGREGATION: "A revisão exige outra pessoa" };
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const filters = element("form", undefined, "filter");
  filters.hidden = true;
  const submit = element("button", "Consultar medições", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da medição", { optional: true, choices: [["", "Todas"], ...Object.entries(status)] }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }), submit);
  output.before(filters);
  let billing;
  async function load(selected = {}, cursor) {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    submit.disabled = true;
    const params = new URLSearchParams({ limit: "50", reviewAction: "1" });
    if (selected.status) params.set("status", selected.status);
    if (selected.asOf) params.set("asOf", selected.asOf);
    if (cursor) params.set("cursor", cursor);
    output.textContent = "Consultando o contrato do projeto…";
    try {
      const { contract, measurements, total, nextCursor, asOf } = await api(`${path}?${params}`);
      filters.hidden = !contract && !asOf;
      if (!contract) {
        output.replaceChildren(element("p", "Nenhum contrato interno registrado neste projeto."));
        if (!asOf && actor.role === "project_manager") output.append(button("Registrar contrato", () => openOperationalForm("Registrar contrato interno", path, [
          { name: "reference", label: "Referência do acordo", options: { maxLength: 120 } },
          { name: "customerId", customer: true, options: { optional: true } },
          { name: "agreedMinor", label: `Valor acordado em unidades mínimas (${project.currency})`, options: { maxLength: 19 } }, reason,
        ])));
      } else {
        const amount = value => accountingMoney(value, contract.currency);
        output.replaceChildren(element("h4", contract.reference), makeTable(["Acordado", "Em revisão", "Aprovado", "Saldo para medir"], [[
          ...[contract.agreedMinor, contract.pendingMinor, contract.approvedMinor, contract.availableMinor].map(amount),
        ]]));
        if (contract.customer) output.prepend(element("p", `Tomador do contrato · ${contract.customer.name}`));
        if (contract.customerAmendment) {
          const amendment = contract.customerAmendment;
          output.append(element("p", `Vínculo registrado por ${amendment.createdBy} · ${activityDate(amendment.createdAt)} · ${amendment.reason}`));
        }
        if (!asOf && !contract.customer && actor.role === "project_manager") output.append(button("Vincular tomador", () =>
          openOperationalForm("Vincular tomador ao contrato", `${path}/customer`, [{ name: "customerId", customer: true }, reason])));
        if (!asOf && actor.role === "project_manager" && BigInt(contract.availableMinor) > 0n && project.milestones.length) output.append(button("Registrar medição",
          () => openOperationalForm("Registrar medição de entrega", `${path}/measurements`, [
            { name: "milestoneId", label: "Marco", options: { choices: project.milestones.map(row => [row.id, row.name]) } },
            { name: "reference", label: "Referência da medição", options: { maxLength: 120 } },
            { name: "measuredOn", label: "Data da medição", options: { type: "date", max: project.dueDate } },
            { name: "amountMinor", label: `Valor medido em unidades mínimas (${contract.currency})`, options: { maxLength: 19 } },
            { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } }, reason,
          ], "A medição reserva saldo do contrato para revisão da controladoria.")));
        const rows = measurements.map(record => {
          const controls = element("div", undefined, "filter");
          const dossier = element("a", "Baixar dossiê da medição em JSON", "secondary");
          const dossierParams = new URLSearchParams({ reviewAction: "1", ...(asOf ? { asOf } : {}) });
          dossier.href = `${path}/measurements/${encodeURIComponent(record.id)}/export?${dossierParams}`;
          controls.append(dossier);
          if (record.reviewAction.allowed) {
            for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
              () => openOperationalForm(`${label} medição`, `${path}/measurements/${encodeURIComponent(record.id)}/review`, [reason], "", { decision })));
          } else if (!asOf && record.status === "PENDING" && reviewBlockers[record.reviewAction.blocker]) {
            controls.append(element("p", reviewBlockers[record.reviewAction.blocker]));
          }
          const milestone = project.milestones.find(row => row.id === record.milestoneId);
          return [record.reference, milestone?.name ?? "—", record.measuredOn, amount(record.amountMinor), record.evidenceReference,
            status[record.status], record.reviewReason ?? record.reason, controls];
        });
        output.append(rows.length ? makeTable(["Medição", "Marco", "Data", "Valor", "Evidência", "Situação", "Justificativa", "Ações"], rows)
          : element("p", "Nenhuma medição registrada."));
      }
      if (asOf) output.prepend(element("p", `Situação registrada até o fim de ${asOf} (UTC).`));
      if (contract || asOf) {
        output.append(element("p", `${total} medições no recorte.`));
        const download = element("a", "Baixar contrato e medições em JSON", "secondary");
        download.href = `${path}/export?${params}`;
        download.download = "contrato-e-medicoes-projeto.json";
        output.append(download);
        if (cursor) output.append(button("Primeira página", () => void load(selected)));
        if (nextCursor) output.append(button("Próxima página", () => void load(selected, nextCursor)));
      }
      if (contract && !asOf && !billing) {
        billing = renderProjectBilling(project);
        details.append(billing);
      }
      if (billing) billing.hidden = Boolean(asOf);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; submit.disabled = false; }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load(Object.fromEntries(new FormData(filters)));
  });
  return details;
}

function renderProjectBillingFiscalQueue() {
  const path = "/api/projects/billing/fiscal-queue";
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  const customers = { ACTIVE: "Ativo", INACTIVE: "Inativo", MISSING: "Sem tomador" };
  const references = { MISSING: "Sem referência", PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const blockers = { CUSTOMER_NOT_LINKED: "Tomador ausente", CUSTOMER_INACTIVE: "Tomador inativo",
    FISCAL_OPERATION_NOT_LINKED: "Referência de operação fiscal pendente",
    FISCAL_OPERATION_INTEGRATION_REQUIRED: "Integração fiscal pendente" };
  const submit = element("button", "Consultar fila fiscal", "secondary");
  submit.type = "submit";
  const { searchForm, searchMessage, projectField } = buildProjectLookup({ api, element, field, projects: state.projects });
  form.append(projectField, field("period", "Competência da medição", { type: "month", optional: true }),
    field("billingId", "UUID da preparação de cobrança", { maxLength: 36, optional: true }),
    field("reference", "Trecho da referência comercial", { maxLength: 120, optional: true }),
    field("customerStatus", "Situação do tomador", { choices: [["", "Todas"], ...Object.entries(customers)], optional: true }),
    field("fiscalReferenceStatus", "Situação da referência fiscal", { choices: [["", "Todas"], ...Object.entries(references)], optional: true }),
    field("fiscalReferenceFrom", "Declaração a partir de (UTC)", { type: "date", optional: true }),
    field("fiscalReferenceTo", "Declaração até (UTC)", { type: "date", optional: true }),
    field("minPendingReviewDays", "Espera mínima das revisões pendentes (dias)", { type: "number", min: 0, max: 2147483647, optional: true }), submit);
  const next = button("Próxima página", () => {
    const params = new URLSearchParams(current);
    params.set("cursor", cursor);
    void load(params);
  });
  next.hidden = true;
  let current = new URLSearchParams();
  let cursor = null;
  let loaded = false;
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    status.textContent = "Consultando fila fiscal…";
    try {
      params.set("reviewTiming", "1");
      const report = await api(`${path}?${params}`);
      const rows = report.rows.map(row => {
        const dossier = element("a", "Baixar dossiê em JSON", "secondary");
        dossier.href = `/api/projects/${encodeURIComponent(row.projectId)}/billing/${encodeURIComponent(row.id)}/readiness/export`;
        const reviewTime = row.pendingReviewDays !== null ? `${row.pendingReviewDays} d em revisão`
          : row.reviewDurationDays !== null ? `${row.reviewDurationDays} d até o parecer` : "—";
        return [row.reference, row.id, row.projectId, row.period, customers[row.customerStatus], references[row.fiscalReferenceStatus], row.fiscalReferenceDeclaredOn ?? "—",
          reviewTime, row.fiscalBlockerCodes.map(code => blockers[code] ?? code).join(" · "), dossier];
      });
      const exportPage = element("a", "Baixar página em JSON", "secondary");
      exportPage.href = `${path}/export?${params}`;
      const summary = element("section");
      const { total, groups, maxPendingReviewDays } = report.summary;
      summary.append(element("p", `Cobranças aprovadas no recorte: ${total}.`));
      if (maxPendingReviewDays !== null) summary.append(element("p",
        `Maior espera no recorte em ${report.reviewReferenceDate} (UTC): ${maxPendingReviewDays} d.`));
      if (groups.length) summary.append(makeTable(["Tomador", "Referência fiscal", "Cobranças no recorte"],
        groups.map(row => [customers[row.customerStatus], references[row.fiscalReferenceStatus], row.count])));
      output.replaceChildren(summary, rows.length ? makeTable(["Referência comercial", "UUID da cobrança", "ID do projeto", "Competência", "Tomador", "Referência fiscal",
        "Data da declaração (UTC)", "Tempo de revisão", "Pendências fiscais", "Dossiê"], rows)
        : element("p", "Nenhuma cobrança aprovada no recorte."), exportPage);
      status.textContent = `${rows.length} preparação(ões) de cobrança nesta página.`;
      current = params;
      cursor = report.nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = next.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(form)].filter(([, value]) => value)));
  });
  details.addEventListener("toggle", () => { if (details.open && !loaded) void load(current); });
  details.append(element("summary", "Fila fiscal de cobranças da filial"), searchForm, searchMessage, form, status, output, next);
  return details;
}

function renderProjectBilling(project) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/billing`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { PENDING: "Em revisão", APPROVED: "Preparação aprovada", REJECTED: "Rejeitada" };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar preparações", "secondary");
  submit.type = "submit";
  filters.append(field("period", "Competência da medição", { type: "month", optional: true }),
    field("measurementId", "UUID da medição", { maxLength: 36, optional: true }),
    field("reference", "Trecho da referência comercial", { maxLength: 120, optional: true }),
    field("status", "Situação da preparação", { choices: [["", "Todas"], ...Object.entries(statuses)], optional: true }), submit);
  details.append(element("summary", "Preparação de cobrança"), filters, output);
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const actor = state.actor;
  let loaded = false;
  const readFilters = () => new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    params.set("limit", "50");
    const query = `?${params}`;
    output.textContent = "Consultando preparações…";
    try {
      const { drafts, eligibleMeasurements, draftCount, nextCursor, measurementsTruncated } = await api(path + query);
      output.replaceChildren();
      if (actor.role === "project_manager" && eligibleMeasurements.length) output.append(button("Preparar cobrança", () => openOperationalForm(
        "Preparar cobrança interna", path, [
          { name: "measurementId", label: "Medição aprovada", options: { choices: eligibleMeasurements.map(row => [row.id,
            `${row.reference} · ${accountingMoney(row.amountMinor, row.currency)}`]) } },
          { name: "reference", label: "Referência da preparação", options: { maxLength: 120 } }, reason,
        ], "A preparação usa o valor integral da medição aprovada.")));
      const rows = drafts.map(row => {
        const controls = element("div", undefined, "filter");
        if (row.status === "APPROVED") {
          const draftPath = `${path}/${encodeURIComponent(row.id)}`;
          const readinessPath = `${draftPath}/readiness`;
          const diagnostic = element("div");
          diagnostic.setAttribute("role", "status");
          const consult = button("Conferir prontidão", async () => {
            consult.disabled = true;
            diagnostic.textContent = "Consultando prontidão…";
            try {
              const { readiness, fiscalReference } = await api(readinessPath);
              diagnostic.replaceChildren(makeTable(["Etapa", "Pendências"], [
                ["Emissão fiscal", readiness.fiscal.blockers.map(blocker => blocker.description).join(" · ") || "—"],
                ["Contabilização", readiness.accounting.blockers.map(blocker => blocker.description).join(" · ") || "—"],
              ]));
              diagnostic.append(renderBillingFiscalReference(`${draftPath}/fiscal-references`, actor, fiscalReference, reason));
            } catch (error) { diagnostic.textContent = error.message; }
            finally { consult.disabled = false; }
          });
          const download = element("a", "Baixar dossiê em JSON", "secondary");
          download.href = `${readinessPath}/export`;
          controls.append(consult, download, diagnostic);
          if (actor.role === "controller") controls.append(renderBillingServiceEvidence(`${draftPath}/service-evidence`),
            renderProjectPostingPreview(`${draftPath}/posting-preview`));
        }
        if (actor.role === "controller" && row.status === "PENDING" && row.createdBy !== actor.id) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
            () => openOperationalForm(`${label} preparação`, `${path}/${encodeURIComponent(row.id)}/review`, [reason], "", { decision })));
        }
        return [row.reference, row.measurementReference, accountingMoney(row.amountMinor, row.currency), statuses[row.status],
          row.reviewReason ?? row.reason, controls];
      });
      output.append(rows.length ? makeTable(["Referência", "Medição", "Valor", "Situação", "Justificativa", "Ações"], rows)
        : element("p", "Nenhuma preparação de cobrança neste recorte."));
      output.append(element("p", `${draftCount} preparações no recorte.`));
      if (actor.role === "project_manager" && measurementsTruncated) output.append(element("p", "A seleção mostra as 100 medições elegíveis mais recentes."));
      if (params.has("cursor")) output.append(button("Primeira página", () => {
        const firstPage = new URLSearchParams(params);
        firstPage.delete("cursor");
        void load(firstPage);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const nextPage = new URLSearchParams(params);
        nextPage.set("cursor", nextCursor);
        void load(nextPage);
      }));
      const download = element("a", "Baixar preparações de cobrança em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !loaded) void load();
  });
  return details;
}

function renderBillingServiceEvidence(path) {
  const section = element("div");
  const output = element("div");
  output.setAttribute("role", "status");
  const messages = {
    REFERENCE_REQUIRED: "A conferência exige uma referência fiscal aprovada.",
    SERVICE_DRAFT_NOT_FOUND: "Nenhuma preparação de serviços da filial corresponde à referência aprovada.",
    DIVERGENT: "A preparação de serviços apresenta divergências.",
    MATCHED: "Os dados da preparação de serviços correspondem à cobrança.",
  };
  const fields = { CUSTOMER: "Tomador", CUSTOMER_INACTIVE: "Tomador inativo no cadastro atual",
    CURRENCY: "Moeda", AMOUNT: "Valor", SERVICE_STATUS: "Situação da preparação",
    REFERENCE_REUSED: "Referência aprovada em outra cobrança da filial" };
  const consult = button("Conferir preparação de serviços", async () => {
    consult.disabled = true;
    output.textContent = "Conferindo preparação de serviços…";
    try {
      const report = await api(path);
      output.replaceChildren(element("p", messages[report.status]));
      if (report.serviceDraft) {
        const { expected, serviceDraft } = report;
        const states = { DRAFT: "Em revisão", READY: "Revisada", CANCELLED: "Cancelada" };
        output.append(makeTable(["Referência", "Cobrança", "Valor da preparação", "Data da medição", "Data do serviço", "Situação em teste"], [[
          report.reference,
          accountingMoney(expected.amountMinor, expected.currency), accountingMoney(serviceDraft.amountMinor, serviceDraft.currency),
          expected.measuredOn, serviceDraft.performedOn, states[serviceDraft.status],
        ]]));
      }
      if (report.differences.length) output.append(element("p", report.differences.map(code => fields[code]).join(" · ")));
      const download = element("a", "Baixar conferência da preparação em JSON", "secondary");
      download.href = `${path}/export`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { consult.disabled = false; }
  });
  section.append(consult, output);
  return section;
}

function renderBillingFiscalReference(path, actor, reference, reason) {
  const section = element("div");
  const statuses = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  if (reference) {
    section.append(makeTable(["Referência declarada", "Situação", "Declaração", "Revisão"], [[
      reference.reference, statuses[reference.status],
      `${reference.createdBy} · ${activityDate(reference.createdAt)} · ${reference.reason}`,
      reference.reviewedBy ? `${reference.reviewedBy} · ${activityDate(reference.reviewedAt)} · ${reference.reviewReason}` : "—",
    ]]));
  }
  if (actor.role === "project_manager" && (!reference || reference.status === "REJECTED")) {
    section.append(button("Declarar referência fiscal", () => openOperationalForm("Declarar referência fiscal interna", path, [
      { name: "reference", label: "Referência da operação fiscal", options: { maxLength: 160 } }, reason,
    ])));
  }
  if (actor.role === "controller" && reference?.status === "PENDING" && reference.createdBy !== actor.id) {
    for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
      section.append(button(`${label} referência`, () => openOperationalForm(`${label} referência fiscal`,
        `${path}/${encodeURIComponent(reference.id)}/review`, [reason], "", { decision })));
    }
  }
  section.append(renderBillingFiscalReferenceHistory(path, statuses));
  return section;
}

function renderBillingFiscalReferenceHistory(path, statuses) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar histórico", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da declaração", { choices: [["", "Todas"], ...Object.entries(statuses)], optional: true }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const output = element("div");
  const next = button("Próxima página", () => {
    const params = new URLSearchParams(current);
    params.set("cursor", cursor);
    void load(params);
  });
  next.hidden = true;
  let current = new URLSearchParams();
  let cursor;
  let loaded = false;
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    notice.textContent = "Consultando histórico…";
    try {
      const report = await api(`${path}?${params}`);
      const rows = report.references.map(reference => [
        reference.reference, statuses[reference.status], reference.createdBy, activityDate(reference.createdAt), reference.reason,
        reference.reviewedBy ?? "—", reference.reviewedAt ? activityDate(reference.reviewedAt) : "—", reference.reviewReason ?? "—",
      ]);
      const download = element("a", "Baixar página em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      output.replaceChildren(rows.length ? makeTable(["Referência", "Situação", "Autor", "Data da declaração",
        "Justificativa", "Revisor", "Data da revisão", "Parecer"], rows) : element("p", "Nenhuma declaração neste recorte."), download);
      notice.textContent = `${rows.length} declaração(ões) nesta página.`;
      current = params;
      cursor = report.nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = next.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(form)].filter(([, value]) => value)));
  });
  details.addEventListener("toggle", () => { if (details.open && !loaded) void load(current); });
  details.append(element("summary", "Histórico de referências fiscais"), form, notice, output, next);
  return details;
}

function renderProjectPostingPreview(path, {
  fixedPeriod, debitLabel = "Conta de recebíveis", creditLabel = "Conta de receita",
  filename = "previa-contabil-cobranca-projeto.json",
} = {}) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Calcular prévia contábil", "secondary");
  submit.type = "submit";
  form.append(fixedPeriod ? element("p", `Competência ${fixedPeriod}`)
    : field("period", "Competência aberta", { type: "month", value: currentAccountingMonth() }),
    field("debitAccount", debitLabel, { maxLength: 40 }),
    field("creditAccount", creditLabel, { maxLength: 40 }), submit);
  details.append(element("summary", "Simular partidas contábeis"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Calculando prévia…";
    const data = new FormData(form);
    try {
      const report = await api(path, Object.fromEntries(data));
      output.replaceChildren(element("p", report.status === "READY" ? "Partidas simuladas para conferência antes da proposta."
        : "Partidas simuladas. A efetivação segue bloqueada."),
        makeTable(["Conta", "Débito", "Crédito"], report.lines.map(line => [
          line.account, accountingMoney(line.debitMinor, report.currency), accountingMoney(line.creditMinor, report.currency),
        ])),
        button("Baixar prévia contábil em JSON", () => downloadJson(element, report, filename)));
      if (report.blockers?.includes("LEDGER_AMOUNT_OUT_OF_RANGE")) {
        output.prepend(element("p", "O valor ultrapassa o limite por partida do razão."));
      }
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

function renderProjectLaborCosts(project) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/labor-costs`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const status = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar apurações", "secondary");
  submit.type = "submit";
  filters.append(field("periodFrom", "Competência inicial", { type: "month", optional: true }),
    field("periodTo", "Competência final", { type: "month", optional: true }),
    field("asOf", "Data de corte (UTC)", { type: "date", optional: true }),
    field("status", "Situação da apuração", { optional: true, choices: [["", "Todas"], ...Object.entries(status)] }), submit);
  details.append(element("summary", "Apuração de mão de obra"), filters, output);
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const selectedFilters = () => new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
  async function load(params = selectedFilters()) {
    if (submit.disabled) return;
    const query = params.size ? `?${params}` : "";
    submit.disabled = true;
    output.textContent = "Consultando apurações…";
    try {
      const { costs, nextCursor, summary } = await api(path + query);
      output.replaceChildren();
      const asOf = params.get("asOf");
      if (asOf) output.append(element("p", `Situação ao fim de ${asOf} em UTC.`));
      if (!asOf && state.actor.role === "project_manager") output.append(button("Solicitar apuração mensal", () => openOperationalForm(
        "Apurar custo de mão de obra", path, [
          { name: "period", label: "Competência", options: { type: "month", value: currentAccountingMonth() } },
          { name: "hourlyRateMinor", label: `Custo por hora em unidades mínimas (${project.currency})`, options: { maxLength: 19 } }, reason,
        ], "A apuração usa os apontamentos aprovados da competência e preserva a tarifa proposta para revisão.")));
      if (summary?.length) output.append(makeTable(["Moeda", "Situação", "Apurações", "Minutos registrados", "Total apurado no recorte"],
        summary.map(row => [row.currency, status[row.status], row.count, row.approvedMinutes, accountingMoney(row.costMinor, row.currency)])));
      const rows = costs.map(cost => {
        const controls = element("div", undefined, "filter");
        if (!asOf && state.actor.role === "controller" && cost.status === "PENDING" && cost.createdBy !== state.actor.id) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
            () => openOperationalForm(`${label} apuração`, `${path}/${encodeURIComponent(cost.id)}/review`, [reason], "", { decision })));
        }
        return [cost.period, cost.entryCount, cost.approvedMinutes, accountingMoney(cost.hourlyRateMinor, cost.currency),
          accountingMoney(cost.costMinor, cost.currency), status[cost.status], cost.reviewReason ?? cost.reason, controls];
      });
      output.append(rows.length ? makeTable(["Competência", "Apontamentos", "Minutos aprovados", "Custo por hora", "Custo apurado", "Situação", "Parecer", "Ações"], rows)
        : element("p", "Nenhuma apuração neste recorte do projeto."));
      const download = element("a", "Baixar apurações de mão de obra em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.append(download);
      if (params.has("cursor")) output.append(button("Voltar ao início", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  return details;
}

function renderProjectStaffing(project) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/staffing`;
  const details = element("details", undefined, "accounting-section");
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar alocações", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da alocação", { optional: true, choices: [
    ["", "Todas"], ["ALLOCATED", "Alocada"], ["RELEASED", "Liberada"],
  ] }), field("plannedFrom", "Início do recorte planejado", { type: "date", optional: true }),
  field("plannedTo", "Fim do recorte planejado", { type: "date", optional: true }), submit);
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  const manager = state.actor.role === "project_manager";
  const download = element("a", "Baixar resumo completo por posição em JSON", "secondary");
  download.href = `${path}/summary/export`;
  details.append(element("summary", "Alocação de colaboradores"));
  if (manager) details.append(renderCandidates());
  details.append(filters, result, download);

  async function load(selection) {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = selection ?? new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
    params.set("limit", "50");
    result.textContent = "Consultando alocações…";
    try {
      const { allocations, total, nextCursor } = await api(`${path}?${params}`);
      result.replaceChildren();
      const rows = allocations.map(record => [record.collaboratorName, record.collaboratorCode, record.startsOn, record.endsOn,
        record.weeklyMinutes, record.status === "ALLOCATED" ? "Alocado" : "Liberado", record.releaseReason ?? record.reason,
        manager && record.status === "ALLOCATED" ? button("Liberar alocação", () => openOperationalForm("Liberar alocação",
          `${path}/${encodeURIComponent(record.id)}/release`, [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }])) : "—",
      ]);
      result.append(rows.length ? makeTable(["Colaborador", "Código", "Início", "Fim", "Minutos semanais", "Situação", "Justificativa", "Ação"], rows)
        : element("p", "Nenhuma alocação neste recorte."));
      result.append(element("p", `${total} alocações no recorte. ${allocations.length} nesta página.`));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void load(page);
      };
      if (params.has("cursor")) result.append(button("Primeira página", () => visit()));
      if (nextCursor) result.append(button("Próxima página", () => visit(nextCursor)));
      const summaryParams = new URLSearchParams([...params].filter(([key]) => key === "plannedFrom" || key === "plannedTo"));
      download.href = `${path}/summary/export${summaryParams.size ? `?${summaryParams}` : ""}`;
      download.textContent = summaryParams.size ? "Baixar resumo do período por posição em JSON" : "Baixar resumo completo por posição em JSON";
      details.dataset.loaded = "true";
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  function renderCandidates() {
    const panel = element("details");
    const form = element("form", undefined, "filter");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    const submit = element("button", "Consultar colaboradores disponíveis", "secondary");
    submit.type = "submit";
    form.append(field("startsOn", "Início da alocação", { type: "date", max: project.dueDate }),
      field("endsOn", "Fim da alocação", { type: "date", max: project.dueDate }), submit);
    form.addEventListener("change", () => { output.replaceChildren(); });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const period = Object.fromEntries(new FormData(form));
      submit.disabled = true;
      output.textContent = "Consultando colaboradores…";
      try {
        const { collaborators, truncated } = await api(`${path}/candidates?${new URLSearchParams(period)}`);
        if (Object.entries(period).some(([key, value]) => new FormData(form).get(key) !== value)) return;
        output.replaceChildren(collaborators.length ? button(`Alocar entre ${period.startsOn} e ${period.endsOn}`, () => openOperationalForm(
          "Alocar colaborador", path, [
            { name: "collaboratorId", label: "Colaborador", options: { choices: collaborators.map(row => [row.id, `${row.code} · ${row.name}`]) } },
            { name: "weeklyMinutes", label: "Minutos planejados por semana", options: { type: "number", min: 1, max: 2400 } },
            { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
          ], "A alocação é exclusiva no intervalo selecionado.", period)) : element("p", "Nenhum colaborador elegível neste intervalo."));
        if (truncated) output.append(element("p", "Exibindo um recorte dos colaboradores disponíveis."));
      } catch (error) { output.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    panel.append(element("summary", "Planejar nova alocação"), form, output);
    return panel;
  }
}

function partnerPicker(name, optional = false, country, kind = "customer") {
  const group = element("div", undefined, "accounting-section");
  const supplier = kind === "supplier";
  const partner = supplier ? "fornecedor" : "cliente";
  const search = field("partnerSearch", `Buscar ${partner} pelo nome`, { optional: true });
  const input = search.querySelector("input");
  const placeholder = `Selecione um ${partner}`;
  const picker = field(name, supplier ? "Fornecedor cadastrado" : "Cliente cadastrado", { choices: [["", placeholder]], optional });
  const control = picker.querySelector("select");
  const message = element("p");
  message.setAttribute("aria-live", "polite");
  const refresh = button("Buscar", async () => {
    refresh.disabled = true;
    try {
      const params = new URLSearchParams({ search: input.value });
      if (country) params.set("country", country);
      const resource = supplier ? "suppliers" : "customers";
      const partners = (await api(`/api/catalog/${resource}?${params}`))[resource];
      const choices = [["", placeholder], ...partners.map(item => [item.id, item.name])];
      const selected = control.value;
      control.replaceChildren(...choices.map(([value, label]) => {
        const option = element("option", label);
        option.value = value;
        return option;
      }));
      control.value = choices.some(([value]) => value === selected) ? selected : "";
      message.textContent = !partners.length ? `Nenhum ${partner} encontrado.` : partners.length === 100 ? "Refine a busca para ver outros resultados." : "";
    } catch (error) { message.textContent = error.message; }
    finally { refresh.disabled = false; }
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); refresh.click(); }
  });
  group.append(search, refresh, message, picker);
  refresh.click();
  return group;
}

function renderCrm(container) {
  const base = "/api/crm/opportunities";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Oportunidades comerciais"));
  if (state.actor.role === "crm_agent") header.append(button("Nova oportunidade", () => openOperationalForm("Nova oportunidade", base, [
    { name: "partnerId", customer: true }, { name: "title", label: "Oportunidade" },
    { name: "estimatedAmountMinor", label: "Valor estimado (R$)", minor: true, options: { optional: true, inputMode: "decimal" } },
  ])));
  const statuses = { OPEN: "Aberta", QUALIFIED: "Qualificada", PROPOSAL: "Proposta", WON: "Ganha", LOST: "Perdida" };
  const states = { qualify: "Qualificar", propose: "Avançar para proposta", win: "Marcar como ganha", lose: "Encerrar como perdida", link: "Vincular venda" };
  const opportunityRow = opportunity => {
    const path = `${base}/${encodeURIComponent(opportunity.id)}`;
    const actions = element("div", undefined, "filter");
    const history = element("details");
    history.append(element("summary", "Histórico"));
    history.addEventListener("toggle", async () => {
      if (!history.open || history.dataset.loaded) return;
      const body = element("p", "Carregando histórico…");
      history.replaceChildren(history.firstChild, body);
      try {
        const { opportunity: detail } = await api(path);
        const list = element("ol");
        for (const event of detail.history) {
          const author = state.personas.find(person => person.id === event.actorId)?.name ?? event.actorId;
          list.append(element("li", `${activityDate(event.occurredAt)} · ${author} · ${states[event.action] ?? "Abertura"}${event.reason ? ` · ${event.reason}` : ""}`));
        }
        body.replaceWith(list);
        history.dataset.loaded = "true";
      } catch (error) { body.textContent = error.message; }
    });
    actions.append(history);
    const keys = [];
    if (state.actor.role === "crm_agent" && opportunity.status === "OPEN") keys.push("qualify");
    if (state.actor.role === "crm_agent" && opportunity.status === "QUALIFIED") keys.push("propose");
    if (state.actor.role === "crm_manager" && opportunity.status === "PROPOSAL") keys.push("win");
    if (state.actor.role === "crm_manager" && ["OPEN", "QUALIFIED", "PROPOSAL"].includes(opportunity.status)) keys.push("lose");
    if (state.actor.role === "crm_manager" && opportunity.status === "WON" && !opportunity.salesOrderId) keys.push("link");
    for (const action of keys) actions.append(button(states[action], async () => {
      const fields = [{ name: "reason", label: "Justificativa" }];
      if (action === "link") {
        try {
          const { orders } = await api(`${path}/eligible-sales`);
          if (!orders.length) { feedback("Nenhum pedido elegível para este cliente e filial.", true); return; }
          fields.unshift({ name: "salesOrderId", label: "Pedido do cliente", options: { choices: orders.map(order => [order.id,
            `${purchaseNumber(order)} · ${statusText(order.status)}`]) } });
        } catch (error) { feedback(error.message, true); return; }
      }
      openOperationalForm(states[action], `${path}/actions/${action}`, fields);
    }));
    return [opportunity.title, opportunity.partnerName, statuses[opportunity.status],
      ...(opportunity.stageDays === undefined ? [] : [opportunity.stageDays]),
      opportunity.estimatedAmountMinor == null ? "—" : accountingMoney(opportunity.estimatedAmountMinor, opportunity.currency),
      opportunity.salesOrderId ? purchaseNumber({ id: opportunity.salesOrderId }) : "—", actions];
  };
  const filter = element("form", undefined, "filter");
  const submit = element("button", "Consultar oportunidades", "secondary");
  submit.type = "submit";
  filter.append(field("status", "Etapa comercial", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("partnerId", "UUID do cliente", { optional: true, maxLength: 36 }),
    field("minStageDays", "Mínimo de dias na etapa aberta", { optional: true, type: "number", min: 0, max: 3650 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  const showOpportunities = ({ opportunities, summary, nextCursor }, params) => {
    const download = element("a", "Baixar esta página e o resumo em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    results.replaceChildren();
    const showStageAge = params.has("minStageDays");
    if (summary.length) results.append(makeTable(["Etapa", "Moeda", "Oportunidades no recorte", "Estimativas somadas", "Sem estimativa", "Com venda vinculada",
      ...(showStageAge ? ["Maior idade da etapa (dias)"] : [])],
      summary.map(row => [statuses[row.status], row.currency, row.opportunityCount, accountingMoney(row.estimatedTotalMinor, row.currency),
        row.missingEstimateCount, row.linkedSaleCount, ...(showStageAge ? [row.maxStageDays] : [])])));
    results.append(opportunities.length
      ? makeTable(["Oportunidade", "Cliente", "Etapa", ...(showStageAge ? ["Dias na etapa"] : []), "Valor estimado", "Pedido", "Ações"], opportunities.map(opportunityRow))
      : element("p", "Nenhuma oportunidade neste recorte.", "empty"), download);
    if (params.has("cursor") || nextCursor) {
      const navigation = element("div", undefined, "filter");
      const selection = new URLSearchParams(params);
      selection.delete("cursor");
      if (params.has("cursor")) navigation.append(button("Primeira página", () => loadOpportunities(selection)));
      if (nextCursor) {
        const next = new URLSearchParams(selection);
        next.set("cursor", nextCursor);
        navigation.append(button("Próxima página", () => loadOpportunities(next)));
      }
      results.append(navigation);
    }
    status.textContent = `Exibindo ${opportunities.length} oportunidades. O resumo abrange todo o recorte.`;
  };
  async function loadOpportunities(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Consultando oportunidades…";
    try {
      showOpportunities(await api(`${base}?${params}`), params);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  filter.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams({ limit: "100" });
    for (const [key, value] of new FormData(filter)) {
      const selected = value.trim();
      if (selected) params.set(key, key === "currency" ? selected.toUpperCase() : selected);
    }
    void loadOpportunities(params);
  });
  showOpportunities(state.opportunityRegistry, new URLSearchParams({ limit: "100" }));
  container.replaceChildren(header, filter, status, results, renderCommercialQuotations(state.commercialQuotations, state.opportunityRegistry.opportunities, {
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney,
    }), renderServiceTickets(state.serviceTickets, {
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate, purchaseNumber,
    }), renderServiceEscalationQueue({
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderServiceLevelPolicies(state.serviceLevels, {
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }), renderCommercialContacts(state.commercialContacts, {
      actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate,
    }));
  if (state.portalGrant) container.append(renderCustomerPortalGrant(state.portalGrant.grant, { element, button, openOperationalForm, activityDate }));
}

function canReadInventoryCounts() {
  return ["warehouse", "controller"].includes(state.actor?.role);
}

const countLabels = { open: "Abrir contagem", submit: "Registrar quantidade", approve: "Aprovar ajuste", reject: "Rejeitar contagem" };

function renderInventoryCounts() {
  const section = element("section", undefined, "accounting-section");
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h3", "Contagem cíclica"));
  if (state.actor.role === "warehouse" && state.stock.length) {
    heading.append(button(countLabels.open, () => openInventoryCommand("open")));
  }
  const labels = { OPEN: "Aguardando contagem", COUNTED: "Aguardando decisão", APPROVED: "Ajuste aprovado", REJECTED: "Rejeitada" };
  const countRow = count => {
    const controls = element("div", undefined, "filter");
    const identity = element("details");
    identity.append(element("summary", "UUID da contagem"), element("p", count.id));
    const actions = [];
    if (state.actor.role === "warehouse" && count.status === "OPEN") actions.push("submit");
    if (state.actor.role === "controller" && count.status === "COUNTED") actions.push("approve");
    if (state.actor.role === "controller" && ["OPEN", "COUNTED"].includes(count.status)) actions.push("reject");
    for (const action of actions) controls.append(button(countLabels[action], () => openInventoryCommand(action, count)));
    controls.append(identity);
    return [count.sku, labels[count.status], count.expectedOnHand, count.countedQuantity ?? "—", count.reason ?? "—", controls];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar contagens", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da contagem", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("sku", "SKU completo", { optional: true, maxLength: 120 }), field("countId", "UUID da contagem", { optional: true, maxLength: 36 }),
    field("openedFrom", "Abertura inicial (UTC)", { optional: true, type: "date" }),
    field("openedTo", "Abertura final (UTC)", { optional: true, type: "date" }),
    field("result", "Comparação com saldo da abertura", { optional: true, choices: [
      ["", "Todas"], ["UNCOUNTED", "Sem quantidade registrada"], ["MATCH", "Sem diferença"], ["SHORTAGE", "Falta"], ["SURPLUS", "Sobra"],
    ] }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  function show({ counts, total, nextCursor }, params) {
    const download = element("a", "Baixar este recorte de contagens em JSON", "secondary");
    download.href = `/api/inventory/counts/export?${params}`;
    results.replaceChildren(counts.length
      ? makeTable(["SKU", "Situação", "Saldo na abertura", "Quantidade contada", "Justificativa", "Ações"], counts.map(countRow))
      : element("p", "Nenhuma contagem neste recorte da filial.", "empty"), download);
    status.textContent = `${total} contagens no recorte. ${counts.length} nesta página.`;
    const visit = cursor => {
      const target = new URLSearchParams(params);
      if (cursor) target.set("cursor", cursor);
      else target.delete("cursor");
      void load(target);
    };
    if (params.has("cursor")) results.append(button("Primeira página", () => visit()));
    if (nextCursor) results.append(button("Próxima página", () => visit(nextCursor)));
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Consultando contagens…";
    try {
      show(await api(`/api/inventory/counts?${params}`), params);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    void load(params);
  });
  show(state.inventoryCounts, new URLSearchParams({ limit: "50" }));
  section.append(heading, element("p", "O ajuste altera somente as quantidades da posição principal."), form, status, results);
  return section;
}

function canReadTreasury() {
  return canReadAccounting() || state.actor?.role === "treasury";
}

function canManageCatalog() {
  return state.actor?.role === "master_data";
}

async function loadTreasury(version, filters) {
  const query = new URLSearchParams({ limit: 50, ...filters });
  const response = await api(`/api/treasury/forecast${query.size ? `?${query}` : ""}`);
  if (version === state.selectionVersion) state.treasury = response.forecast ?? response;
}

function currentAccountingMonth() {
  const parts = new Intl.DateTimeFormat("pt-BR", { month: "2-digit", year: "numeric", timeZone: "America/Sao_Paulo" })
    .formatToParts(new Date());
  return `${parts.find(({ type }) => type === "year").value}-${parts.find(({ type }) => type === "month").value}`;
}

async function loadAccounting(version) {
  const month = state.accountingPeriod ?? currentAccountingMonth();
  const query = `?period=${encodeURIComponent(month)}`;
  const [ledger, { periods }, reconciliation, chart, openingBalances, trialBalance] = await Promise.all([
    api(`/api/accounting/ledger${query}&limit=50`), api("/api/accounting/periods"), api(`/api/accounting/reconciliation${query}`),
    api("/api/accounting/accounts"), api("/api/accounting/opening-balances?limit=50"), api(`/api/accounting/trial-balance${query}`),
  ]);
  if (version !== state.selectionVersion) return;
  state.accounting = { ...ledger, periods, month, reconciliation, chart, openingBalances, trialBalance };
}

function accountingMoney(minor, code) {
  const amount = BigInt(minor);
  const absolute = amount < 0n ? -amount : amount;
  const units = absolute / 100n;
  const signed = amount < 0n ? (units ? -units : -0) : units;
  const cents = String(absolute % 100n).padStart(2, "0");
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .formatToParts(signed).map(({ type, value }) => type === "fraction" ? cents : value).join("");
}

function renderAnalytics(container) {
  const { updatedAt, definitions, purchases, sales, production, quality, maintenance } = state.analytics;
  const counts = [["Compras", purchases.total, purchases.byStatus], ["Vendas", sales.total, sales.byStatus],
    ["Produção", production.total, production.byStatus], ["Qualidade", quality.total, quality.byResult],
    ["Manutenção", maintenance.total, maintenance.byStatus]];
  const statusName = code => ({ PASS: "Aprovada", FAIL: "Reprovada", RELEASED: "Liberada", COMPLETED: "Concluída",
    REQUESTED: "Solicitada", IN_PROGRESS: "Em execução" })[code] ?? statusText(code);
  container.replaceChildren(element("h2", "Operação da filial"), element("p", `Consulta em ${activityDate(updatedAt)}`),
    makeTable(["Área", "Registros", "Distribuição por situação"], counts.map(([name, total, breakdown]) => [
      name, total, Object.entries(breakdown).map(([code, count]) => `${statusName(code)} ${count}`).join(" · ") || "—",
    ])), element("p", `Qualidade: ${quality.inspectedQuantity} unidades inspecionadas e ${quality.defectiveQuantity} com defeito. Ativos em indisponibilidade: ${maintenance.activeDowntimes}.`));
  const amounts = [
    ["Compras", purchases.byCurrency, [["Valor dos pedidos", "orderValueMinor"], ["A pagar", "payableMinor"],
      ["Bloqueado", "blockedInvoiceMinor"], ["Pagamento conciliado", "reconciledPaymentMinor"]]],
    ["Vendas", sales.byCurrency, [["Valor dos pedidos", "orderValueMinor"], ["A receber", "receivableMinor"],
      ["A reembolsar", "refundableMinor"], ["Recebido bruto", "collectedMinor"]]],
  ];
  for (const [module, totals, columns] of amounts) {
    const section = element("section", undefined, "accounting-section");
    section.append(element("h3", `${module} por moeda`));
    section.append(totals.length ? makeTable(["Moeda", ...columns.map(([label]) => label)], totals.map(row => [row.currency,
      ...columns.map(([, key]) => accountingMoney(row[key], row.currency)),
    ])) : element("p", "Nenhum movimento com valor neste recorte.", "empty"));
    container.append(section);
  }
  if (production.bySku.length) container.append(element("h3", "Produção por SKU"),
    makeTable(["SKU", "Quantidade solicitada", "Quantidade produzida"], production.bySku.map(row => [row.sku, row.requestedQuantity, row.producedQuantity])));
  const sources = element("details", undefined, "accounting-section");
  const list = element("ul");
  for (const definition of Object.values(definitions)) list.append(element("li", definition));
  sources.append(element("summary", "Origem e critérios dos indicadores"), list);
  container.append(renderAnalyticsHistory(), sources);
  if (state.actor.role === "controller") container.append(renderMasterImportBatches());
}

function renderSupplierDelivery(container) {
  const path = "/api/procurement/supplier-delivery";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar entregas", "secondary");
  submit.type = "submit";
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", dateStyle: "short" }).format(new Date());
  const output = element("section", undefined, "accounting-section");
  output.setAttribute("aria-live", "polite");
  const target = field("targetStatus", "Prazo de entrega previsto", { optional: true, choices: [
    ["", "Todos"], ["WITH_TARGET", "Prazo informado"], ["NO_TARGET", "Sem prazo informado"],
  ] });
  const dueFrom = field("dueFrom", "Entrega prevista a partir de", { type: "date", optional: true });
  const dueTo = field("dueTo", "Entrega prevista até", { type: "date", optional: true });
  target.addEventListener("change", event => {
    const undated = event.target.value === "NO_TARGET";
    for (const boundary of [dueFrom, dueTo]) boundary.querySelector("input").disabled = undated;
  });
  form.append(field("from", "Aprovação a partir de", { type: "date", value: `${today.slice(0, 7)}-01` }),
    field("to", "Aprovação até", { type: "date", value: today }),
    field("supplierId", "UUID do fornecedor", { optional: true, maxLength: 36 }), target, dueFrom, dueTo,
    field("lastReceiptFrom", "Último recebimento a partir de", { type: "date", optional: true }),
    field("lastReceiptTo", "Último recebimento até", { type: "date", optional: true }),
    field("receiptReversal", "Estorno de recebimento", { optional: true, choices: [
      ["", "Todos"], ["WITH_REVERSAL", "Com estorno"], ["WITHOUT_REVERSAL", "Sem estorno"],
    ] }), submit);
  container.replaceChildren(element("h2", "Entregas de fornecedores"), form, output,
    renderSupplierDeliveryWorklist({ api, element, field, makeTable }));
  const status = { NO_TARGET: "Sem prazo informado", OPEN: "Em aberto", OVERDUE: "Em atraso", ON_TIME: "No prazo", LATE: "Entregue com atraso" };
  const elapsed = minutes => minutes == null ? "—" : `${minutes} min`;
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando entregas…";
    try {
      const { report } = await api(`${path}?${query}`);
      const showLastReceipt = query.has("lastReceiptFrom") || query.has("lastReceiptTo");
      const showReversals = query.has("receiptReversal");
      const rows = report.orders.map(order => {
        const items = element("details");
        items.append(element("summary", "Ver quantidades"), makeTable(["SKU", "Pedido", "Recebido"],
          order.items.map(item => [item.sku, item.orderedQuantity, item.receivedQuantity])));
        return [purchaseNumber(order), order.supplierName, order.approvedOn, order.deliveryDueDate ?? "—", status[order.deliveryStatus],
          elapsed(order.firstReceiptMinutes), elapsed(order.completeReceiptMinutes), ...(showLastReceipt ? [order.lastReceiptOn ?? "—"] : []),
          ...(showReversals ? [order.reversedReceiptCount] : []), items];
      });
      output.replaceChildren(element("p", `Datas de aprovação e recebimento no fuso ${report.timeZone}. Os tempos partem da aprovação do pedido.`),
        ...(report.total === undefined ? [] : [element("p", `Pedidos no recorte: ${report.total}.`)]),
        rows.length ? makeTable(["Pedido", "Fornecedor", "Aprovado em", "Entrega prevista", "Situação", "Até o primeiro recebimento",
          "Até completar o recebimento", ...(showLastReceipt ? ["Último recebimento vigente"] : []),
          ...(showReversals ? ["Recebimentos estornados"] : []), "Itens"], rows)
          : element("p", "Nenhum pedido aprovado neste recorte."));
      const navigation = element("div", undefined, "filter");
      if (query.has("cursor")) {
        const first = new URLSearchParams(query);
        first.delete("cursor");
        navigation.append(button("Primeira página", () => load(first)));
      }
      if (report.nextCursor) {
        const next = new URLSearchParams(query);
        next.set("cursor", report.nextCursor);
        navigation.append(button("Próximos pedidos", () => load(next)));
      }
      const download = element("a", "Baixar página de desempenho em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      download.download = "desempenho-entregas-fornecedores.json";
      navigation.append(download);
      output.append(navigation);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value)));
  });
}

function renderOperationalAlerts(container) {
  const path = "/api/ops/alerts";
  const actor = state.actor;
  const header = element("div", undefined, "panel-head");
  const filter = element("form", undefined, "filter");
  const result = element("section", undefined, "accounting-section");
  result.setAttribute("aria-live", "polite");
  const categories = { DATABASE: "Banco de dados", HTTP: "HTTP", INTEGRATION: "Integração", PROCESS: "Processo" };
  const severities = { LOW: "Baixa", MEDIUM: "Média", HIGH: "Alta", CRITICAL: "Crítica" };
  const statuses = { OPEN: "Aberto", ACKNOWLEDGED: "Reconhecido", CLOSED: "Encerrado" };
  const ages = { UNDER_24H: "Menos de 24 h", FROM_24H_TO_72H: "De 24 h a menos de 72 h", AT_LEAST_72H: "72 h ou mais" };
  const actions = { acknowledge: "Reconhecer", close: "Encerrar" };
  const actionBlockers = { OPERATIONAL_ALERT_ACCESS_DENIED: "A controladoria é responsável por esta ação.",
    OPERATIONAL_ALERT_SEGREGATION: "A ação exige uma pessoa distinta de quem registrou o alerta.",
    OPERATIONAL_ALERT_STATE: "A situação do alerta mudou. Consulte novamente.",
    OPERATIONAL_ALERT_HISTORICAL_READ_ONLY: "Consulta histórica" };
  header.append(element("h2", "Alertas da filial"));
  if (actor.role === "operations") header.append(button("Registrar alerta", () => openOperationalForm("Registrar alerta operacional", path, [
    { name: "reference", label: "Referência do alerta", options: { maxLength: 120 } },
    { name: "category", label: "Categoria", options: { choices: Object.entries(categories) } },
    { name: "severity", label: "Gravidade", options: { choices: Object.entries(severities) } },
    { name: "summary", label: "Ocorrência observada", options: { multiline: true, maxLength: 400 } },
    { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } },
  ])));
  const targetLabels = { WITHIN: "Dentro da meta", EXCEEDED: "Acima da meta" };
  function display({ alerts, nextCursor, summary, statusCounts, acknowledgment, resolution, resolutionTarget, filteredCount },
    params = new URLSearchParams({ alertActions: "1" })) {
    const asOf = params.get("asOf");
    const rows = alerts.map(alert => {
      const history = element("details");
      const alertPath = `${path}/${encodeURIComponent(alert.id)}`;
      const dossier = element("a", "Baixar dossiê do alerta em JSON", "secondary");
      const dossierQuery = new URLSearchParams({ alertActions: "1", ...(asOf ? { asOf } : {}) });
      dossier.href = `${alertPath}/export?${dossierQuery}`;
      history.append(element("summary", "Ver histórico"), makeTable(["Ação", "Data", "Responsável", "Justificativa", "Evidência"], [
        ["Registro", activityDate(alert.createdAt), alert.createdBy === "system:http-5xx" ? "Detecção de falhas HTTP" : alert.createdBy, "—", alert.evidenceReference],
        ...alert.history.map(event => [actions[event.action] ?? event.action, activityDate(event.occurredAt), event.actorId, event.reason, event.evidenceReference ?? "—"]),
      ]), dossier);
      const action = ({ OPEN: "acknowledge", ACKNOWLEDGED: "close" })[alert.status];
      const diagnosis = alert.alertActions?.[action];
      const control = diagnosis?.allowed ? button(actions[action], () => {
        const fields = [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }];
        if (action === "close") fields.push({ name: "evidenceReference", label: "Referência da evidência de encerramento", options: { maxLength: 160 } });
        openOperationalForm(`${actions[action]} alerta`, `${alertPath}/actions/${action}`, fields);
      }) : actionBlockers[diagnosis?.blocker] ?? "—";
      return [alert.reference, categories[alert.category], severities[alert.severity], alert.summary, statuses[alert.status],
        alert.stageAgeHours ?? "—", ...(resolutionTarget ? [targetLabels[alert.resolutionTargetStatus] ?? "—"] : []), history, control];
    });
    result.replaceChildren(rows.length ? makeTable(["Referência", "Categoria", "Gravidade", "Ocorrência", "Situação", "Horas na etapa",
      ...(resolutionTarget ? ["Meta de resolução"] : []), "Histórico", "Ação"], rows)
      : element("p", "Nenhum alerta no recorte selecionado."));
    const pending = element("section");
    pending.append(element("h3", "Pendências no recorte"), element("p", `${summary.pendingCount} alertas pendentes.`));
    if (summary.groups.length) pending.append(makeTable(["Categoria", "Gravidade", "Tempo desde o registro", "Alertas"],
      summary.groups.map(row => [categories[row.category], severities[row.severity], ages[row.ageBand], row.count])));
    result.prepend(pending);
    if (asOf) result.prepend(element("p", `Situação ao fim de ${asOf} (UTC).`));
    if (statusCounts) result.prepend(makeTable(["Situação no recorte", "Alertas"],
      Object.entries(statuses).map(([status, label]) => [label, statusCounts[status]])));
    if (acknowledgment) result.prepend(makeTable(["Alertas reconhecidos no recorte", "Reconhecimento mínimo (min)",
      "Reconhecimento médio (min)", "Reconhecimento máximo (min)"], [[acknowledgment.count, acknowledgment.minimumMinutes ?? "—",
      acknowledgment.averageMinutes ?? "—", acknowledgment.maximumMinutes ?? "—"]]));
    if (resolution) result.prepend(makeTable(["Alertas encerrados no recorte", "Resolução mínima (min)", "Resolução média (min)",
      "Resolução máxima (min)"], [[resolution.count, resolution.minimumMinutes ?? "—",
      resolution.averageMinutes ?? "—", resolution.maximumMinutes ?? "—"]]));
    if (filteredCount !== undefined) result.prepend(element("p", `${filteredCount} alertas correspondem ao filtro da meta.`));
    if (resolutionTarget) result.prepend(element("h3", `Encerramentos em relação à meta de ${resolutionTarget.minutes} min`),
      makeTable(["Gravidade", "Dentro da meta", "Acima da meta"], [
        ["Todas", resolutionTarget.withinCount, resolutionTarget.exceededCount],
        ...resolutionTarget.bySeverity.map(row => [severities[row.severity], row.withinCount, row.exceededCount]),
      ]));
    const navigation = element("div", undefined, "filter");
    if (params.has("cursor")) {
      const firstPage = new URLSearchParams(params);
      firstPage.delete("cursor");
      navigation.append(button("Primeira página", () => load(firstPage)));
    }
    if (nextCursor) {
      const nextPage = new URLSearchParams(params);
      nextPage.set("cursor", nextCursor);
      navigation.append(button("Próximos alertas", () => load(nextPage)));
    }
    const download = element("a", "Baixar página de alertas em JSON", "secondary");
    download.href = `${path}/export${params.size ? `?${params}` : ""}`;
    download.download = "alertas-operacionais.json";
    navigation.append(download);
    result.append(navigation);
  }
  const submit = element("button", "Consultar", "secondary");
  submit.type = "submit";
  filter.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("category", "Categoria", { optional: true, choices: [["", "Todas"], ...Object.entries(categories)] }),
    field("severity", "Gravidade", { optional: true, choices: [["", "Todas"], ...Object.entries(severities)] }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }),
    field("asOf", "Situação ao fim de (UTC)", { type: "date", optional: true }),
    field("createdFrom", "Registro inicial (UTC)", { type: "date", optional: true }),
    field("createdTo", "Registro final (UTC)", { type: "date", optional: true }),
    field("acknowledgedFrom", "Reconhecimento inicial (UTC)", { type: "date", optional: true }),
    field("acknowledgedTo", "Reconhecimento final (UTC)", { type: "date", optional: true }),
    field("closedFrom", "Encerramento inicial (UTC)", { type: "date", optional: true }),
    field("closedTo", "Encerramento final (UTC)", { type: "date", optional: true }),
    field("resolutionTargetMinutes", "Meta de resolução (min)", { type: "number", min: 1, max: 525600, optional: true }),
    field("resolutionTargetStatus", "Cumprimento da meta", { optional: true, choices: [["", "Todos"], ...Object.entries(targetLabels)] }),
    field("ageBand", "Tempo desde o registro", { optional: true, choices: [["", "Todos"], ...Object.entries(ages)] }),
    field("minStageHours", "Mínimo de horas na etapa", { type: "number", min: 0, max: 87600, optional: true }),
    field("maxStageHours", "Máximo de horas na etapa", { type: "number", min: 0, max: 87600, optional: true }), submit);
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    params.set("alertActions", "1");
    const query = params.size ? `?${params}` : "";
    result.textContent = "Consultando alertas…";
    try { display(await api(`${path}${query}`), params); }
    catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filter.addEventListener("submit", event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(filter)].filter(([, value]) => value)));
  });
  container.replaceChildren(header, filter, result);
  display(state.operationalAlerts);
  container.append(renderIntegrationAlertCoverage(), renderOperationalMetricsHistory());
}

function renderIntegrationAlertCoverage() {
  const path = "/api/ops/alerts/integration-coverage";
  const section = element("section", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { NFE_PREVIEW: "Pré-entrada de NF-e", MASTER_IMPORT: "Importação cadastral",
    OPENING_STOCK_RECONCILIATION: "Conferência do estoque inicial", TAX_CATALOG_PUBLICATION: "Publicação de teste do catálogo tributário",
    PROJECT_BILLING_FISCAL_REFERENCE: "Referência fiscal de faturamento de projeto",
    TRANSPORT_FISCAL_PREVIEW: "Prévia fiscal de transporte", BANK_BALANCE_EVIDENCE: "Evidência de saldo bancário",
    NFE_INTERNAL_TEST: "Ensaio interno de NF-e reprovado", INVENTORY_POSTING_EVIDENCE: "Minuta de ajuste de inventário rejeitada",
    MASTER_IMPORT_MANIFEST: "Evidência de manifesto cadastral rejeitada",
    ROLLOUT_PARALLEL_REVIEW: "Conferência da operação paralela rejeitada",
    ROLLOUT_CUTOVER_REHEARSAL: "Ensaio de corte e retorno devolvido",
    CROSS_BORDER_EVIDENCE: "Evidência Brasil–Portugal devolvida",
    NFE_INTERNAL_TEST_REVIEW: "Ensaio interno de NF-e rejeitado no parecer",
    ROLLOUT_CUTOVER_WINDOW: "Janela de corte devolvida" };
  const alertStatuses = { OPEN: "Aberto", ACKNOWLEDGED: "Reconhecido", CLOSED: "Encerrado" };
  const download = element("a", "Baixar cobertura em JSON", "secondary");
  download.href = `${path}/export`;
  let currentQuery = "";
  async function loadCoverage(query = currentQuery) {
    output.textContent = "Consultando cobertura…";
    download.hidden = true;
    const { from, to, calendar, sources, detail, daily, dailySource } = await api(`${path}${query}`);
    function sourceCount(row, key, status, accessibleLabel) {
      if (row[key] === "0") return row[key];
      const params = new URLSearchParams({ detailSource: row.source, detailStatus: status, detailLifecycle: "1", detailTiming: "1" });
      if (calendar) {
        params.set("from", calendar.from);
        params.set("to", calendar.to);
      }
      const count = button(row[key], () => void consultCoverage(params), "secondary");
      count.setAttribute("aria-label", `${accessibleLabel}: ${row[key]} · ${labels[row.source] ?? row.source}`);
      return count;
    }
    const range = calendar ? `${calendar.from} a ${calendar.to} · ${calendar.timeZone}`
      : `${activityDate(from)} a ${activityDate(to)}`;
    output.replaceChildren(element("p", range),
      makeTable(["Fonte", "Evidências elegíveis", "Alertas registrados", "Aguardando alerta"],
        sources.map(row => [labels[row.source] ?? row.source, row.eligible,
          sourceCount(row, "materialized", "MATERIALIZED", "Consultar evidências com alerta registrado"),
          sourceCount(row, "pending", "PENDING", "Consultar evidências que aguardam alerta")])));
    if (daily) {
      output.append(element("h4", dailySource ? `Cobertura diária · ${labels[dailySource]}` : "Cobertura diária da filial"),
        makeTable(["Dia da evidência", "Evidências elegíveis", "Alertas registrados", "Aguardando alerta", "Evidências"],
          daily.map(row => {
            const dayQuery = new URLSearchParams({ from: row.day, to: row.day, detailLifecycle: "1" });
            if (dailySource) dayQuery.set("detailSource", dailySource);
            const details = row.eligible === "0" ? "—" : button("Consultar dia", () => void consultCoverage(dayQuery));
            if (row.eligible !== "0") details.setAttribute("aria-label", `Consultar evidências de ${row.day}`);
            return [row.day, row.eligible, row.materialized, row.pending, details];
          })));
    }
    if (detail) {
      if (detail.filteredCount !== undefined) output.append(element("p", `${detail.filteredCount} evidência(s) no recorte.`));
      if (detail.targetSummary?.length) {
        output.append(element("h4", `Meta de registro · ${detail.filters.targetHours} h`),
          makeTable(["Fonte", "Situação", "Dentro da meta", "Acima da meta"], detail.targetSummary.map(row => [
            labels[row.source] ?? row.source, row.status === "MATERIALIZED" ? "Alerta registrado" : "Aguardando alerta",
            row.withinTarget, row.overTarget,
          ])));
      }
      if (detail.timingSummary?.length) {
        output.append(makeTable(["Fonte", "Situação", "Menos de 1 h", "1 a 23 h", "24 a 71 h", "72 h ou mais"],
          detail.timingSummary.map(row => [labels[row.source] ?? row.source,
            row.status === "MATERIALIZED" ? "Alerta registrado" : "Aguardando alerta",
            row.lessThan1, row.from1To23, row.from24To71, row.from72])));
      }
      const target = detail.filters.targetHours !== undefined;
      const timing = detail.filters.timing === "1" || detail.filters.minHours !== undefined || detail.filters.timingSummary === "1" || target
        || detail.filters.maxHours !== undefined || detail.filters.alertFrom !== undefined || detail.filters.alertTo !== undefined;
      output.append(detail.entries.length ? makeTable(["Fonte", "Referência interna", "Data da evidência",
        ...(timing ? ["Registro do alerta", "Horas decorridas"] : []), ...(target ? ["Meta de registro"] : []),
        "Estado do alerta", "Alerta"], detail.entries.map(row => {
        const alert = row.alertId ? element("a", "Baixar dossiê do alerta em JSON") : "Aguardando registro";
        if (row.alertId) alert.href = `/api/ops/alerts/${encodeURIComponent(row.alertId)}/export`;
        return [labels[row.source], row.evidenceReference, activityDate(row.observedAt),
          ...(timing ? [row.alertCreatedAt ? activityDate(row.alertCreatedAt) : "—", row.elapsedHours] : []),
          ...(target ? [row.targetStatus === "WITHIN" ? "Dentro da meta" : "Acima da meta"] : []),
          alertStatuses[row.alertStatus] ?? "—", alert];
      })) : element("p", "Nenhuma evidência nos filtros de detalhamento."));
      const paging = new URLSearchParams(query);
      if (paging.has("detailCursor")) {
        const first = new URLSearchParams(paging);
        first.delete("detailCursor");
        output.append(button("Primeiras evidências", () => consultCoverage(first)));
      }
      if (detail.nextCursor) {
        paging.set("detailCursor", detail.nextCursor);
        output.append(button("Próximas evidências", () => consultCoverage(paging)));
      }
    }
    currentQuery = query;
    download.href = `${path}/export${query}`;
    download.hidden = false;
  }
  const controls = element("form", undefined, "filter");
  const consult = element("button", "Consultar cobertura", "secondary");
  consult.type = "submit";
  async function consultCoverage(params) {
    if (consult.disabled) return;
    consult.disabled = true;
    try {
      await loadCoverage(params.size ? `?${params}` : "");
      for (const [name] of new FormData(controls)) controls.elements.namedItem(name).value = params.get(name) ?? "";
    } catch (error) { output.textContent = error.message; }
    finally { consult.disabled = false; }
  }
  controls.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(controls)].filter(([, value]) => value));
    if ([...query.keys()].some(key => key.startsWith("detail"))) {
      query.set("detailLifecycle", "1");
      query.set("detailTiming", "1");
    }
    void consultCoverage(query);
  });
  controls.append(field("from", "Data inicial", { type: "date", optional: true }),
    field("to", "Data final", { type: "date", optional: true }),
    field("daily", "Cobertura por dia do período", { optional: true, choices: [["", "Sem série diária"], ["1", "Incluir série diária"]] }),
    field("dailySource", "Fonte na série diária", { optional: true, choices: [["", "Todas as fontes"], ...Object.entries(labels)] }),
    field("detailSource", "Detalhar fonte", { optional: true, choices: [["", "Sem filtro de fonte"], ...Object.entries(labels)] }),
    field("detailStatus", "Detalhar situação", { optional: true, choices: [["", "Sem filtro de situação"],
      ["PENDING", "Aguardando alerta"], ["MATERIALIZED", "Alerta registrado"]] }),
    field("detailAlertStatus", "Estado do alerta registrado", { optional: true, choices: [["", "Todos"], ...Object.entries(alertStatuses)] }),
    field("detailAlertFrom", "Alertas registrados a partir de (UTC)", { type: "date", optional: true }),
    field("detailAlertTo", "Alertas registrados até (UTC)", { type: "date", optional: true }),
    field("detailTimingSummary", "Distribuição por tempo de espera", { optional: true, choices: [["", "Ocultar distribuição"],
      ["1", "Mostrar distribuição"]] }),
    field("detailMinHours", "Mínimo de horas desde a evidência até o alerta ou a consulta", { type: "number", min: 0, max: 876000, optional: true }),
    field("detailMaxHours", "Máximo de horas completas até o alerta ou a consulta", { type: "number", min: 0, max: 876000, optional: true }),
    field("detailTargetHours", "Meta de registro em horas", { type: "number", min: 0, max: 876000, optional: true }),
    field("detailTargetStatus", "Prazo de registro", { optional: true, choices: [
      ["", "Todos"], ["WITHIN", "Dentro da meta"], ["EXCEEDED", "Acima da meta"],
    ] }),
    field("detailReference", "Referência interna completa", { optional: true, maxLength: 67 }), consult, download);
  const status = element("p");
  status.setAttribute("role", "status");
  if (state.actor.role === "operations") {
    const scan = button("Varrer últimos sete dias", async () => {
      if (consult.disabled) return;
      scan.disabled = consult.disabled = true;
      status.textContent = "Executando varredura…";
      try {
        const { created } = await api(`${path}/scan`, {});
        status.textContent = `Alertas registrados na varredura: ${created}.`;
        const first = new URLSearchParams(currentQuery);
        first.delete("detailCursor");
        await loadCoverage(first.size ? `?${first}` : "").catch(error => { output.textContent = error.message; });
      } catch (error) { status.textContent = error.message; }
      finally { scan.disabled = consult.disabled = false; }
    });
    controls.append(scan);
  }
  section.append(element("h3", "Cobertura dos alertas de integração"),
    element("p", "Preencha as duas datas para consultar até 31 dias da filial. Com os campos em branco, a consulta usa os últimos sete dias."),
    controls, status, output);
  return section;
}

function renderOperationalMetricsHistory() {
  const path = "/api/ops/metrics/history";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar métricas", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const alertStatuses = { MISSING: "Sem registro", RECORDED: "Com alerta registrado" };
  form.append(field("hours", "Duração da janela em horas", { type: "number", min: 1, max: 720, value: 24 }),
    field("throughDate", "Último dia completo (UTC)", { optional: true, type: "date" }),
    field("httpAlertStatus", "Situação do alerta automático 5xx", {
      optional: true, choices: [["", "Todas"], ...Object.entries(alertStatuses)],
    }), field("capacityLimit", "Limite de respostas por 5 minutos", { optional: true, inputMode: "numeric", maxLength: 30 }), submit);
  section.append(element("h3", "Histórico de respostas HTTP da filial"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando métricas…";
    try {
      const query = new URLSearchParams(new FormData(form));
      query.set("hourly", "1");
      if (!query.get("httpAlertStatus")) query.delete("httpAlertStatus");
      if (!query.get("throughDate")) query.delete("throughDate");
      if (!query.get("capacityLimit")) query.delete("capacityLimit");
      const { asOf, throughDate, buckets, maxHours, completeTotals, coverage, capacity, failureStreaks, coverageGaps, trafficPeaks, httpAlertCoverage, hourly } =
        await api(`${path}?${query}`);
      const { intervalMinutes, observedIntervals, requestedIntervals, missingIntervals, partialInterval } = coverage;
      const download = element("a", "Baixar histórico HTTP em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      download.download = "historico-respostas-http.json";
      form.elements.namedItem("hours").max = maxHours;
      output.replaceChildren(element("p", `Consulta em ${activityDate(asOf)} · intervalos de ${intervalMinutes} minutos · até ${maxHours} horas disponíveis para consulta.`),
        element("p", `${observedIntervals} dos ${requestedIntervals} intervalos completos têm amostras. Faltam amostras em ${missingIntervals} intervalos.`),
        partialInterval
          ? element("p", `Intervalo em curso desde ${activityDate(partialInterval.windowStart)} ${partialInterval.observed ? 'com amostras parciais' : 'sem amostras até a consulta'}.`)
          : element("p", `Janela encerrada ao fim de ${throughDate} (UTC).`),
        element("p", "Totais dos intervalos completos com amostras"),
        makeTable(["Respostas", "Erros 4xx", "Erros 5xx", "Intervalos com erros 5xx"], [
          [completeTotals.requestCount, completeTotals.clientErrorCount, completeTotals.serverErrorCount, completeTotals.intervalsWithServerErrors],
        ]));
      const hours = element("details");
      hours.append(element("summary", "Resumo por hora em UTC"),
        makeTable(["Início (UTC)", "Término exclusivo (UTC)", "Respostas", "Erros 4xx", "Erros 5xx", "Intervalos com amostra", "Intervalos sem amostra"],
          hourly.map(row => [row.startAt, row.endBefore, row.requestCount, row.clientErrorCount, row.serverErrorCount, row.observedIntervals, row.missingIntervals])));
      output.append(hours);
      if (capacity) {
        const { limit, p95, withinCount, exceededCount, recent, truncated } = capacity;
        const capacityDetails = element("details");
        capacityDetails.append(element("summary", `Capacidade observada (${exceededCount} intervalos acima do limite)`),
          makeTable(["Limite de respostas", "Percentil 95", "Intervalos no limite ou abaixo", "Intervalos acima do limite"],
            [[limit, p95 ?? "Sem amostras completas", withinCount, exceededCount]]));
        if (recent.length) {
          if (truncated) capacityDetails.append(element("p", `Exibindo os ${recent.length} intervalos mais recentes acima do limite.`));
          capacityDetails.append(makeTable(["Início do intervalo", "Respostas", "Erros 4xx", "Erros 5xx"], recent.map(row => [
            activityDate(row.windowStart), row.requestCount, row.clientErrorCount, row.serverErrorCount,
          ])));
        }
        output.append(capacityDetails);
      }
      const { eligibleCount, recordedCount, missingCount, recent, truncated, status, filteredCount } = httpAlertCoverage;
      const alertCoverage = element("details");
      alertCoverage.append(element("summary", `Cobertura dos alertas automáticos 5xx (${recordedCount} de ${eligibleCount})`),
        element("p", `${missingCount} intervalos completos atingiram o limiar nas amostras persistidas e estão sem registro de alerta.`));
      if (status) {
        alertCoverage.open = true;
        alertCoverage.append(element("p", `${alertStatuses[status]} · ${filteredCount} intervalo(s) no recorte.`));
      }
      if (recent.length) {
        if (truncated) alertCoverage.append(element("p", `Exibindo os ${recent.length} intervalos elegíveis mais recentes.`));
        alertCoverage.append(makeTable(["Início do intervalo", "Instâncias que atingiram o limiar", "Alerta"], recent.map(row => {
          if (!row.alertId) return [activityDate(row.windowStart), row.eligibleInstances, "Sem registro"];
          const dossier = element("a", "Baixar dossiê do alerta");
          dossier.href = `/api/ops/alerts/${encodeURIComponent(row.alertId)}/export`;
          return [activityDate(row.windowStart), row.eligibleInstances, dossier];
        })));
      }
      output.append(alertCoverage);
      const peaks = [["Maior volume", trafficPeaks.busiest], ["Maior proporção de erros 5xx", trafficPeaks.highestServerErrorRate]]
        .filter(([, row]) => row);
      if (peaks.length) {
        output.append(element("h4", "Picos em intervalos completos"),
          makeTable(["Critério", "Início do intervalo", "Respostas", "Erros 5xx"], peaks.map(([label, row]) => [
            label, activityDate(row.windowStart), row.requestCount, row.serverErrorCount,
          ])));
      }
      if (failureStreaks.recent.length) {
        output.append(element("h4", "Sequências de intervalos com erros 5xx"),
          element("p", failureStreaks.truncated ? `Exibindo as 20 sequências mais recentes de ${failureStreaks.count} encontradas.`
            : `${failureStreaks.count} sequências em intervalos completos.`),
          makeTable(["Início", "Término exclusivo", "Intervalos", "Respostas", "Erros 5xx"], failureStreaks.recent.map(row => [
            activityDate(row.startAt), activityDate(row.endBefore), row.intervalCount, row.requestCount, row.serverErrorCount,
          ])));
      }
      if (coverageGaps.count) {
        const { longest, recent, count, truncated } = coverageGaps;
        const gaps = element("details");
        gaps.append(element("summary", `Períodos completos sem amostras (${count})`),
          element("p", `Maior período sem amostras: ${longest.intervalCount * intervalMinutes} minutos, de ${activityDate(longest.startAt)} até ${activityDate(longest.endBefore)}.`));
        if (truncated) gaps.append(element("p", `Exibindo os ${recent.length} períodos mais recentes.`));
        gaps.append(makeTable(["Início", "Término exclusivo", "Intervalos sem amostras"], recent.map(gap => [
          activityDate(gap.startAt), activityDate(gap.endBefore), gap.intervalCount,
        ])));
        output.append(gaps);
      }
      output.append(
        buckets.length ? makeTable(["Início do intervalo", "Respostas", "Erros 4xx", "Erros 5xx"], buckets.map(row => [
          partialInterval && Date.parse(row.windowStart) === Date.parse(partialInterval.windowStart)
            ? `${activityDate(row.windowStart)} · Em curso` : activityDate(row.windowStart),
          row.requestCount, row.clientErrorCount, row.serverErrorCount,
        ])) : element("p", "Nenhuma métrica gravada neste período."), download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

function renderAnalyticsHistory() {
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const month = currentAccountingMonth();
  const [year, period] = month.split("-").map(Number);
  const first = new Date(Date.UTC(year, period - 6, 1)).toISOString().slice(0, 7);
  const submit = element("button", "Consultar histórico", "secondary");
  submit.type = "submit";
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  form.append(field("from", "Mês inicial", { type: "month", value: first }), field("to", "Mês final", { type: "month", value: month }),
    field("baselineMonth", "Mês base da comparação", { type: "month", optional: true }),
    field("targetMonth", "Mês final da comparação", { type: "month", optional: true }),
    field("productSku", "SKU de produção e qualidade", { optional: true, maxLength: 120 }),
    field("cashCurrency", "Moeda dos movimentos de caixa", { optional: true, maxLength: 3 }), submit);
  section.append(element("h3", "Histórico mensal da filial"), form, result);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    result.textContent = "Consultando histórico…";
    try {
      const query = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      if (query.has("cashCurrency")) query.set("cashCurrency", query.get("cashCurrency").toUpperCase());
      query.set("compare", "1");
      query.set("cashSummary", "1");
      query.set("qualitySummary", "1");
      const { history } = await api(`/api/analytics/operations/history?${query}`);
      const download = element("a", "Baixar histórico em JSON", "secondary");
      download.href = `/api/analytics/operations/history/export?${query}`;
      download.download = "historico-indicadores-operacionais.json";
      const cashColumns = ["Moeda", "Compras pagas", "Vendas recebidas", "Vendas reembolsadas", "Líquido dos movimentos"];
      const cashCells = row => [row.currency, ...[row.purchasePaidMinor, row.salesCollectedMinor, row.salesRefundedMinor, row.netMinor]
        .map(amount => accountingMoney(amount, row.currency))];
      const cash = history.months.flatMap(row => row.cash.map(entry => [row.month, ...cashCells(entry)]));
      const production = history.months.flatMap(row => row.production.map(entry => [row.month, entry.sku, entry.producedQuantity]));
      const formatQualityRate = (basisPoints, unit = "%") => basisPoints === null ? "—" :
        `${(Number(basisPoints) / 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} ${unit}`;
      const qualityValues = row => [row.inspections, row.inspectedQuantity, row.defectiveQuantity, formatQualityRate(row.defectRateBasisPoints)];
      const qualityColumns = ["Inspeções", "Unidades inspecionadas", "Com defeito", "Taxa de defeitos"];
      result.replaceChildren(element("p", `Competências no fuso ${history.timeZone}. Meses em andamento exibem dados parciais.`),
        download,
        makeTable(["Mês", "Competência", "Eventos registrados", ...qualityColumns, "Manutenções solicitadas"],
          history.months.map(row => [row.month, row.complete ? "Completa" : "Em andamento", row.hasEvents ? "Sim" : "Sem eventos",
            ...qualityValues(row.quality), row.maintenance.requestedOrders])),
        element("h4", "Qualidade no intervalo"), makeTable(qualityColumns, [qualityValues(history.qualitySummary)]));
      if (production.length) result.append(element("h4", "Produção por SKU"), makeTable(["Mês", "SKU", "Quantidade produzida"], production));
      if (cash.length) result.append(element("h4", "Movimentos de caixa por moeda"),
        element("p", "O líquido considera os recebimentos, pagamentos e reembolsos deste relatório."),
        makeTable(cashColumns, history.cashSummary.map(cashCells)),
        makeTable(["Mês", ...cashColumns], cash));
      const comparison = history.comparison;
      if (comparison) {
        const { quality, maintenance } = comparison;
        result.append(element("h4", `Variação de ${comparison.previousMonth} para ${comparison.latestMonth}`),
          makeTable(["Indicador", "Diferença"], [["Inspeções", quality.inspections],
            ["Unidades inspecionadas", quality.inspectedQuantity], ["Unidades com defeito", quality.defectiveQuantity],
            ["Taxa de defeitos (pontos percentuais)", formatQualityRate(quality.defectRateChangeBasisPoints, "p.p.")],
            ["Manutenções solicitadas", maintenance.requestedOrders]]));
        if (comparison.production.length) result.append(makeTable(["SKU", "Variação da produção"],
          comparison.production.map(row => [row.sku, row.producedQuantity])));
        if (comparison.cash.length) result.append(makeTable(["Moeda", "Variação das compras pagas", "Variação das vendas recebidas",
          "Variação dos reembolsos", "Variação do líquido"], comparison.cash.map(cashCells)));
      }
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

const resultClosingProposalsPath = "/api/accounting/result-closing-proposals";

function renderResultClosingPreview(month) {
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Gerar prévia", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.append(field("equityAccount", "Código da conta patrimonial de contrapartida", { optional: true, maxLength: 40 }), submit);
  section.append(element("summary", "Prévia de encerramento das contas de resultado"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando resultado acumulado…";
    try {
      const params = new URLSearchParams({ period: month });
      const account = String(new FormData(form).get("equityAccount")).trim();
      if (account) params.set("equityAccount", account);
      const { currencies, unclassifiedAccounts } = await api(`/api/accounting/result-closing-preview?${params}`);
      output.replaceChildren(element("p", `Saldos acumulados até ${month}. A prévia é somente leitura.`));
      for (const { currency, resultMinor, lines, counterpart } of currencies) {
        output.append(element("h4", `Resultado em ${currency} · ${accountingMoney(resultMinor, currency)}`),
          makeTable(["Conta", "Tipo", "Saldo", "Débito proposto", "Crédito proposto"], lines.map(row => [row.account,
            row.type === "REVENUE" ? "Receita" : "Despesa", accountingMoney(row.closingMinor, currency),
            accountingMoney(row.debitMinor, currency), accountingMoney(row.creditMinor, currency)])));
        if (counterpart) output.append(element("p", `Contrapartida ${counterpart.account} · débito ${accountingMoney(counterpart.debitMinor, currency)} · crédito ${accountingMoney(counterpart.creditMinor, currency)}`));
      }
      if (!currencies.length) output.append(element("p", "Nenhuma conta de resultado com saldo neste recorte."));
      if (unclassifiedAccounts.length) output.append(element("h4", "Contas sem classificação no plano atual"),
        makeTable(["Conta", "Moeda", "Saldo"], unclassifiedAccounts.map(row => [row.account, row.currency, accountingMoney(row.closingMinor, row.currency)])));
      if (state.actor.role === "controller" && account && currencies.length && unclassifiedAccounts.every(row => BigInt(row.closingMinor) === 0n)) {
        output.append(button("Solicitar revisão das partidas", () => openOperationalForm("Propor encerramento das contas de resultado",
          resultClosingProposalsPath, [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }],
          "A proposta exige competência aberta e revisão independente.", { period: month, equityAccount: account })));
      }
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

function renderClosingLaterMovements(proposalId) {
  const panel = element("details");
  const path = `${resultClosingProposalsPath}/${encodeURIComponent(proposalId)}/later-movements`;
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar movimentos", "secondary");
  submit.type = "submit";
  form.append(field("impact", "Impacto contábil", { optional: true, choices: [["", "Todos"], ["RESULT", "Contas de resultado"],
    ["UNCLASSIFIED", "Contas sem classificação"], ["OTHER", "Demais contas"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  async function load(selection) {
    if (!panel.open || submit.disabled) return;
    submit.disabled = true;
    const impact = new FormData(form).get("impact");
    const params = selection ?? new URLSearchParams(impact ? { impact } : {});
    const query = params.size ? `?${params}` : "";
    output.textContent = "Consultando movimentos registrados depois do encerramento…";
    try {
      const report = await api(`${path}${query}`);
      const { entryCount, resultEntryCount, unclassifiedEntryCount } = report.summary;
      output.replaceChildren(element("p", `${entryCount} lançamentos posteriores, ${resultEntryCount} com contas de resultado e ${unclassifiedEntryCount} com contas sem classificação.`));
      if (report.entries.length) output.append(makeTable(["Origem", "Referência", "Data contábil", "Moeda", "Linhas de resultado", "Linhas sem classificação"],
        report.entries.map(row => [row.sourceType, row.sourceReference, activityDate(row.occurredAt), row.currency,
          row.resultLineCount, row.unclassifiedLineCount])));
      const navigation = element("div", undefined, "filter");
      if (params.has("cursor")) {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        navigation.append(button("Primeira página", () => load(first)));
      }
      if (report.nextCursor) {
        const next = new URLSearchParams(params);
        next.set("cursor", report.nextCursor);
        navigation.append(button("Próximos movimentos", () => load(next)));
      }
      if (report.resultBalances.length) output.append(element("h4", "Saldos atuais das contas de resultado"),
        makeTable(["Conta", "Moeda", "Saldo"], report.resultBalances.map(row => [row.account, row.currency, accountingMoney(row.closingMinor, row.currency)])));
      const download = element("a", "Baixar movimentos e saldos em JSON", "secondary");
      download.href = `${path}/export${query}`;
      navigation.append(download);
      output.append(navigation);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  panel.addEventListener("toggle", () => void load());
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  panel.append(element("summary", "Movimentos registrados depois do encerramento"), form, output);
  return panel;
}

function renderResultClosingComparison(id) {
  const details = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const path = `${resultClosingProposalsPath}/${encodeURIComponent(id)}/comparison`;
  const statuses = { CURRENT: "As partidas e a classificação conferem com a proposta.",
    CHANGED: "A evidência contábil mudou desde a proposta.", COUNTERPART_UNAVAILABLE: "A conta de contrapartida está indisponível.",
    POSTED: "A proposta foi contabilizada.", REVERSED: "O encerramento da proposta foi estornado.", REJECTED: "A proposta foi rejeitada." };
  const types = { RESULT: "Resultado", COUNTERPART: "Contrapartida", UNCLASSIFIED: "Sem classificação" };
  const amounts = row => {
    if (!row) return "—";
    const money = key => accountingMoney(row[key], row.currency);
    if (row.kind === "UNCLASSIFIED") return `Saldo ${money("closingMinor")}`;
    const type = row.kind === "RESULT" ? `${row.type === "REVENUE" ? "Receita" : "Despesa"} · ` : "";
    return `${type}Débito ${money("debitMinor")} · Crédito ${money("creditMinor")}`;
  };
  let loading = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loading) return;
    loading = true;
    output.textContent = "Comparando a proposta com os saldos atuais…";
    try {
      const report = await api(path);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}?download=1`;
      output.replaceChildren(element("p", statuses[report.status]));
      if (report.differences.length) output.append(makeTable(["Moeda", "Conta", "Tipo", "Proposta", "Atual"],
        report.differences.map(({ proposed, current }) => {
          const row = current ?? proposed;
          return [row.currency, row.account, types[row.kind], amounts(proposed), amounts(current)];
        })));
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  details.append(element("summary", "Comparar com os saldos atuais"), output);
  return details;
}

function renderResultClosingPostingAudit(proposalId) {
  const panel = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const path = `${resultClosingProposalsPath}/${encodeURIComponent(proposalId)}/posting-audit`;
  const statusLabels = { MATCHED: "Confere", MISSING: "Ausente", EXTRA: "Excedente", MISMATCHED: "Divergente" };
  const fieldLabels = { period: "Competência", currency: "Moeda", sourceType: "Tipo", sourceReference: "Referência",
    reversalOf: "Vínculo do estorno", occurredAt: "Horário contábil", lines: "Partidas" };
  panel.append(element("summary", "Conferir encerramento e estorno no razão"), output);
  panel.addEventListener("toggle", async () => {
    if (!panel.open || panel.dataset.loading) return;
    panel.dataset.loading = "true";
    output.textContent = "Conferindo os lançamentos do razão…";
    try {
      const report = await api(path);
      const { matched, missing, extra, mismatched } = report.summary;
      const download = element("a", "Baixar conferência do razão em JSON", "secondary");
      download.href = `${path}?download=1`;
      output.replaceChildren(element("p", `${matched} conferidos, ${missing} ausentes, ${extra} excedentes e ${mismatched} divergentes.`),
        makeTable(["Identificador de origem", "ID no razão", "Moeda", "Situação", "Diferenças"],
          report.entries.map(({ expected, actual, status, changedFields }) => [
            (expected ?? actual).id, actual?.ledgerId ?? "—", (expected ?? actual).currency, statusLabels[status],
            changedFields.map(key => fieldLabels[key] ?? key).join(", ") || "—",
          ])), download);
    } catch (error) { output.textContent = error.message; }
    finally { delete panel.dataset.loading; }
  });
  return panel;
}

function renderResultClosingProposals(month) {
  const panel = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { PENDING: "Pendente", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const postingStatuses = { UNPOSTED: "Sem contabilização", POSTED: "Contabilizada", REVERSED: "Estornada" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar propostas", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da revisão", {
    optional: true, choices: [["", "Todas"], ...Object.entries(statuses)],
  }), field("postingStatus", "Situação da contabilização", {
    optional: true, choices: [["", "Todas"], ...Object.entries(postingStatuses)],
  }), field("reviewedFrom", "Parecer a partir de (UTC)", { optional: true, type: "date" }),
  field("reviewedTo", "Parecer até (UTC)", { optional: true, type: "date" }),
  field("asOf", "Situação até (UTC)", { optional: true, type: "date" }), submit);
  let loading = false;
  function firstPage() {
    const query = new URLSearchParams({ period: month, limit: "50" });
    for (const [name, selected] of new FormData(form)) {
      if (selected) query.set(name, selected);
    }
    return query;
  }
  async function load(query = firstPage()) {
    if (!panel.open || loading) return;
    loading = true;
    submit.disabled = true;
    output.textContent = "Consultando propostas de encerramento…";
    try {
      const { proposals, total, nextCursor, asOf } = await api(`${resultClosingProposalsPath}?${query}`);
      output.replaceChildren(proposals.length ? makeTable(["Conta patrimonial", "Revisão", "Contabilização", "Evidência", "Ações"], proposals.map(proposal => {
        const evidence = element("details");
        const actions = element("div", undefined, "filter");
        evidence.append(element("summary", "Ver partidas e histórico"),
          element("p", `${proposal.createdBy} · ${activityDate(proposal.createdAt)} · ${proposal.reason}`));
        for (const { currency, lines, counterpart } of proposal.snapshot.currencies) {
          evidence.append(makeTable(["Conta", "Moeda", "Débito proposto", "Crédito proposto"],
            [...lines, counterpart].filter(Boolean).map(row => [row.account, currency,
              accountingMoney(row.debitMinor, currency), accountingMoney(row.creditMinor, currency)])));
        }
        if (proposal.reviewedAt) evidence.append(element("p", `${proposal.reviewedBy} · ${activityDate(proposal.reviewedAt)} · ${proposal.reviewReason}`));
        if (!asOf && !proposal.posting && proposal.status !== "REJECTED") evidence.append(renderResultClosingComparison(proposal.id));
        if (proposal.posting) {
          const { accountingDate, postedBy, postedAt, reason, reversal } = proposal.posting;
          evidence.append(element("p", `Contabilização em ${accountingDate} · ${postedBy} · ${activityDate(postedAt)} · ${reason}`));
          if (proposal.posting.supersedesPostingId) evidence.append(element("p", `Substitui a efetivação estornada ${proposal.posting.supersedesPostingId}.`));
          if (!asOf) evidence.append(renderResultClosingPostingAudit(proposal.id), renderClosingLaterMovements(proposal.id));
          if (reversal) evidence.append(element("p", `Estorno em ${reversal.accountingDate} · ${reversal.reversedBy} · ${activityDate(reversal.reversedAt)} · ${reversal.reason}`));
          else if (!asOf && state.actor.role === "accounting_manager" && proposal.createdBy !== state.actor.id) {
            actions.append(button("Estornar encerramento", () => openOperationalForm("Estornar encerramento do resultado",
              `${resultClosingProposalsPath}/${encodeURIComponent(proposal.id)}/reverse`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }],
              "O estorno registra as partidas inversas na mesma competência aberta.")));
          }
        }
        if (!asOf && state.actor.role === "accounting_manager" && proposal.status === "PENDING" && proposal.createdBy !== state.actor.id) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
            actions.append(button(label, () => openOperationalForm(`${label} proposta de encerramento`,
              `${resultClosingProposalsPath}/${encodeURIComponent(proposal.id)}/review`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
          }
        }
        if (!asOf && state.actor.role === "accounting_manager" && proposal.status === "APPROVED" && !proposal.posting && proposal.createdBy !== state.actor.id) {
          actions.append(button("Contabilizar", () => openOperationalForm("Contabilizar encerramento",
            `${resultClosingProposalsPath}/${encodeURIComponent(proposal.id)}/post`,
            [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }],
            "O ERP reconfere as partidas aprovadas e registra o encerramento no razão da filial.")));
        }
        const postingStatus = proposal.posting?.reversal ? "REVERSED" : proposal.posting ? "POSTED" : "UNPOSTED";
        return [proposal.equityAccount, statuses[proposal.status], postingStatuses[postingStatus], evidence, actions];
      })) : element("p", "Nenhuma proposta no recorte consultado."));
      output.prepend(element("p", `${total} propostas no recorte.`));
      if (asOf) output.prepend(element("p", `Propostas, pareceres e lançamentos registrados até o fim de ${asOf} (UTC).`));
      const download = element("a", "Baixar propostas de encerramento em JSON", "secondary");
      download.href = `${resultClosingProposalsPath}/export?${query}`;
      output.append(download);
      const visit = cursor => {
        const page = new URLSearchParams(query);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void load(page);
      };
      if (query.has("cursor")) output.append(button("Primeira página de propostas", () => visit()));
      if (nextCursor) output.append(button("Próxima página de propostas", () => visit(nextCursor)));
    } catch (error) { output.textContent = error.message; }
    finally {
      loading = false;
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });
  panel.append(element("summary", "Propostas de encerramento do resultado"), form, output);
  return panel;
}

function renderTrialBalanceByAccount(month, initialReport) {
  const section = element("section", undefined, "accounting-section");
  const path = "/api/accounting/trial-balance";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar balancete", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.append(field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true }), submit);
  function show({ balances, asOf }) {
    const query = new URLSearchParams({ period: month, ...(asOf ? { asOf } : {}) });
    const download = element("a", "Baixar balancete em JSON", "secondary");
    download.href = `${path}/export?${query}`;
    output.replaceChildren(balances.length ? makeTable(["Conta", "Moeda", "Saldo anterior", "Abertura do mês",
      "Saldo inicial", "Débitos", "Créditos", "Saldo final"], balances.map(row => [row.account, row.currency,
      ...[row.previousMinor, row.openingAdjustmentMinor, row.openingMinor, row.debitMinor, row.creditMinor, row.closingMinor]
        .map(amount => accountingMoney(amount, row.currency))]))
      : element("p", "Nenhum lançamento no recorte.", "empty"), download);
    if (asOf) output.prepend(element("p", `Lançamentos ocorridos até o fim de ${asOf} (UTC).`));
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams({ period: month });
    const asOf = new FormData(form).get("asOf");
    if (asOf) query.set("asOf", asOf);
    output.textContent = "Consultando balancete…";
    try { show(await api(`${path}?${query}`)); }
    catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  show(initialReport);
  section.append(element("h3", "Balancete por conta"),
    element("p", "Valores positivos indicam saldo devedor e valores negativos indicam saldo credor."), form, output);
  return section;
}

function renderTrialBalanceByType(month) {
  const section = element("details", undefined, "accounting-section");
  const path = "/api/accounting/trial-balance/by-type";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar por tipo", "secondary");
  submit.type = "submit";
  form.append(field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { ASSET: "Ativo", LIABILITY: "Passivo", EQUITY: "Patrimônio líquido", REVENUE: "Receita", EXPENSE: "Despesa",
    UNCLASSIFIED: "Sem classificação" };
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams({ period: month });
    const requestedCutoff = new FormData(form).get("asOf");
    if (requestedCutoff) query.set("asOf", requestedCutoff);
    output.textContent = "Consultando balancete por tipo…";
    try {
      const { groups, unclassifiedAccounts, asOf } = await api(`${path}?${query}`);
      output.replaceChildren(groups.length ? makeTable(["Tipo atual", "Moeda", "Contas", "Saldo inicial", "Débitos", "Créditos", "Saldo final"],
        groups.map(row => [labels[row.type], row.currency, row.accountCount,
          ...[row.openingMinor, row.debitMinor, row.creditMinor, row.closingMinor].map(amount => accountingMoney(amount, row.currency))]))
        : element("p", "Nenhum saldo no recorte."));
      if (asOf) output.prepend(element("p", `Lançamentos ocorridos até o fim de ${asOf} (UTC).`));
      if (unclassifiedAccounts.length) output.append(element("h4", "Contas ausentes do plano atual"),
        makeTable(["Conta", "Moeda"], unclassifiedAccounts.map(row => [row.account, row.currency])));
      const download = element("a", "Baixar balancete em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      download.download = "balancete-por-tipo.json";
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  section.append(element("summary", "Balancete por tipo de conta"), form, output);
  return section;
}

const ledgerOriginLabels = { purchase: "Compras", sales: "Vendas", correction: "Retificação contábil", depreciation: "Depreciação",
  asset_acquisition: "Aquisição patrimonial", asset_disposal: "Baixa patrimonial", result_closing: "Encerramento",
  project_indirect_cost: "Custo indireto de projeto", inventory_adjustment: "Ajuste de inventário" };

function appendIncomeStatementOrigins(output, currencies) {
  const originLabel = module => ledgerOriginLabels[module] ?? module;
  const breakdown = currencies.flatMap(group => (group.origins ?? []).map(origin => ({ ...origin, currency: group.currency })));
  if (!breakdown.length) return;
  output.append(makeTable(["Origem no razão", "Moeda", "Receitas", "Despesas", "Resultado", "Classificação"],
    breakdown.map(row => [originLabel(row.module), row.currency,
      ...[row.revenueMinor, row.expenseMinor, row.resultMinor].map(amount => accountingMoney(amount, row.currency)),
      row.status === "INCOMPLETE" ? "Há contas sem classificação" : "Completa"])));
  const missing = breakdown.flatMap(({ module, currency, unclassifiedAccounts }) =>
    unclassifiedAccounts.map(row => [originLabel(module), row.account, currency,
      accountingMoney(row.debitMinor, currency), accountingMoney(row.creditMinor, currency)]));
  if (missing.length) output.append(makeTable(["Origem no razão", "Conta sem classificação", "Moeda", "Débito", "Crédito"], missing));
}

function renderMonthlyIncomeStatement(month) {
  const path = "/api/accounting/monthly-income-statement";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar resultado", "secondary");
  submit.type = "submit";
  form.append(field("period", "Competência", { type: "month", value: month }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("account", "Código completo da conta", { optional: true, maxLength: 40 }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }),
    field("originBreakdown", "Detalhamento por origem", { optional: true, choices: [["", "Sem detalhamento"], ["1", "Mostrar origens"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    const data = new FormData(form);
    const selection = new URLSearchParams({ period: data.get("period") });
    const currency = data.get("currency").trim().toUpperCase();
    const account = data.get("account").trim().toUpperCase();
    if (currency) selection.set("currency", currency);
    if (account) selection.set("account", account);
    if (data.get("asOf")) selection.set("asOf", data.get("asOf"));
    if (data.get("originBreakdown")) selection.set("originBreakdown", "1");
    submit.disabled = true;
    output.textContent = "Consultando o resultado da competência…";
    try {
      const { currencies } = await api(`${path}?${selection}`);
      output.replaceChildren(currencies.length ? makeTable(["Moeda", "Receitas", "Despesas", "Resultado", "Classificação"],
        currencies.map(row => [row.currency, ...[row.revenueMinor, row.expenseMinor, row.resultMinor].map(amount => accountingMoney(amount, row.currency)),
          row.status === "INCOMPLETE" ? "Há contas sem classificação" : "Completa"])) : element("p", "Nenhum movimento neste recorte."));
      for (const group of currencies) {
        if (group.accounts.length) output.append(makeTable(["Conta", "Moeda", "Tipo", "Movimento líquido"], group.accounts.map(row =>
          [row.account, group.currency, row.type === "REVENUE" ? "Receita" : "Despesa", accountingMoney(row.amountMinor, group.currency)])));
        if (group.unclassifiedAccounts.length) {
          output.append(element("h4", "Movimentos em contas ausentes do plano atual"),
            makeTable(["Conta", "Moeda", "Débito", "Crédito"], group.unclassifiedAccounts.map(row => [row.account, group.currency,
              accountingMoney(row.debitMinor, group.currency), accountingMoney(row.creditMinor, group.currency)])));
        }
      }
      appendIncomeStatementOrigins(output, currencies);
      const download = element("a", "Baixar resultado contábil em JSON", "secondary");
      download.href = `${path}/export?${selection}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  section.addEventListener("toggle", () => { if (section.open && !loaded) void load(); });
  section.append(element("summary", "Resultado mensal antes do encerramento"), form,
    element("p", "O cálculo usa os movimentos da competência e o tipo atual da conta. Abertura e encerramento ficam fora do cálculo."), output);
  return section;
}

function renderIncomeStatementComparison(month) {
  const path = "/api/accounting/monthly-income-statement/comparison";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar resultados", "secondary");
  submit.type = "submit";
  form.append(field("from", "Competência de referência", { type: "month" }),
    field("to", "Competência comparada", { type: "month", value: month }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("account", "Código completo da conta", { optional: true, maxLength: 40 }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }),
    field("originBreakdown", "Detalhamento por origem", { optional: true, choices: [["", "Sem detalhamento"], ["1", "Mostrar origens"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const totals = [["Receitas", "revenueMinor", "revenueChangeMinor"], ["Despesas", "expenseMinor", "expenseChangeMinor"],
    ["Resultado", "resultMinor", "resultChangeMinor"]];
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ from: data.get("from"), to: data.get("to") });
    const currency = data.get("currency").trim().toUpperCase();
    const account = data.get("account").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    if (account) params.set("account", account);
    if (data.get("asOf")) params.set("asOf", data.get("asOf"));
    if (data.get("originBreakdown")) params.set("originBreakdown", "1");
    submit.disabled = true;
    output.textContent = "Comparando os resultados mensais…";
    try {
      const report = await api(`${path}?${params}`);
      const download = element("a", "Baixar comparação de resultados em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(report.currencies.length ? makeTable(["Moeda", "Indicador", report.from, report.to, "Variação"],
        report.currencies.flatMap(row => totals.map(([label, key, delta]) => [row.currency, label,
          ...[row.from[key], row.to[key], row[delta]].map(value => accountingMoney(value, row.currency))])))
        : element("p", "Nenhum movimento nas competências selecionadas."));
      const accounts = report.currencies.flatMap(row => row.accounts.map(account => [
        account.account, row.currency, account.type === "REVENUE" ? "Receita" : "Despesa",
        ...[account.fromMinor, account.toMinor, account.changeMinor].map(value => accountingMoney(value, row.currency)),
      ]));
      if (accounts.length) output.append(makeTable(["Conta", "Moeda", "Tipo", report.from, report.to, "Variação"], accounts));
      const originStatus = { NO_MOVEMENTS: "Sem movimentos", INCOMPLETE: "Há contas sem classificação", CLASSIFIED: "Completa" };
      const origins = report.currencies.flatMap(row => (row.origins ?? []).flatMap(origin => totals.map(([label, key, delta]) => [
        origin.module, row.currency, label,
        ...[origin.from[key], origin.to[key], origin[delta]].map(value => accountingMoney(value, row.currency)),
        originStatus[origin.from.status], originStatus[origin.to.status],
      ])));
      if (origins.length) output.append(element("h4", "Variações por origem"), makeTable([
        "Origem", "Moeda", "Indicador", report.from, report.to, "Variação", `Classificação em ${report.from}`, `Classificação em ${report.to}`,
      ], origins));
      const empty = report.currencies.flatMap(row => [[report.from, row.from], [report.to, row.to]]
        .filter(([, scope]) => scope.status === "NO_MOVEMENTS").map(([period]) => `${row.currency} · ${period}`));
      if (empty.length) output.append(element("p", `Sem movimentos para ${empty.join(", ")}.`));
      const issues = report.currencies.flatMap(row => [[report.from, row.from], [report.to, row.to]].flatMap(([period, scope]) =>
        scope.unclassifiedAccounts.map(account => [period, account.account, row.currency,
          accountingMoney(account.debitMinor, row.currency), accountingMoney(account.creditMinor, row.currency)])));
      if (issues.length) output.append(element("h4", "Movimentos em contas sem classificação"),
        makeTable(["Competência", "Conta", "Moeda", "Débito", "Crédito"], issues));
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", "Comparar resultados mensais"), form, output);
  return section;
}

function renderAccumulatedIncomeStatement(month) {
  const path = "/api/accounting/accumulated-income-statement";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar acumulado", "secondary");
  submit.type = "submit";
  form.append(field("from", "Competência inicial", { type: "month", value: `${month.slice(0, 4)}-01` }),
    field("to", "Competência final", { type: "month", value: month }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("account", "Código completo da conta", { optional: true, maxLength: 40 }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }),
    field("originBreakdown", "Detalhamento por origem", { optional: true, choices: [["", "Sem detalhamento"], ["1", "Mostrar origens"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const totalsColumns = ["Moeda", "Receitas", "Despesas", "Resultado", "Classificação"];
  function totalsRow(group) {
    return [group.currency, ...[group.revenueMinor, group.expenseMinor, group.resultMinor].map(amount => accountingMoney(amount, group.currency)),
      group.status === "INCOMPLETE" ? "Há contas sem classificação" : "Completa"];
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ from: data.get("from"), to: data.get("to") });
    const currency = data.get("currency").trim().toUpperCase();
    const account = data.get("account").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    if (account) params.set("account", account);
    if (data.get("asOf")) params.set("asOf", data.get("asOf"));
    if (data.get("originBreakdown")) params.set("originBreakdown", "1");
    submit.disabled = true;
    output.textContent = "Consultando o resultado acumulado…";
    try {
      const report = await api(`${path}?${params}`);
      output.replaceChildren(report.currencies.length ? makeTable(totalsColumns, report.currencies.map(totalsRow))
        : element("p", "Nenhum movimento neste recorte."));
      if (report.currencies.length) {
        output.append(element("h4", "Composição por competência"),
          makeTable(["Competência", ...totalsColumns], report.months.flatMap(({ period, currencies }) =>
            currencies.length ? currencies.map(group => [period, ...totalsRow(group)]) : [[period, "—", "—", "—", "—", "Sem movimentos"]])));
      }
      const accounts = report.currencies.flatMap(group => group.accounts.map(row => [row.account, group.currency,
        row.type === "REVENUE" ? "Receita" : "Despesa", accountingMoney(row.amountMinor, group.currency)]));
      if (accounts.length) output.append(makeTable(["Conta", "Moeda", "Tipo", "Movimento líquido acumulado"], accounts));
      const issues = report.months.flatMap(({ period, currencies }) => currencies.flatMap(group =>
        group.unclassifiedAccounts.map(row => [period, row.account, group.currency,
          accountingMoney(row.debitMinor, group.currency), accountingMoney(row.creditMinor, group.currency)])));
      if (issues.length) output.append(element("h4", "Movimentos em contas sem classificação"),
        makeTable(["Competência", "Conta", "Moeda", "Débito", "Crédito"], issues));
      appendIncomeStatementOrigins(output, report.currencies);
      const download = element("a", "Baixar resultado acumulado em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", "Resultado acumulado por competência"), form, output);
  return section;
}

function renderFinancialPosition(month) {
  const path = "/api/accounting/financial-position";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar posição", "secondary");
  submit.type = "submit";
  form.append(field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const types = { ASSET: "Ativo", LIABILITY: "Passivo", EQUITY: "Patrimônio líquido", REVENUE: "Receita", EXPENSE: "Despesa" };
  const statuses = { BALANCED: "Equação conferida", UNBALANCED: "Equação divergente", INCOMPLETE: "Classificação incompleta" };
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = new URLSearchParams({ period: month });
    const asOf = new FormData(form).get("asOf");
    if (asOf) params.set("asOf", asOf);
    output.textContent = "Consultando a posição patrimonial…";
    try {
      const { currencies } = await api(`${path}?${params}`);
      output.replaceChildren(currencies.length ? makeTable(["Moeda", "Ativo", "Passivo", "Patrimônio líquido",
        "Resultado acumulado a encerrar", "Patrimônio líquido com resultado", "Diferença", "Conferência"],
      currencies.map(row => [row.currency, ...[row.assetsMinor, row.liabilitiesMinor, row.equityMinor,
        row.unclosedResultMinor, row.equityWithResultMinor, row.differenceMinor].map(value => accountingMoney(value, row.currency)),
      statuses[row.status]])) : element("p", "Nenhum saldo nesta competência."));
      const accounts = currencies.flatMap(group => group.accounts.map(row => [
        row.account, group.currency, types[row.type], row.active ? "Ativa" : "Inativa", accountingMoney(row.balanceMinor, group.currency),
      ]));
      if (accounts.length) output.append(makeTable(["Conta", "Moeda", "Tipo atual", "Situação no plano", "Saldo"], accounts));
      const missing = currencies.flatMap(group => group.unclassifiedAccounts.map(row => [
        row.account, group.currency, accountingMoney(row.closingMinor, group.currency),
      ]));
      if (missing.length) output.append(element("h4", "Contas ausentes do plano atual"), makeTable(["Conta", "Moeda", "Saldo devedor líquido"], missing));
      const download = element("a", "Baixar posição patrimonial em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  section.append(element("summary", "Posição patrimonial interna"),
    element("p", "Os saldos acumulados da filial são separados por moeda e classificados pelo plano de contas atual."), form, output,
    renderEquityMovements(month), renderFinancialPositionComparison(path, month, statuses),
    renderFinancialPositionSeries(path, month, statuses));
  return section;
}

function renderFinancialPositionSeries(path, month, statuses) {
  const endpoint = `${path}/series`;
  const section = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar série", "secondary");
  submit.type = "submit";
  form.append(field("from", "Competência inicial", { type: "month", value: `${month.slice(0, 4)}-01` }),
    field("to", "Competência final", { type: "month", value: month }),
    field("currency", "Moeda", { maxLength: 3, optional: true }),
    field("account", "Conta para detalhar", { maxLength: 40, optional: true }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ from: data.get("from"), to: data.get("to") });
    const currency = data.get("currency").trim().toUpperCase();
    const account = data.get("account").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    if (data.get("asOf")) params.set("asOf", data.get("asOf"));
    if (account) {
      params.set("account", account);
      params.set("originBreakdown", "1");
      params.set("openingBreakdown", "1");
    }
    submit.disabled = true;
    output.textContent = "Consultando a série patrimonial…";
    try {
      const { months } = await api(`${endpoint}?${params}`);
      const columns = ["Competência", "Moeda", "Ativo", "Passivo", "Patrimônio líquido",
        "Resultado a encerrar", "Diferença", "Conferência"];
      const rows = months.flatMap(({ period, currencies }) => currencies.length ? currencies.map(row => [period, row.currency,
        ...[row.assetsMinor, row.liabilitiesMinor, row.equityMinor, row.unclosedResultMinor, row.differenceMinor]
          .map(value => accountingMoney(value, row.currency)), statuses[row.status]]) : [[period, "—", "—", "—", "—", "—", "—", "Sem saldo"]]);
      output.replaceChildren(makeTable(columns, rows));
      const issues = months.flatMap(({ period, currencies }) => currencies.flatMap(row => row.unclassifiedAccounts.map(account =>
        [period, row.currency, account.account, accountingMoney(account.closingMinor, row.currency)])));
      if (issues.length) output.append(element("h4", "Contas ausentes do plano atual"),
        makeTable(["Competência", "Moeda", "Conta", "Saldo devedor líquido"], issues));
      if (account) {
        const accountRows = months.flatMap(({ period, accountBalances }) => accountBalances.map(row =>
          [period, row.currency, ...[row.previousMinor, row.openingAdjustmentMinor, row.openingMinor, row.movementMinor, row.closingMinor]
            .map(value => accountingMoney(value, row.currency))]));
        output.append(element("h4", `Saldos devedores líquidos da conta ${account}`), accountRows.length
          ? makeTable(["Competência", "Moeda", "Saldo anterior", "Ajuste de abertura", "Abertura", "Movimento", "Fechamento"], accountRows)
          : element("p", "Sem lançamentos para a conta no recorte."));
        if (accountRows.length) {
          const originRows = months.flatMap(({ period, accountBalances }) => accountBalances.flatMap(({ currency, origins }) =>
            origins.map(row => [period, currency, ledgerOriginLabels[row.module] ?? row.module,
              ...[row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, currency))])));
          output.append(element("h4", "Movimentos da conta por origem"), originRows.length
            ? makeTable(["Competência", "Moeda", "Origem no razão", "Débitos", "Créditos", "Movimento devedor líquido"], originRows)
            : element("p", "Sem movimentos por origem no intervalo."));
        }
      }
      const download = element("a", "Baixar série patrimonial em JSON", "secondary");
      download.href = `${endpoint}?${params}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", "Série mensal da posição patrimonial"), form, output);
  return section;
}

function renderEquityMovements(month) {
  const path = "/api/accounting/equity-movements";
  const section = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar mutações", "secondary");
  submit.type = "submit";
  form.append(field("currency", "Moeda", { maxLength: 3, optional: true }),
    field("account", "Código da conta", { maxLength: 40, optional: true }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }),
    field("originBreakdown", "Outros movimentos por origem", { optional: true,
      choices: [["", "Ocultar"], ["1", "Exibir"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  section.append(element("summary", "Mutações internas do patrimônio líquido"), form, output);
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = new URLSearchParams({ period: month });
    for (const [key, value] of new FormData(form)) {
      if (value.trim()) params.set(key, value.trim().toUpperCase());
    }
    output.textContent = "Consultando mutações…";
    try {
      const report = await api(`${path}?${params}`);
      const fields = ["previousMinor", "openingAdjustmentMinor", "resultTransferMinor", "resultReversalMinor", "otherMovementsMinor", "closingMinor"];
      const amounts = (row, currency) => fields.map(key => accountingMoney(row[key], currency));
      const headings = ["Saldo anterior", "Ajuste de abertura", "Transferência de resultado", "Estorno de encerramento", "Outros movimentos", "Saldo final"];
      output.replaceChildren(report.currencies.length ? makeTable(["Moeda", ...headings],
        report.currencies.map(group => [group.currency, ...amounts(group.totals, group.currency)]))
        : element("p", "Nenhuma partida de patrimônio líquido neste recorte."));
      if (report.asOf) output.prepend(element("p", `Ocorrências até o fim de ${report.asOf} (UTC).`));
      const accounts = report.currencies.flatMap(group => group.accounts.map(row => [row.account, group.currency,
        row.active ? "Ativa" : "Inativa", ...amounts(row, group.currency)]));
      if (accounts.length) output.append(makeTable(["Conta", "Moeda", "Situação no plano", ...headings], accounts));
      const origins = report.currencies.flatMap(group => (group.origins ?? []).map(row => [
        ledgerOriginLabels[row.module] ?? row.module, group.currency,
        ...[row.debitMinor, row.creditMinor, row.netMinor].map(amount => accountingMoney(amount, group.currency)),
      ]));
      if (report.originBreakdown) output.append(element("h4", "Outros movimentos por origem"),
        origins.length ? makeTable(["Origem no razão", "Moeda", "Débito", "Crédito", "Movimento líquido"], origins)
          : element("p", "Nenhum outro movimento neste recorte."));
      const download = element("a", "Baixar mutações do patrimônio líquido em JSON", "secondary");
      params.set("download", "1");
      download.href = `${path}?${params}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  return section;
}

function renderFinancialPositionComparison(path, month, statuses) {
  const endpoint = `${path}/comparison`;
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar", "secondary");
  submit.type = "submit";
  form.append(field("from", "Competência inicial", { type: "month", value: month }),
    field("to", "Competência final", { type: "month", value: month }),
    field("currency", "Moeda", { maxLength: 3, optional: true }),
    field("account", "Código da conta no detalhamento", { maxLength: 40, optional: true }),
    field("changesOnly", "Variação no detalhamento", { optional: true, choices: [["", "Todas as contas"], ["1", "Apenas contas com variação"]] }),
    field("asOf", "Ocorrências até (UTC)", { type: "date", optional: true }),
    submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const fields = { assetsMinor: "Ativo", liabilitiesMinor: "Passivo", equityMinor: "Patrimônio líquido",
    unclosedResultMinor: "Resultado acumulado a encerrar", equityWithResultMinor: "Patrimônio líquido com resultado", differenceMinor: "Diferença" };
  const types = { ASSET: "Ativo", LIABILITY: "Passivo", EQUITY: "Patrimônio líquido", REVENUE: "Receita", EXPENSE: "Despesa" };
  const label = status => statuses[status] ?? "Sem saldo";
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando posições patrimoniais…";
    const params = new URLSearchParams(new FormData(form));
    params.set("detail", "1");
    const currency = params.get("currency").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    else params.delete("currency");
    const account = params.get("account").trim().toUpperCase();
    if (account) params.set("account", account);
    else params.delete("account");
    if (!params.get("changesOnly")) params.delete("changesOnly");
    if (!params.get("asOf")) params.delete("asOf");
    try {
      const report = await api(`${endpoint}?${params}`);
      output.replaceChildren();
      for (const { currency: code, from, to, variation, accounts, unclassifiedAccountChanges } of report.currencies) {
        output.append(element("h4", code), makeTable(["Indicador", report.from, report.to, "Variação"], [
          ["Conferência", label(from.status), label(to.status), "—"],
          ...Object.entries(fields).map(([key, title]) =>
            [title, ...[from[key], to[key], variation[key]].map(value => accountingMoney(value, code))]),
        ]));
        if (unclassifiedAccountChanges.length) {
          output.append(element("h5", "Saldos devedores líquidos de contas sem classificação"),
            makeTable(["Conta", report.from, report.to, "Variação"], unclassifiedAccountChanges.map(row => [
              row.account, ...[row.fromMinor, row.toMinor, row.changeMinor].map(value => accountingMoney(value, code)),
            ])));
        }
        if (accounts.length) {
          const breakdown = element("details");
          breakdown.append(element("summary", "Variação por conta"),
            makeTable(["Conta", "Tipo atual", "Situação no plano", report.from, report.to, "Variação"], accounts.map(row => [
              row.account, types[row.type], row.active ? "Ativa" : "Inativa",
              ...[row.fromMinor, row.toMinor, row.changeMinor].map(value => accountingMoney(value, code)),
            ])));
          output.append(breakdown);
        }
        if ((report.account || report.changesOnly) && !accounts.length && !unclassifiedAccountChanges.length) {
          output.append(element("p", "Nenhuma conta encontrada com os filtros de detalhamento."));
        }
      }
      if (!report.currencies.length) output.append(element("p", "Nenhum saldo no recorte selecionado."));
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${endpoint}?${params}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", "Comparar competências da posição patrimonial"), form, output);
  return panel;
}

function renderCashMovementEntries(params, origins) {
  const path = "/api/accounting/cash-movements/entries";
  const effects = { OPENING: "Ajuste de abertura", INFLOW: "Entrada", OUTFLOW: "Saída", ZERO_NET: "Sem efeito líquido" };
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar partidas", "secondary");
  submit.type = "submit";
  form.append(field("module", "Origem no razão", {
    choices: [["", "Todas"], ["opening_balance", "Abertura"], ...Object.entries(origins)], optional: true,
  }), field("effect", "Efeito sobre as contas selecionadas", {
    choices: [["", "Todos"], ...Object.entries(effects)], optional: true,
  }), field("minAbsoluteNetMinor", "Efeito líquido absoluto mínimo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
  field("maxAbsoluteNetMinor", "Efeito líquido absoluto máximo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
  field("occurredFrom", "Registro a partir de (UTC)", { optional: true, type: "date" }),
  field("occurredTo", "Registro até (UTC)", { optional: true, type: "date" }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando partidas de caixa…";
    try {
      const { entries, nextCursor, total, currencyTotals } = await api(`${path}?${query}`);
      const download = element("a", "Baixar página em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.replaceChildren(element("p", `${total} partida(s) no recorte.`));
      if (currencyTotals?.length) output.append(makeTable(["Moeda", "Partidas", "Débito no recorte", "Crédito no recorte", "Líquido no recorte"],
        currencyTotals.map(row => [row.currency, row.count, ...["debitMinor", "creditMinor", "netMinor"]
          .map(key => accountingMoney(row[key], row.currency))])));
      if (entries.length) output.append(makeTable(["Data", "Origem no razão", "Referência", "Efeito", "Débito", "Crédito", "Líquido", "Contas"],
        entries.map(row => {
          const amounts = movement => ["debitMinor", "creditMinor", "netMinor"].map(key => accountingMoney(movement[key], row.currency));
          const accounts = element("details");
          accounts.append(element("summary", "Ver contas da partida"), makeTable(["Conta", "Débito", "Crédito", "Líquido"],
            row.accountMovements.map(movement => [movement.account, ...amounts(movement)])));
          return [activityDate(row.occurredAt), origins[row.module] ?? (row.module === "opening_balance" ? "Abertura" : row.module),
            row.sourceReference || row.sourceEntryId || row.id, effects[row.effect], ...amounts(row), accounts];
        })));
      output.append(download);
      if (query.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(query);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(query);
        next.set("cursor", nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams(params);
    query.set("accountBreakdown", "1");
    for (const [key, value] of new FormData(form)) if (value) query.set(key, value);
    void load(query);
  });
  section.append(element("summary", "Conferir partidas do caixa"), form, output);
  return section;
}

function renderBalanceAccountMovements(month, kind = "asset") {
  const cash = kind === "cash";
  const nature = kind === "liability" ? "passivo" : "ativo";
  const path = cash ? "/api/accounting/cash-movements" : `/api/accounting/${kind}-account-movements`;
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar movimentos", "secondary");
  submit.type = "submit";
  form.append(field("period", cash ? "Competência final" : "Competência", { type: "month", value: month }),
    ...(cash ? [field("from", "Competência inicial", { type: "month", optional: true }),
      field("rangeView", "Apresentação do intervalo", {
        choices: [["comparison", "Comparar competências inicial e final"], ["series", "Mostrar todas as competências"]],
      }), field("seriesBreakdown", "Saldos por conta na série mensal", {
        choices: [["", "Somente saldo do conjunto"], ["1", "Detalhar por conta"]], optional: true,
      })] : []),
    field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true }),
    field("accounts", cash ? "Códigos das contas de caixa, separados por vírgula" : `Códigos de contas do ${nature}, separados por vírgula`,
      { maxLength: 819, ...(cash ? { value: "BANK" } : {}) }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const flowFields = cash ? ["inflowMinor", "outflowMinor"] : ["debitMinor", "creditMinor"];
  const flowHeaders = cash ? ["Entradas", "Saídas"] : ["Débitos", "Créditos"];
  const fields = ["previousMinor", "openingAdjustmentMinor", "openingMinor", ...flowFields, "netMinor", "closingMinor"];
  const headers = ["Saldo anterior", "Ajuste de abertura", "Saldo inicial", ...flowHeaders, "Movimento líquido", "Saldo final"];
  const cashBalanceFields = ["previousMinor", "openingAdjustmentMinor", "openingMinor", "netMinor", "closingMinor"];
  const cashBalanceHeaders = ["Saldo anterior", "Ajuste de abertura", "Saldo inicial", "Movimento líquido", "Saldo final"];
  const origins = ledgerOriginLabels;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ period: data.get("period"), accounts: data.get("accounts").trim() });
    const currency = data.get("currency").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    const cutoff = data.get("asOf");
    if (cutoff) params.set("asOf", cutoff);
    const baseline = data.get("from");
    const series = cash && data.get("rangeView") === "series";
    const endpoint = series ? `${path}/series` : baseline ? `${path}/comparison` : path;
    if (cash && (!series || data.get("seriesBreakdown") === "1")) params.set("accountBreakdown", "1");
    if (baseline || series) {
      params.set("from", baseline || params.get("period"));
      params.set("to", params.get("period"));
      params.delete("period");
    }
    submit.disabled = true;
    output.textContent = "Consultando saldos e movimentos…";
    try {
      const { currencies, from, to, asOf } = await api(`${endpoint}?${params}`);
      const values = (row, code) => fields.map(key => accountingMoney(row[key], code));
      const download = element("a", "Baixar movimentos em JSON", "secondary");
      download.href = `${endpoint}?${params}&download=1`;
      if (series) {
        const rows = currencies.flatMap(({ currency, periods }) => periods.map(row =>
          [currency, row.period, ...values(row, currency), row.zeroNetEntryCount]));
        output.replaceChildren(rows.length ? makeTable(["Moeda", "Competência", ...headers, "Partidas sem efeito líquido"], rows)
          : element("p", "Nenhum saldo ou movimento para as contas neste recorte."));
        if (asOf) output.prepend(element("p", `Ocorrências até o fim de ${asOf} (UTC).`));
        const balances = currencies.flatMap(({ currency, periods }) => periods.flatMap(({ period, accountBalances = [] }) =>
          accountBalances.map(row => [row.account, currency, period, ...cashBalanceFields.map(key => accountingMoney(row[key], currency))])));
        if (balances.length) {
          const breakdown = element("details");
          breakdown.append(element("summary", "Saldos mensais por conta"),
            makeTable(["Conta de caixa", "Moeda", "Competência", ...cashBalanceHeaders], balances));
          output.append(breakdown);
        }
        output.append(download);
        return;
      }
      if (baseline && currencies.length) {
        const scopes = [["from", from], ["to", to], ["variation", "Variação"]];
        const totals = currencies.flatMap(({ currency, totals }) => scopes.map(([key, label]) =>
          [currency, label, ...values(totals[key], currency)]));
        output.replaceChildren(makeTable(["Moeda", "Competência", ...headers], totals));
        if (asOf) output.prepend(element("p", `Ocorrências até o fim de ${asOf} (UTC).`));
        const balances = currencies.flatMap(({ currency, accountBalances = [] }) => accountBalances.flatMap(row =>
          scopes.map(([key, label]) => [row.account, currency, label,
            ...cashBalanceFields.map(field => accountingMoney(row[key][field], currency))])));
        if (balances.length) output.append(makeTable(["Conta de caixa", "Moeda", "Competência", ...cashBalanceHeaders], balances));
        const rows = currencies.flatMap(({ currency, origins: groups }) => groups.flatMap(row => scopes.map(([key, label]) =>
          [origins[row.module] ?? row.module, currency, label,
            ...[...flowFields, "netMinor"].map(field => accountingMoney(row[key][field], currency)), row[key].zeroNetEntryCount])));
        if (rows.length) output.append(makeTable(["Origem no razão", "Moeda", "Competência", ...flowHeaders,
          "Movimento líquido", "Partidas sem efeito líquido"], rows));
        output.append(download);
        return;
      }
      output.replaceChildren(currencies.length ? makeTable(["Moeda", ...headers],
        currencies.map(group => [group.currency, ...values(group.totals, group.currency)]))
        : element("p", "Nenhum saldo ou movimento para as contas neste recorte."));
      if (asOf) output.prepend(element("p", `Ocorrências até o fim de ${asOf} (UTC).`));
      const accounts = currencies.flatMap(group => (group.accounts ?? []).map(row => [
        row.account, group.currency, row.active ? "Ativa" : "Inativa", ...values(row, group.currency),
      ]));
      if (accounts.length) output.append(makeTable(["Conta", "Moeda", "Plano atual", ...headers], accounts));
      const cashBalances = currencies.flatMap(group => (group.accountBalances ?? []).map(row => [row.account, group.currency,
        ...cashBalanceFields.map(key => accountingMoney(row[key], group.currency)),
      ]));
      if (cashBalances.length) output.append(makeTable(["Conta de caixa", "Moeda", ...cashBalanceHeaders], cashBalances));
      const modules = currencies.flatMap(group => group.origins.map(row => [origins[row.module] ?? row.module, group.currency,
        ...[...flowFields, "netMinor"].map(key => accountingMoney(row[key], group.currency)),
        ...(cash ? [row.zeroNetEntryCount] : [])]));
      if (modules.length) output.append(makeTable(["Origem no razão", "Moeda", ...flowHeaders, "Movimento líquido",
        ...(cash ? ["Partidas sem efeito líquido"] : [])], modules));
      output.append(download);
      if (cash && !baseline && currencies.length) output.append(renderCashMovementEntries(params, origins));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", cash ? "Movimentos de caixa por origem" : `Movimentos de contas do ${nature}`));
  if (cash) section.append(element("p", "Selecione todas as contas de caixa para excluir o efeito das transferências entre elas."));
  section.append(form, output);
  return section;
}

function renderTrialBalanceComparison(month) {
  const section = element("details", undefined, "accounting-section");
  const path = "/api/accounting/trial-balance/comparison";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar saldos", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.append(field("from", "Competência inicial", { type: "month", max: "9999-12", min: "1000-01" }),
    field("to", "Competência final", { type: "month", value: month, max: "9999-12", min: "1000-01" }),
    field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true }), submit);
  section.append(element("summary", "Comparar balancetes por competência"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando saldos acumulados…";
    try {
      const query = new URLSearchParams(new FormData(form));
      if (!query.get("asOf")) query.delete("asOf");
      const { from, to, balances, asOf } = await api(`${path}?${query}`);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      download.download = "comparacao-balancetes.json";
      output.replaceChildren(balances.length ? makeTable(["Conta", "Moeda", `Saldo até ${from}`, `Saldo até ${to}`, "Variação do saldo"],
        balances.map(row => [row.account, row.currency, ...[row.fromClosingMinor, row.toClosingMinor, row.changeMinor]
          .map(amount => accountingMoney(amount, row.currency))])) : element("p", "Nenhum saldo no recorte."), download);
      if (asOf) output.prepend(element("p", `Lançamentos ocorridos até o fim de ${asOf} (UTC).`));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

function renderCompanyPeriodClosingReadiness(month) {
  const section = element("section", undefined, "accounting-section");
  section.tabIndex = -1;
  const path = "/api/accounting/period-closing-readiness";
  const message = element("p");
  message.setAttribute("role", "status");
  const result = element("div");
  const blockerLabels = { LEDGER_RECONCILIATION_REQUIRED: "Conciliar razão",
    RESULT_CLOSING_POSTING_REQUIRED: "Efetivar encerramento do resultado",
    RESULT_CLOSING_RESIDUAL_BALANCES: "Rever saldos residuais de resultado" };
  const differenceLabels = { MISSING: "Ausente", EXTRA: "Sem origem", MISMATCH: "Divergente" };
  const fieldLabels = { period: "Competência", occurredAt: "Data e hora (UTC)", currency: "Moeda", sourceType: "Tipo de origem",
    sourceReference: "Referência de origem", reversalOf: "Vínculo de estorno", lines: "Partidas",
    account: "Conta", debitMinor: "Débito", creditMinor: "Crédito" };
  const describeFields = fields => fields.map(field => fieldLabels[field] ?? field).join(" · ") || "—";
  function renderEntryDifferences(item) {
    if (!item.fieldDifferences?.length) return describeFields(item.fields);
    const details = element("details");
    details.append(element("summary", describeFields(item.fields)),
      makeTable(["Campo", "Na origem", "No razão"], item.fieldDifferences.map(({ field, source, ledger }) =>
        [fieldLabels[field] ?? field, source ?? "—", ledger ?? "—"])));
    return details;
  }
  function renderLineDifferences(lines) {
    if (!lines?.length) return "—";
    const amount = (minor, currency) => {
      if (minor == null) return "—";
      if (!/^[A-Z]{3}$/.test(currency ?? "") || !/^-?\d+$/.test(minor)) {
        return `${minor} unidade(s) mínima(s)`;
      }
      return accountingMoney(minor, currency);
    };
    const showLine = line => [line?.account ?? "—", amount(line?.debitMinor, line?.currency), amount(line?.creditMinor, line?.currency)];
    const details = element("details");
    details.append(element("summary", `Comparar partidas (${lines.length})`),
      makeTable(["Linha", "Situação", "Campos divergentes", "Conta na origem", "Débito na origem", "Crédito na origem",
        "Conta no razão", "Débito no razão", "Crédito no razão"],
      lines.map(line => [line.number, differenceLabels[line.status] ?? line.status, describeFields(line.fields),
        ...showLine(line.source), ...showLine(line.ledger)])));
    return details;
  }
  function renderClosingLedgerDifferences(row) {
    if (!row.ledgerDifferences.length) return "—";
    const details = element("details");
    const content = element("div");
    const notice = element("p");
    notice.setAttribute("role", "status");
    const branchPath = `${path}/branches/${encodeURIComponent(row.branchId)}/reconciliation`;
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar divergências", "secondary");
    submit.type = "submit";
    form.append(field("status", "Situação no razão", {
      choices: [["", "Todas"], ...Object.entries(differenceLabels)], optional: true,
    }), field("mismatchField", "Campo divergente", { optional: true, choices: [["", "Todos"],
      ...["period", "occurredAt", "currency", "sourceType", "sourceReference", "reversalOf", "lines"].map(key => [key, fieldLabels[key]])] }),
    field("module", "Código do módulo de origem", { maxLength: 40, optional: true }),
    field("documentId", "ID do documento", { maxLength: 36, optional: true }),
    field("sourceEntryId", "ID do lançamento de origem", { maxLength: 200, optional: true }),
    field("account", "Código completo da conta", { maxLength: 40, optional: true }),
    field("currency", "Código da moeda", { maxLength: 3, optional: true }),
    field("occurredFrom", "Ocorrência a partir de (UTC)", { type: "date", optional: true }),
    field("occurredTo", "Ocorrência até (UTC)", { type: "date", optional: true }),
    field("accountSummary", "Totais por conta", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar"]] }), submit);
    const pageQuery = (offset, filters) => new URLSearchParams({ period: month, offset, ...filters, amountSummary: "1", fieldSummary: "1" });
    let loading = false;
    async function loadPage(offset, filters, control) {
      if (loading) return;
      loading = true;
      control.disabled = true;
      notice.textContent = "Consultando divergências da filial.";
      try {
        const report = await api(`${branchPath}?${pageQuery(offset, filters)}`);
        renderPage(report.differences, report.offset, report.nextOffset, report.filters, report.moduleSummary,
          report.amountSummary, report.fieldSummary, report.accountSummary);
        const branchTotal = report.summary.missing + report.summary.extra + report.summary.mismatched;
        notice.textContent = `${report.filteredCount} divergência(s) na seleção. ${branchTotal} na filial.`;
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        loading = false;
        control.disabled = false;
      }
    }
    function renderPage(items, offset, nextOffset, filters = {}, moduleSummary = [], amountSummary = [], fieldSummary = [], accountSummary = []) {
      const download = element("a", "Baixar divergências da página em JSON", "secondary");
      download.href = `${branchPath}/export?${pageQuery(offset, filters)}`;
      const controls = element("div", undefined, "filter");
      controls.append(download);
      if (offset > 0) {
        const first = button("Primeira página", () => loadPage(0, filters, first));
        controls.append(first);
      }
      if (nextOffset !== null) {
        const next = button("Próximas divergências", () => loadPage(nextOffset, filters, next));
        controls.append(next);
      }
      content.replaceChildren(items.length
        ? makeTable(["Origem", "Documento", "Referência do lançamento", "Situação", "Campos divergentes", "Partidas"],
          items.map(item => [item.module, item.documentId, item.sourceEntryId,
            differenceLabels[item.status] ?? item.status, renderEntryDifferences(item), renderLineDifferences(item.lineDifferences)]))
        : element("p", "Nenhuma divergência nesta página."), controls);
      if (moduleSummary.length) {
        const totals = makeTable(["Módulo de origem", "Ausentes", "Excedentes", "Divergentes"],
          moduleSummary.map(item => [item.module, item.missing, item.extra, item.mismatched]));
        const caption = element("caption", "Divergências por módulo em toda a seleção");
        totals.firstElementChild.prepend(caption);
        content.prepend(totals);
      }
      if (fieldSummary.length) {
        const totals = makeTable(["Campo divergente", "Lançamentos"], fieldSummary.map(({ field: code, count }) => {
          const label = fieldLabels[code] ?? code;
          const select = button(label, () => {
            form.elements.namedItem("mismatchField").value = code;
            void loadPage(0, { ...filters, mismatchField: code }, select);
          });
          return [select, count];
        }));
        totals.firstElementChild.prepend(element("caption", "Divergências antes do filtro por campo"));
        content.prepend(totals);
      }
      const money = (minor, currency) => /^[A-Z]{3}$/.test(currency ?? "")
        ? accountingMoney(minor, currency) : `${minor} unidade(s) mínima(s)`;
      const amountHeaders = ["Moeda", "Débitos na origem", "Créditos na origem", "Débitos no razão", "Créditos no razão",
        "Linhas incompletas na origem", "Linhas incompletas no razão"];
      const amountCells = item => [item.currency ?? "Sem moeda",
        money(item.sourceDebitMinor, item.currency), money(item.sourceCreditMinor, item.currency),
        money(item.ledgerDebitMinor, item.currency), money(item.ledgerCreditMinor, item.currency),
        item.incompleteSourceLines, item.incompleteLedgerLines];
      if (accountSummary.length) {
        const accounts = makeTable(["Conta", ...amountHeaders],
          accountSummary.map(item => [item.account ?? "Sem conta", ...amountCells(item)]));
        accounts.firstElementChild.prepend(element("caption", "Partidas dos lançamentos selecionados por conta e moeda"));
        content.prepend(accounts);
      }
      if (amountSummary.length) {
        const totals = makeTable(amountHeaders, amountSummary.map(amountCells));
        totals.firstElementChild.prepend(element("caption", "Valores das divergências em toda a seleção"));
        content.prepend(totals);
      }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      const filters = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
      void loadPage(0, filters, submit);
    });
    renderPage(row.ledgerDifferences, 0, row.ledgerDifferencesTruncated ? row.ledgerDifferences.length : null, {}, row.ledgerModuleSummary);
    details.append(element("summary", "Ver divergências do razão"), form, notice, content);
    return details;
  }
  const controls = element("form", undefined, "filter");
  const consult = element("button", "Consultar prontidão das filiais", "secondary");
  consult.type = "submit";
  const download = element("a", "Baixar diagnóstico em JSON", "secondary");
  const proposalStages = { NO_PROPOSAL: "Sem proposta", PENDING: "Aguardando parecer", REJECTED: "Rejeitada",
    AWAITING_POSTING: "Aprovada, aguardando contabilização", POSTED: "Contabilizada", REVERSED: "Estornada" };
  const closingQuery = () => new URLSearchParams({
    period: month, proposalCoverage: "1", resultCoverage: "1", ledgerModuleCoverage: "1", closureAction: "1",
    ...Object.fromEntries(Array.from(new FormData(controls)).filter(([, value]) => value)),
  });
  download.download = `prontidao-fechamento-${month}.json`;
  controls.append(field("branchId", "Código da filial", { optional: true, maxLength: 120 }),
    field("branchStatus", "Situação das filiais", {
    choices: [["ALL", "Todas"], ["BLOCKED", "Com bloqueios"], ["CLEAR", "Sem bloqueios"]],
  }), field("blocker", "Motivo do bloqueio", {
    optional: true, choices: [["", "Todos"], ...Object.entries(blockerLabels)],
  }), field("proposalStage", "Etapa da última proposta", {
    optional: true, choices: [["", "Todas"], ...Object.entries(proposalStages)],
  }), consult, download);
  download.href = `${path}/export?${closingQuery()}`;
  controls.addEventListener("submit", async event => {
    event.preventDefault();
    if (consult.disabled) return;
    const query = closingQuery();
    consult.disabled = true;
    download.hidden = true;
    result.replaceChildren();
    message.textContent = "Consultando as filiais.";
    try {
      const report = await api(`${path}?${query}`);
      const closureBlockers = { ACCOUNTING_PERIOD_UNCHANGED: "Competência já fechada.",
        ACCOUNTING_RECONCILIATION_REQUIRED: "Concilie as divergências entre os documentos e o razão.",
        ACCOUNTING_RESULT_CLOSING_REQUIRED: "Resolva o encerramento de resultado pendente nas filiais." };
      const readiness = report.closureAction.allowed ? "Competência apta para fechamento." : closureBlockers[report.closureAction.blocker];
      message.textContent = report.periodStatus === "UNREGISTERED" ? `Competência ainda sem registro. ${readiness}` : readiness;
      if (report.closureAction.allowed) result.append(button(accountingLabels.close, () => openAccountingCommand("close", month)));
      const { total, blocked, clear, byBlocker } = report.branchSummary;
      result.append(element("p", `${report.filteredCount} de ${total} filiais no recorte. Na empresa, ${blocked} com bloqueios e ${clear} sem bloqueios.`));
      if (blocked) result.append(makeTable(["Bloqueio", "Filiais na empresa"],
        Object.entries(byBlocker).filter(([, count]) => count > 0).map(([blocker, count]) => [blockerLabels[blocker], count])));
      if (report.ledgerModuleSummary.length) {
        const totals = makeTable(["Módulo de origem", "Filiais afetadas", "Ausentes", "Sem origem", "Divergentes"],
          report.ledgerModuleSummary.map(({ module, branches, missing, extra, mismatched }) => [module, branches, missing, extra, mismatched]));
        totals.firstElementChild.prepend(element("caption", "Divergências do razão na empresa"));
        result.append(totals);
      }
      result.append(makeTable(["Situação da última proposta", "Filiais na empresa"],
        Object.entries(report.proposalSummary.byStage).filter(([, count]) => count > 0)
          .map(([stage, count]) => [proposalStages[stage], count])));
      const { withoutPosting, withResultBalances, withUnclassifiedBalances } = report.resultCoverageSummary;
      result.append(makeTable(["Filiais sem efetivação registrada", "Com saldos de resultado", "Com saldos sem classificação"],
        [[withoutPosting, withResultBalances, withUnclassifiedBalances]]));
      const unpostedRows = report.branches.filter(row => row.unpostedResult?.currencies.length || row.unpostedResult?.unclassifiedAccounts.length);
      if (unpostedRows.length) result.append(makeTable(["Filial sem efetivação", "Resultado por moeda", "Saldo em contas sem classificação"],
        unpostedRows.map(({ branchName, unpostedResult }) => [branchName,
          unpostedResult.currencies.map(row => `${accountingMoney(row.resultMinor, row.currency)} · ${row.accounts} conta(s)`).join(" · ") || "—",
          unpostedResult.unclassifiedAccounts.map(row => `${row.account} · ${accountingMoney(row.closingMinor, row.currency)}`).join(" · ") || "—"])));
      download.href = `${path}/export?${query}`;
      download.hidden = false;
      if (!report.branches.length) {
        result.append(element("p", "Nenhuma filial corresponde aos filtros."));
        return;
      }
      const labels = { READY: "Encerramento vigente", POSTING_REQUIRED: "Efetivação pendente", RESIDUAL_BALANCES: "Saldos residuais",
        NOT_PARTICIPATING: "Sem efetivação registrada" };
      result.append(makeTable(["Filial", "Última proposta", "Encerramento do resultado", "Saldos em contas de resultado", "Bloqueios",
        "Lançamentos ausentes", "Lançamentos sem origem", "Lançamentos divergentes", "Evidências"],
        report.branches.map(row => [`${row.branchName} · ${row.branchId}`, proposalStages[row.latestProposal?.stage ?? "NO_PROPOSAL"],
          labels[row.resultClosingStatus] ?? row.resultClosingStatus,
          row.residualAccounts.map(account => `${account.account} · ${accountingMoney(account.closingMinor, account.currency)}`).join(" · ") || "—",
          row.blockers.map(blocker => blockerLabels[blocker] ?? blocker).join(" · ") || "—", row.ledgerSummary.missing,
          row.ledgerSummary.extra, row.ledgerSummary.mismatched, renderClosingLedgerDifferences(row)])));
    } catch (error) {
      message.textContent = error.message;
    } finally {
      consult.disabled = false;
    }
  });
  const comparison = element("details");
  const comparisonForm = element("form", undefined, "filter");
  const comparisonOutput = element("div");
  comparisonOutput.setAttribute("aria-live", "polite");
  const compare = element("button", "Comparar competências", "secondary");
  compare.type = "submit";
  comparisonForm.append(field("from", "Competência de referência", { type: "month" }),
    field("to", "Competência comparada", { type: "month", value: month }),
    field("branchId", "Código da filial", { optional: true, maxLength: 120 }),
    field("change", "Evolução dos impedimentos", { choices: [["ALL", "Todas as filiais"], ["ADDED", "Novos"],
      ["RESOLVED", "Resolvidos"], ["RETAINED", "Mantidos"], ["CLEAR", "Sem impedimentos nas duas competências"]] }),
    field("blocker", "Motivo do impedimento", { choices: [["", "Todos"], ...Object.entries(blockerLabels)], optional: true }),
    compare);
  comparisonForm.addEventListener("submit", async event => {
    event.preventDefault();
    compare.disabled = true;
    comparisonOutput.textContent = "Comparando as competências…";
    const query = new URLSearchParams([...new FormData(comparisonForm)].filter(([, value]) => value));
    query.set("ledgerModuleCoverage", "1");
    const endpoint = `${path}/comparison?${query}`;
    try {
      const report = await api(endpoint);
      const periodLabels = { OPEN: "Aberta", CLOSED: "Fechada", UNREGISTERED: "Sem registro" };
      const describe = codes => codes.map(code => blockerLabels[code]).join(" · ") || "—";
      const file = element("a", "Baixar comparação em JSON", "secondary");
      file.href = `${endpoint}&download=1`;
      comparisonOutput.replaceChildren(makeTable(["Competência", "Calendário", "Filiais com impedimentos"],
        [report.from, report.to].map(row => [row.period, periodLabels[row.periodStatus], row.blockedBranches])),
      makeTable(["Impedimento", "Novos", "Resolvidos", "Mantidos"],
        Object.entries(report.byBlocker).map(([code, row]) => [blockerLabels[code], row.added, row.resolved, row.retained])),
      element("p", `${report.filteredCount} de ${report.totalBranches} filial(is) na seleção.`),
      report.branches.length ? makeTable(["Filial", "Novos", "Resolvidos", "Mantidos"], report.branches.map(row =>
        [`${row.branchName} · ${row.branchId}`, describe(row.added), describe(row.resolved), describe(row.retained)]))
        : element("p", "Nenhuma filial corresponde aos filtros."));
      if (report.ledgerModuleComparison.length) {
        const change = (row, field) => {
          const delta = row.delta[field];
          return `${row.from[field]} → ${row.to[field]} (${delta > 0 ? "+" : ""}${delta})`;
        };
        comparisonOutput.append(makeTable(["Módulo de origem", "Filiais afetadas", "Ausentes", "Sem origem", "Divergentes"],
          report.ledgerModuleComparison.map(row => [row.module, ...["branches", "missing", "extra", "mismatched"].map(field => change(row, field))])));
      }
      comparisonOutput.append(file);
    } catch (error) {
      comparisonOutput.textContent = error.message;
    } finally {
      compare.disabled = false;
    }
  });
  comparison.append(element("summary", "Comparar impedimentos entre competências"), comparisonForm, comparisonOutput);
  section.append(element("h3", "Prontidão para fechamento da competência"), controls, message, result, comparison);
  return section;
}

function renderLedgerEntries(month, initialLedger) {
  const path = "/api/accounting/ledger";
  const modules = { purchase: "Compra", sales: "Venda", opening_balance: "Abertura", correction: "Retificação",
    depreciation: "Depreciação", result_closing: "Encerramento do resultado", asset_acquisition: "Capitalização por aporte",
    asset_disposal: "Baixa contábil de ativo", project_indirect_cost: "Custo indireto de projeto", inventory_adjustment: "Ajuste de inventário" };
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Filtrar lançamentos", "secondary");
  submit.type = "submit";
  form.append(field("module", "Origem dos lançamentos", { choices: [["", "Todas"], ...Object.entries(modules)], optional: true }),
    field("sourceReference", "Trecho da referência de origem", { optional: true, maxLength: 200 }),
    field("sourceEntryId", "ID completo do lançamento de origem", { optional: true, maxLength: 200 }),
    field("documentId", "UUID do documento", { optional: true, maxLength: 36 }),
    field("occurredFrom", "Data inicial do lançamento (UTC)", { optional: true, type: "date" }),
    field("occurredTo", "Data final do lançamento (UTC)", { optional: true, type: "date" }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("entryKind", "Situação de estorno", { optional: true, choices: [
      ["", "Todas"], ["UNREVERSED", "Originais sem estorno"],
      ["REVERSED", "Originais estornados"], ["REVERSAL", "Estornos registrados"],
    ] }),
    field("account", "Código completo da conta", { optional: true, maxLength: 120 }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("minPostingMinor", "Débito total mínimo em unidades monetárias mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }),
    field("maxPostingMinor", "Débito total máximo em unidades monetárias mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  function renderEntries(rows) {
    return rows.length ? makeTable(["Data", "Origem", "Documento", "Conta", "Débito", "Crédito"], rows.flatMap(entry =>
      entry.lines.map(line => [activityDate(entry.occurredAt.replace(" ", "T")),
        [modules[entry.module] ?? entry.module, entry.sourceReference, entry.reversalOf ? `Estorno de ${entry.reversalOf}` : ""].filter(Boolean).join(" · "),
        purchaseNumber({ id: entry.documentId }), line.account, accountingMoney(line.debitMinor, entry.currency),
        accountingMoney(line.creditMinor, entry.currency)]))) : element("p", "Nenhum lançamento neste recorte.", "empty");
  }
  function show(ledger, query) {
    const download = element("a", "Baixar página do razão em JSON", "secondary");
    download.href = `${path}/export?${query}`;
    download.download = "razao-contabil.json";
    output.replaceChildren(element("p", `${ledger.total} lançamentos no recorte.`), renderEntries(ledger.entries));
    if (ledger.asOf) output.prepend(element("p", `Lançamentos e estornos ocorridos até o fim de ${ledger.asOf} (UTC).`));
    if (["module", "sourceReference", "sourceEntryId", "account", "currency", "documentId", "entryKind", "occurredFrom", "occurredTo",
      "minPostingMinor", "maxPostingMinor", "asOf"]
      .some(filter => query.has(filter)) && ledger.balances.length) {
      output.append(element("h4", "Totais dos lançamentos filtrados"),
        makeTable(["Conta", "Moeda", "Débitos", "Créditos", "Movimento líquido"], ledger.balances.map(row => [
          row.account, row.currency, ...[row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, row.currency)),
        ])));
    }
    output.append(download);
    if (query.has("cursor")) output.append(button("Primeira página", () => {
      const first = new URLSearchParams(query);
      first.delete("cursor");
      void load(first);
    }));
    if (ledger.nextCursor) output.append(button("Próxima página", () => {
      const next = new URLSearchParams(query);
      next.set("cursor", ledger.nextCursor);
      void load(next);
    }));
  }
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando lançamentos.";
    try {
      show(await api(`${path}?${query}`), query);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  const firstQuery = () => new URLSearchParams({ period: month, limit: "50" });
  show(initialLedger, firstQuery());
  form.addEventListener("submit", event => {
    event.preventDefault();
    const query = firstQuery();
    for (const [key, value] of new FormData(form)) {
      const input = value.trim();
      if (input) query.set(key, key === "currency" ? input.toUpperCase() : input);
    }
    void load(query);
  });
  section.append(element("h3", "Lançamentos"), form, output);
  return section;
}

function renderAccountingPeriods(periods) {
  const path = "/api/accounting/periods";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const statusFilter = field("status", "Situação da competência", {
    optional: true, choices: [["", "Todas"], ["OPEN", "Aberta"], ["CLOSED", "Fechada"]],
  });
  const statusInput = statusFilter.querySelector("select");
  const submit = element("button", "Consultar competências", "secondary");
  submit.type = "submit";
  form.append(statusFilter,
    field("from", "Competência inicial", { type: "month", optional: true, placeholder: "AAAA-MM", maxLength: 7 }),
    field("to", "Competência final", { type: "month", optional: true, placeholder: "AAAA-MM", maxLength: 7 }),
    field("action", "Ação no histórico", { optional: true, choices: [["", "Todas"], ["close", "Fechamento"], ["reopen", "Reabertura"]] }),
    field("actionFrom", "Ação a partir de (UTC)", { type: "date", optional: true }),
    field("actionTo", "Ação até (UTC)", { type: "date", optional: true }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const results = element("div");
  const download = element("a", "Baixar histórico de competências em JSON", "secondary");
  function show(records, query = "") {
    results.replaceChildren(records.length ? makeTable(["Competência", "Situação", "Histórico"],
      records.map(period => {
        const link = element("a", `Baixar histórico de ${period.period}`);
        link.href = `${path}/export?${new URLSearchParams({ from: period.period, to: period.period })}`;
        return [period.period, period.status === "CLOSED" ? "Fechada" : "Aberta", link];
      }))
      : element("p", "Nenhuma competência neste recorte.", "empty"));
    download.href = `${path}/export${query}`;
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const parameters = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    const query = parameters.size ? `?${parameters}` : "";
    submit.disabled = true;
    statusInput.disabled = true;
    notice.textContent = "Consultando competências…";
    try {
      const { periods: records } = await api(path + query);
      show(records, query);
      notice.textContent = "";
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
      statusInput.disabled = false;
    }
  });
  statusFilter.addEventListener("change", () => form.requestSubmit());
  show(periods);
  section.append(element("h3", "Competências contábeis"), form, notice, results, download);
  return section;
}

function renderSalesRevenueRules() {
  const path = "/api/accounting/sales-revenue-rules";
  const labels = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const postingIssues = { MISSING: "ausente", INACTIVE: "inativa", NOT_POSTABLE: "não postável",
    WRONG_TYPE: "tipo incompatível", WRONG_TYPE_ON_INVOICE: "tipo incompatível no faturamento", RECEIVABLE_ACCOUNT: "conta de recebíveis" };
  const accountCell = account => account.issues.length
    ? `${account.code} (${account.issues.map(issue => postingIssues[issue]).join(", ")})` : account.code;
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const actor = state.actor;
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  const submit = element("button", "Consultar regras", "secondary");
  submit.type = "submit";
  const simulation = renderSalesRevenueSimulation(path, labels, accountCell);
  output.setAttribute("aria-live", "polite");
  form.append(field("currency", "Moeda", { optional: true, maxLength: 3, placeholder: "BRL" }),
    field("account", "Código da conta configurada", { optional: true, maxLength: 40 }),
    field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("asOf", "Data de corte em UTC", { type: "date", optional: true }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }), submit);
  if (actor.role === "accounting_manager") form.append(button("Propor regra", () =>
    openOperationalForm("Propor contas de vendas", path, [
      { name: "currency", label: "Moeda", options: { maxLength: 3, placeholder: "BRL" } },
      { name: "revenueAccount", label: "Conta de receita", options: { maxLength: 40 } },
      { name: "returnAccount", label: "Conta de devoluções", options: { optional: true, maxLength: 40, placeholder: "SALES_RETURNS" } },
      { name: "collectionAccount", label: "Conta de recebimentos", options: { optional: true, maxLength: 40, placeholder: "BANK" } },
      { name: "refundAccount", label: "Conta de reembolsos", options: { optional: true, maxLength: 40, placeholder: "BANK" } }, reason,
    ])));
  let loaded = false;
  async function load(selection) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando regras…";
    const query = new URLSearchParams(selection ?? [...new FormData(form)].map(([key, value]) =>
      [key, ["currency", "account"].includes(key) ? value.trim().toUpperCase() : value]).filter(([, value]) => value));
    query.set("limit", "50");
    const historical = query.has("asOf");
    simulation.panel.hidden = historical;
    const diagnosisQuery = new URLSearchParams(query.has("currency") ? { currency: query.get("currency") } : {});
    diagnosisQuery.set("pending", "1");
    if (historical) diagnosisQuery.set("asOf", query.get("asOf"));
    try {
      const [{ rules, filteredCount, nextCursor }, { operations, proposals }] = await Promise.all([
        api(`${path}?${query}`), api(`${path}/diagnosis?${diagnosisQuery}`),
      ]);
      const rows = rules.map(rule => {
        const actions = element("div", undefined, "filter");
        if (!historical) actions.append(button("Simular", () => simulation.selectRule(rule)));
        if (!historical && actor.role === "controller" && actor.id !== rule.createdBy && rule.status === "PENDING") {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
            actions.append(button(label, () => openOperationalForm(`${label} regra de receita`,
              `${path}/${encodeURIComponent(rule.id)}/review`, [reason], "", { decision })));
          }
        }
        return [rule.currency, rule.revenueAccount, rule.returnAccount ?? "SALES_RETURNS", rule.collectionAccount ?? "BANK", rule.refundAccount ?? "BANK",
          rule.current ? (historical ? "Vigente no corte" : "Vigente") : labels[rule.status],
          `${rule.createdBy} · ${activityDate(rule.createdAt)} · ${rule.reason}`,
          rule.reviewedBy ? `${rule.reviewedBy} · ${activityDate(rule.reviewedAt)} · ${rule.reviewReason}` : "—", historical ? "—" : actions];
      });
      output.replaceChildren(rows.length ? makeTable(["Moeda", "Conta de receita", "Conta de devoluções", "Conta de recebimentos",
        "Conta de reembolsos", "Situação", "Proposta", "Revisão", "Ações"], rows)
        : element("p", "Nenhuma regra neste recorte."));
      output.append(renderPostingRulePage(path, query, filteredCount, nextCursor, load));
      loaded = true;
      if (historical) output.append(element("p", "As contas das regras vigentes no corte são avaliadas pelo plano de contas atual."));
      diagnosisQuery.set("download", "1");
      const diagnosisDownload = element("a", "Baixar diagnóstico em JSON", "secondary");
      diagnosisDownload.href = `${path}/diagnosis?${diagnosisQuery}`;
      output.append(element("h4", "Contas para lançamentos de venda"),
        makeTable(["Moeda", "Receita", "Devolução", "Recebimento", "Reembolso", "Contas a receber",
          "Faturamento", "Devoluções", "Recebimentos", "Reembolsos"],
          operations.map(row => [row.currency ?? "Demais moedas", accountCell(row.revenue), accountCell(row.returns),
            accountCell(row.collection), accountCell(row.refund), accountCell(row.receivable), row.invoiceReady ? "Contas válidas" : "Contas bloqueadas",
            row.returnReady ? "Contas válidas" : "Contas bloqueadas", row.collectionReady ? "Contas válidas" : "Contas bloqueadas",
            row.refundReady ? "Contas válidas" : "Contas bloqueadas"])));
      if (proposals.length) output.append(element("h4", "Contas propostas nas regras em revisão"),
        makeTable(["Moeda", "Receita", "Devolução", "Recebimento", "Reembolso", "Conferência de contas"], proposals.map(row => [
          row.currency, ...["revenue", "returns", "collection", "refund"].map(operation => row.accounts[operation]
            ? accountCell(row.accounts[operation]) : "—"), row.approvalReady ? "Contas válidas" : "Contas bloqueadas",
        ])));
      output.append(diagnosisDownload);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  panel.addEventListener("toggle", () => { if (panel.open && !loaded) void load(); });
  panel.append(element("summary", "Regras de receita de vendas"), form, output, simulation.panel, renderHistoricalSalesReturns(path),
    renderSalesRuleApplications());
  return panel;
}

function renderPostingRulePage(path, query, filteredCount, nextCursor, load) {
  const navigation = element("div", undefined, "filter");
  navigation.append(element("p", `${filteredCount} regras no recorte.`));
  if (query.has("cursor")) navigation.append(button("Primeira página", () => {
    const first = new URLSearchParams(query);
    first.delete("cursor");
    void load(first);
  }));
  if (nextCursor) navigation.append(button("Próxima página", () => {
    const next = new URLSearchParams(query);
    next.set("cursor", nextCursor);
    void load(next);
  }));
  const download = element("a", "Baixar página em JSON", "secondary");
  const exportQuery = new URLSearchParams(query);
  exportQuery.set("download", "1");
  download.href = `${path}?${exportQuery}`;
  navigation.append(download);
  return navigation;
}

function renderSalesRuleApplications() {
  const panel = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const result = element("div");
  const submit = element("button", "Conferir pedido", "secondary");
  const labels = { MATCHED: "Confere", DIVERGENT: "Divergente", MISSING_ENTRY: "Sem lançamento" };
  submit.type = "submit";
  result.setAttribute("aria-live", "polite");
  form.append(field("orderId", "UUID do pedido", { maxLength: 36 }), submit);
  panel.append(element("h4", "Regras aplicadas em faturas, devoluções e recebimentos"), form, result);
  const documents = { INVOICE: "Fatura", RETURN: "Devolução", COLLECTION: "Recebimento", REFUND: "Reembolso" };
  const describeLines = (lines, currency) => {
    if (!lines.length) return "—";
    const list = element("ul");
    for (const line of lines) {
      const debit = line.debitMinor !== "0";
      list.append(element("li", `${line.account} · ${debit ? "Débito" : "Crédito"} ${accountingMoney(debit ? line.debitMinor : line.creditMinor, currency)}`));
    }
    return list;
  };
  async function load(orderId, before) {
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = "Conferindo lançamentos…";
    const path = `/api/accounting/sales/${encodeURIComponent(orderId)}/rule-applications`;
    const params = new URLSearchParams(before ? { before } : {});
    try {
      const report = await api(`${path}?${params}`);
      result.replaceChildren(report.entries.length ? makeTable(
        ["Documento", "Fatura de origem", "Regra aplicada", "Competência", "Partidas no pedido", "Partidas no razão", "Conferência"],
        report.entries.map(row => [
          `${documents[row.kind]} ${row.reference}`, row.kind !== "INVOICE" ? row.invoiceId ?? "—" : "—",
          row.ruleId ? `${row.ruleId}${row.rule ? "" : " · regra indisponível"}` : "Sem versão registrada",
          row.period ?? "—", describeLines(row.recordedLines, row.currency), describeLines(row.postedLines, row.currency), labels[row.status],
        ])) : element("p", "Nenhuma fatura, devolução ou recebimento nesta página."));
      params.set("download", "1");
      const download = element("a", "Baixar conferência em JSON", "secondary");
      download.href = `${path}?${params}`;
      result.append(download);
      if (report.nextBefore) result.append(button("Próxima página", () => load(orderId, report.nextBefore)));
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new FormData(form).get("orderId").trim());
  });
  return panel;
}

function renderSalesRevenueSimulation(path, labels, accountCell) {
  const panel = element("section", undefined, "accounting-section");
  const context = element("p");
  const form = element("form", undefined, "filter");
  const amountField = field("amountMinor", "Valor em unidades monetárias mínimas", { maxLength: 16, inputMode: "numeric" });
  const submit = element("button", "Calcular simulação", "secondary");
  const result = element("div");
  let ruleId;
  let version = 0;
  submit.type = "submit";
  panel.hidden = true;
  result.setAttribute("aria-live", "polite");
  form.append(amountField, submit);
  panel.append(element("h4", "Simulação de faturamento, devolução e recebimento"), context, form, result);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled || !ruleId) return;
    const requestVersion = ++version;
    submit.disabled = true;
    result.textContent = "Calculando simulação…";
    const query = new URLSearchParams({ amountMinor: new FormData(form).get("amountMinor").trim() });
    const endpoint = `${path}/${encodeURIComponent(ruleId)}/simulation`;
    try {
      const report = await api(`${endpoint}?${query}`);
      if (version !== requestVersion) return;
      const scenarios = [[`Selecionada · ${labels[report.selected.status]}`, report.selected],
        [report.current.ruleId ? "Vigente" : "Configuração padrão", report.current]];
      const rows = scenarios.flatMap(([label, scenario]) => [
        ...scenario.invoiceLines.map((line, index) => [label, "Faturamento",
          accountCell(index ? scenario.revenue : scenario.receivable), accountingMoney(line.debitMinor, report.currency),
          accountingMoney(line.creditMinor, report.currency)]),
        ...scenario.returnLines.map((line, index) => [label, "Devolução",
          accountCell(index ? scenario.receivable : scenario.returns), accountingMoney(line.debitMinor, report.currency),
          accountingMoney(line.creditMinor, report.currency)]),
        ...scenario.collectionLines.map((line, index) => [label, "Recebimento",
          accountCell(index ? scenario.receivable : scenario.collection), accountingMoney(line.debitMinor, report.currency),
          accountingMoney(line.creditMinor, report.currency)]),
        ...scenario.refundLines.map((line, index) => [label, "Reembolso",
          accountCell(index ? scenario.refund : scenario.receivable), accountingMoney(line.debitMinor, report.currency),
          accountingMoney(line.creditMinor, report.currency)]),
      ]);
      const readiness = scenarios.map(([label, scenario]) => [label,
        scenario.invoiceReady ? "Contas válidas" : "Contas bloqueadas", scenario.returnReady ? "Contas válidas" : "Contas bloqueadas",
        scenario.collectionReady ? "Contas válidas" : "Contas bloqueadas", scenario.refundReady ? "Contas válidas" : "Contas bloqueadas"]);
      query.set("download", "1");
      const download = element("a", "Baixar simulação em JSON", "secondary");
      download.href = `${endpoint}?${query}`;
      result.replaceChildren(makeTable(["Cenário", "Operação", "Conta", "Débito", "Crédito"], rows),
        makeTable(["Cenário", "Faturamento", "Devolução", "Recebimento", "Reembolso"], readiness), download);
    } catch (error) {
      if (version === requestVersion) result.textContent = error.message;
    } finally {
      if (version === requestVersion) submit.disabled = false;
    }
  });
  return { panel, selectRule(rule) {
    ruleId = rule.id;
    version += 1;
    submit.disabled = false;
    result.replaceChildren();
    context.textContent = `${rule.currency} · ${rule.revenueAccount} · ${rule.returnAccount ?? "SALES_RETURNS"} · ${rule.id}`;
    panel.hidden = false;
    amountField.querySelector("input").focus();
  } };
}

function renderHistoricalSalesReturns(rulesPath) {
  const path = `${rulesPath}/historical-returns`;
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const result = element("div");
  const submit = element("button", "Conferir faturas", "secondary");
  submit.type = "submit";
  result.setAttribute("aria-live", "polite");
  form.append(field("from", "Faturadas a partir de (UTC)", { type: "date", optional: true }),
    field("to", "Faturadas até (UTC)", { type: "date", optional: true }),
    field("currency", "Moeda", { maxLength: 3, optional: true, placeholder: "BRL" }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = "Conferindo contas das faturas…";
    const query = new URLSearchParams([...new FormData(form)].map(([key, value]) =>
      [key, key === "currency" ? value.trim().toUpperCase() : value]).filter(([, value]) => value));
    try {
      const { groups, blockedInvoices, truncated } = await api(`${path}?${query}`);
      result.replaceChildren(groups.length
        ? makeTable(["Moeda", "Faturas com itens a devolver", "Com conta indisponível", "Valor dos itens a devolver nas faturas bloqueadas"],
          groups.map(row => [row.currency, row.invoiceCount, row.blockedCount, accountingMoney(row.blockedRemainingMinor, row.currency)]))
        : element("p", "Nenhuma fatura com itens a devolver no recorte."));
      if (blockedInvoices.length) result.append(makeTable(
        ["Pedido", "Fatura", "Data (UTC)", "Conta de devolução", "Contas indisponíveis", "Valor dos itens a devolver"],
        blockedInvoices.map(row => [row.orderId, row.invoiceId, row.issuedOn, row.returnAccount,
          [row.returnAccountUnavailable ? row.returnAccount : null,
            row.receivableAccountUnavailable ? "ACCOUNTS_RECEIVABLE" : null].filter(Boolean).join(", "),
          accountingMoney(row.remainingMinor, row.currency)])));
      if (truncated) result.append(element("p", "Exibindo as 25 faturas bloqueadas mais recentes."));
      query.set("download", "1");
      const download = element("a", "Baixar conferência de faturas em JSON", "secondary");
      download.href = `${path}?${query}`;
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", "Contas de devolução das faturas emitidas"), form, result);
  return panel;
}

function renderPurchasePaymentDiagnosis() {
  const path = "/api/accounting/purchase-payment-rules/diagnosis";
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar diagnóstico", "secondary");
  submit.type = "submit";
  form.append(field("currency", "Moeda", { optional: true, maxLength: 3, placeholder: "BRL" }),
    field("asOf", "Data de corte das regras em UTC", { type: "date", optional: true }),
    field("pending", "Conferir propostas pendentes", { optional: true, choices: [["", "Não"], ["1", "Sim"]] }), submit);
  const issues = { MISSING: "Ausente", INACTIVE: "Inativa", NOT_POSTABLE: "Bloqueada para lançamentos", WRONG_TYPE: "Tipo incompatível" };
  const account = ({ code, issues: codes }) => codes.length ? `${code} · ${codes.map(item => issues[item]).join(", ")}` : code;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = "Consultando diagnóstico…";
    const fields = new FormData(form);
    const currency = fields.get("currency").trim().toUpperCase();
    const query = currency ? new URLSearchParams({ currency }) : new URLSearchParams();
    if (fields.get("asOf")) query.set("asOf", fields.get("asOf"));
    if (fields.get("pending")) query.set("pending", fields.get("pending"));
    try {
      const report = await api(`${path}?${query}`);
      output.replaceChildren(makeTable(["Moeda", "Regra", "Contas a pagar", "Conta de crédito", "Contas disponíveis"],
        report.current.map(row => [row.currency ?? "Padrão", row.ruleId ?? "Padrão", account(row.payable), account(row.credit), row.ready ? "Sim" : "Não"])));
      if (report.asOf) output.append(element("p", "As contas das regras vigentes no corte são avaliadas pelo plano de contas atual."));
      else {
        output.append(element("h4", "Pagamentos passíveis de estorno"));
        if (report.reversalExposure.length) output.append(makeTable(["Moeda", "Pagamentos", "Bloqueados por conta", "Valor bloqueado", "Sem partida verificável"],
          report.reversalExposure.map(row => [row.currency, row.paymentCount, row.blockedCount,
            accountingMoney(row.blockedMinor, row.currency), row.unverifiedCount])));
        else output.append(element("p", "Nenhum pagamento passível de estorno nesta seleção."));
        if (report.payments.length) output.append(makeTable(["Pedido", "Nota", "Pagamento", "Valor", "Conferência", "Contas indisponíveis"],
          report.payments.map(row => [row.orderId, row.invoiceId, row.paymentId, accountingMoney(row.amountMinor, row.currency),
            row.status === "BLOCKED" ? "Bloqueado por conta" : "Partida original indisponível", row.unavailableAccounts.join(", ") || "—"])));
        if (report.truncated) output.append(element("p", "A lista apresenta até 25 pagamentos. O resumo considera toda a seleção."));
      }
      if (report.proposals) {
        output.append(element("h4", "Contas das propostas pendentes"), report.proposals.length
          ? makeTable(["Moeda", "Proposta", "Conta de crédito", "Conta apta à aprovação"],
            report.proposals.map(row => [row.currency, row.ruleId, account(row.credit), row.approvalReady ? "Sim" : "Não"]))
          : element("p", "Nenhuma proposta pendente nesta seleção."));
      }
      query.set("download", "1");
      const download = element("a", "Baixar diagnóstico em JSON", "secondary");
      download.href = `${path}?${query}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", "Diagnóstico das contas de pagamento e estorno"), form, output);
  return panel;
}

function renderPurchasePaymentRules() {
  const path = "/api/accounting/purchase-payment-rules";
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { PENDING: "Pendente", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const submit = element("button", "Consultar regras", "secondary");
  submit.type = "submit";
  form.append(field("currency", "Moeda", { optional: true, maxLength: 3, placeholder: "BRL" }),
    field("account", "Código da conta de crédito", { optional: true, maxLength: 40 }),
    field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("asOf", "Data de corte em UTC", { type: "date", optional: true }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }), submit);
  const actor = state.actor;
  if (actor.role === "accounting_manager") form.append(button("Propor regra", () =>
    openOperationalForm("Propor conta de pagamento de compra", path, [
      { name: "currency", label: "Moeda", options: { maxLength: 3, placeholder: "BRL" } },
      { name: "creditAccount", label: "Conta de crédito", options: { maxLength: 40, placeholder: "BANK" } }, reason,
    ])));
  let loaded = false;
  async function load(selection) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando regras…";
    const query = new URLSearchParams(selection ?? [...new FormData(form)].map(([key, value]) =>
      [key, ["currency", "account"].includes(key) ? value.trim().toUpperCase() : value]).filter(([, value]) => value));
    query.set("limit", "50");
    const historical = query.has("asOf");
    try {
      const { rules, filteredCount, nextCursor } = await api(`${path}?${query}`);
      const rows = rules.map(rule => {
        const actions = element("div", undefined, "filter");
        if (!historical && actor.role === "controller" && actor.id !== rule.createdBy && rule.status === "PENDING") {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
            actions.append(button(label, () => openOperationalForm(`${label} regra de pagamento`,
              `${path}/${encodeURIComponent(rule.id)}/review`, [reason], "", { decision })));
          }
        }
        return [rule.currency, rule.creditAccount, rule.current ? (historical ? "Vigente no corte" : "Vigente") : labels[rule.status],
          `${rule.createdBy} · ${activityDate(rule.createdAt)} · ${rule.reason}`,
          rule.reviewedBy ? `${rule.reviewedBy} · ${activityDate(rule.reviewedAt)} · ${rule.reviewReason}` : "—", historical ? "—" : actions];
      });
      output.replaceChildren(rows.length ? makeTable(["Moeda", "Conta de crédito", "Situação", "Proposta", "Revisão", "Ações"], rows)
        : element("p", "Nenhuma regra de pagamento neste recorte."));
      output.append(renderPostingRulePage(path, query, filteredCount, nextCursor, load));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  panel.append(element("summary", "Regras de pagamento de compras"), form, output);
  panel.addEventListener("toggle", () => { if (panel.open && !loaded) void load(); });
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  return panel;
}

function renderPurchasePaymentRuleApplications() {
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir pagamentos", "secondary");
  submit.type = "submit";
  form.append(field("orderId", "UUID do pedido de compra", { maxLength: 36 }), submit);
  const statuses = { MATCHED: "Confere", DIVERGENT: "Divergente", MISSING_JOURNAL: "Diário ausente", MISSING_ENTRY: "Partida ausente" };
  const paymentStatuses = { RECORDED: "Registrado", RECONCILED: "Conciliado", REVERSED: "Estornado" };
  const mismatchLabels = { sourceType: "Tipo de origem", sourceReference: "Referência de origem", currency: "Moeda",
    reversalOf: "Vínculo de estorno", occurredAt: "Data e hora da ocorrência", lines: "Partidas" };
  function postingDetails(entry) {
    const details = element("details");
    details.append(element("summary", statuses[entry.status]));
    if (entry.ledgerEntryId) details.append(element("p", `Partida ${entry.ledgerEntryId} · competência ${entry.period}`));
    if (entry.differences?.length) details.append(element("p", `Campos divergentes · ${entry.differences.map(field => mismatchLabels[field]).join(" · ")}`));
    const amounts = [["Diário", entry.recordedLines], ["Razão", entry.postedLines]].flatMap(([source, lines]) =>
      lines.map(line => [source, line.account, line.debitMinor, line.creditMinor]));
    if (amounts.length) details.append(makeTable(["Origem", "Conta", "Débito em unidades mínimas", "Crédito em unidades mínimas"], amounts));
    return details;
  }
  async function load(orderId, before) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Conferindo pagamentos…";
    const path = `/api/accounting/purchases/${encodeURIComponent(orderId)}/payment-rule-applications`;
    const params = new URLSearchParams({ detail: "1" });
    if (before) params.set("before", before);
    try {
      const report = await api(`${path}?${params}`);
      output.replaceChildren(report.entries.length
        ? makeTable(["Pagamento", "Nota", "Situação", "Valor", "Regra", "Pagamento no razão", "Estorno no razão"],
          report.entries.map(row => [row.paymentId, row.invoiceId, paymentStatuses[row.paymentStatus] ?? row.paymentStatus,
            accountingMoney(row.amountMinor, row.currency), row.rule ? `${row.rule.creditAccount} · ${row.rule.id}` : row.ruleId ?? "Padrão",
            postingDetails(row.posting), row.reversal ? postingDetails(row.reversal) : "—"]))
        : element("p", "Nenhum pagamento nesta página."));
      params.set("download", "1");
      const download = element("a", "Baixar conferência em JSON", "secondary");
      download.href = `${path}?${params}`;
      output.append(download);
      if (before) output.append(button("Primeira página", () => void load(orderId)));
      if (report.nextBefore) output.append(button("Próxima página", () => void load(orderId, report.nextBefore)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new FormData(form).get("orderId").trim());
  });
  panel.append(element("summary", "Conferência de pagamentos de compras"), form, output);
  return panel;
}

function renderPurchasePaymentSimulation(month) {
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Simular pagamento", "secondary");
  submit.type = "submit";
  form.append(field("orderId", "UUID do pedido de compra", { maxLength: 36 }),
    field("invoiceId", "Referência da nota", { maxLength: 120 }),
    field("period", "Competência", { type: "month", value: month }),
    field("amountMinor", "Valor em unidades mínimas", { inputMode: "numeric", maxLength: 16 }),
    field("creditAccount", "Conta de crédito alternativa", { optional: true, maxLength: 40 }), submit);
  const blockerLabels = { POLICY_MISSING: "Calendário contábil ausente", PERIOD_CLOSED: "Competência fechada",
    INVOICE_NOT_PAYABLE: "Nota indisponível para pagamento", ABOVE_OUTSTANDING: "Valor acima do saldo da nota" };
  const accountLabels = { MISSING: "Conta ausente", INACTIVE: "Conta inativa",
    NOT_POSTABLE: "Conta indisponível para lançamento", WRONG_TYPE: "A conta alternativa precisa ser de ativo" };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando a simulação…";
    const filters = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    const path = `/api/accounting/purchases/${encodeURIComponent(filters.get("orderId"))}/payment-simulation`;
    filters.delete("orderId");
    try {
      const report = await api(`${path}?${filters}`);
      output.replaceChildren(element("p", `Saldo da nota ${accountingMoney(report.outstandingMinor, report.currency)}.`));
      if (report.paymentRuleId) output.append(element("p", `Regra de pagamento vigente ${report.paymentRuleId}.`));
      if (report.blockers.length) output.append(element("p", report.blockers.map(reason => blockerLabels[reason]).join(" · ")));
      for (const [label, scenario] of [["Contas do fluxo atual", report.current], ["Conta de crédito alternativa", report.alternative]]) {
        if (!scenario) continue;
        output.append(element("h4", label), element("p", scenario.ready ? "Condições atendidas na simulação." : "Simulação com pendências."));
        const issues = scenario.accountChecks.filter(check => check.issues.length);
        if (issues.length) output.append(makeTable(["Conta", "Pendências"], issues.map(check =>
          [check.code, check.issues.map(issue => accountLabels[issue]).join(" · ")])));
        const lines = [["Pagamento", scenario.paymentLines], ["Estorno hipotético", scenario.reversalLines]]
          .flatMap(([operation, entries]) => entries.map(line => [operation, line.account,
            accountingMoney(line.debitMinor, report.currency), accountingMoney(line.creditMinor, report.currency)]));
        output.append(makeTable(["Operação", "Conta", "Débito", "Crédito"], lines));
      }
      filters.set("download", "1");
      const download = element("a", "Baixar simulação em JSON", "secondary");
      download.href = `${path}?${filters}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", "Simulação contábil de pagamento de compra"), form, output);
  return section;
}

function renderLedgerReconciliation(month, initialReport) {
  const path = "/api/accounting/reconciliation";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar divergências", "secondary");
  submit.type = "submit";
  const labels = { MISSING: "Ausente no razão", EXTRA: "Ausente no documento", MISMATCH: "Divergente" };
  form.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("module", "Código do módulo", { optional: true, maxLength: 40 }),
    field("documentId", "UUID do documento", { optional: true, maxLength: 36 }),
    field("occurredFrom", "Ocorrência a partir de (UTC)", { type: "date", optional: true }),
    field("occurredTo", "Ocorrência até (UTC)", { type: "date", optional: true }), submit);
  const overview = element("p");
  const notice = element("p");
  notice.setAttribute("role", "status");
  const results = element("div");
  const download = element("a", "Baixar página em JSON", "secondary");
  download.download = "conciliacao-razao.json";
  let activeQuery = new URLSearchParams({ period: month });
  let offset = 0;
  let nextOffset = null;
  const first = button("Voltar à primeira página", () => load(activeQuery, 0));
  const next = button("Próxima página", () => load(activeQuery, nextOffset));
  function show(report, selection, position) {
    activeQuery = new URLSearchParams(selection);
    offset = position;
    const { summary, differences, truncated } = report;
    overview.textContent = report.balanced
      ? `${summary.matched} lançamento(s) coincidem com os documentos deste período.`
      : `${summary.missing} ausente(s), ${summary.extra} excedente(s) e ${summary.mismatched} divergente(s) na competência.`;
    nextOffset = truncated && differences.length ? offset + differences.length : null;
    const total = report.filteredCount ?? summary.missing + summary.extra + summary.mismatched;
    results.replaceChildren(differences.length ? makeTable(["Módulo", "Documento", "Lançamento", "Situação", "Campos"],
      differences.map(row => [row.module, row.documentId, row.sourceEntryId, labels[row.status], row.fields.join(", ") || "—"]))
      : element("p", "Nenhuma divergência nesta página."));
    notice.textContent = differences.length
      ? `Divergências ${offset + 1} a ${offset + differences.length} de ${total} no recorte.` : `${total} divergência(s) no recorte.`;
    const exportQuery = new URLSearchParams(selection);
    if (offset) exportQuery.set("offset", String(offset));
    download.href = `${path}/export?${exportQuery}`;
    first.hidden = offset === 0;
    next.hidden = nextOffset === null;
  }
  async function load(selection, position) {
    if (submit.disabled || position === null) return;
    submit.disabled = first.disabled = next.disabled = true;
    const query = new URLSearchParams(selection);
    if (position) query.set("offset", String(position));
    notice.textContent = "Consultando divergências…";
    try { show(await api(`${path}?${query}`), selection, position); }
    catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = first.disabled = next.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = new URLSearchParams({ period: month });
    for (const [key, value] of new FormData(form)) if (value.trim()) selection.set(key, value.trim());
    void load(selection, 0);
  });
  show(initialReport, activeQuery, 0);
  section.append(element("h3", "Conferência com documentos de origem"), overview, form, notice, results, first, next, download);
  return section;
}

function renderAccounting(container) {
  const { periods, month, reconciliation, trialBalance } = state.accounting;
  const closed = periods.some((period) => period.period === month && period.status === "CLOSED");
  const header = element("div", undefined, "panel-head");
  const title = element("h2", "Razão da filial");
  title.id = "alternate-title";
  title.tabIndex = -1;
  const filter = element("form", undefined, "filter");
  const input = field("month", "Período", { type: "month", value: month, min: "1000-01", max: "9999-12" });
  const search = element("button", "Consultar", "secondary");
  search.type = "submit";
  filter.append(input, search);
  filter.addEventListener("submit", async (event) => {
    event.preventDefault();
    const requestedMonth = new FormData(filter).get("month");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth)) {
      feedback("Informe o mês no formato AAAA-MM.", true);
      return;
    }
    const version = ++state.selectionVersion;
    search.disabled = true;
    state.accountingPeriod = requestedMonth;
    try {
      await loadAccounting(version);
      if (version !== state.selectionVersion) return;
      renderAccounting(container);
      select("alternate-title").focus();
      feedback();
    } catch (error) {
      if (version === state.selectionVersion) feedback(error.message, true);
    } finally {
      search.disabled = false;
    }
  });
  header.append(title, filter, element("span", closed ? "Período fechado" : "Período aberto", "status"));
  const closingReadiness = state.actor.role === "accounting_manager" ? renderCompanyPeriodClosingReadiness(month) : null;
  if (closingReadiness) {
    header.append(closed ? button(accountingLabels.reopen, () => openAccountingCommand("reopen", month))
      : button("Conferir fechamento", () => closingReadiness.focus()));
  }
  const balanceSection = renderTrialBalanceByAccount(month, trialBalance);
  const entrySection = renderLedgerEntries(month, state.accounting);
  const check = renderLedgerReconciliation(month, reconciliation);
  container.replaceChildren(header, check, balanceSection, renderAccountingPeriods(periods), renderTrialBalanceByType(month),
    renderMonthlyIncomeStatement(month), renderAccumulatedIncomeStatement(month), renderIncomeStatementComparison(month), renderFinancialPosition(month),
    renderSalesRevenueRules(), renderPurchasePaymentRules(), renderPurchasePaymentDiagnosis(), renderPurchasePaymentRuleApplications(), renderPurchasePaymentSimulation(month),
    renderBalanceAccountMovements(month), renderBalanceAccountMovements(month, "liability"),
    renderBalanceAccountMovements(month, "cash"), renderTrialBalanceComparison(month),
    renderResultClosingPreview(month), renderResultClosingProposals(month), entrySection,
    renderOpeningBalances(state.accounting.openingBalances), renderAccounts());
  if (closingReadiness) check.after(closingReadiness);
  container.append(renderMaintenancePartAccountMappings({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
  container.append(renderInventoryAdjustmentReview({ actor: state.actor, api, element, field, button, makeTable, activityDate, openOperationalForm }));
  container.append(renderInventoryAdjustmentPostingRules({ actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
  container.append(renderInventoryValuationReconciliationQueue({
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney,
  }));
  if (["controller", "accounting_manager"].includes(state.actor.role)) container.append(renderAccountingCorrections({
    actor: state.actor, month, api, element, field, button, makeTable, accountingMoney, openOperationalForm,
  }));
  if (state.actor.role === "accounting_manager") container.append(renderOpeningStockReconciliations({
    actor: state.actor, api, element, field, button, makeTable, openOperationalForm,
  }));
}

function renderOpeningBalances(initial) {
  const base = "/api/accounting/opening-balances";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Saldos contábeis de abertura"));
  if (state.actor.role === "controller") header.append(button("Registrar lote JSON", () => openOperationalForm(
    "Registrar saldos de abertura", base, [{ name: "openingBatch", label: "Arquivo JSON dos saldos", jsonFile: true, options: { type: "file" } }],
    "Inclua reference, period (AAAA-MM), currency e lines. Cada linha usa account, debitMinor e creditMinor em unidades monetárias mínimas.",
  )));
  const statuses = { DRAFT: "Aguardando aprovação", APPLIED: "Aplicado", REJECTED: "Rejeitado" };
  const batchRow = batch => {
    const details = element("details");
    details.append(element("summary", `Ver ${batch.lines.length} contas`), makeTable(["Conta", "Débito", "Crédito"],
      batch.lines.map(line => [line.account, accountingMoney(line.debitMinor, batch.currency), accountingMoney(line.creditMinor, batch.currency)])));
    const controls = element("div", undefined, "filter");
    const dossier = element("a", "Baixar dossiê do lote em JSON", "secondary");
    dossier.href = `${base}/${encodeURIComponent(batch.id)}/export`;
    controls.append(dossier);
    if (batch.status === "APPLIED") {
      const path = `${base}/${encodeURIComponent(batch.id)}/reconciliation`;
      const evidence = element("details");
      const output = element("div");
      output.setAttribute("aria-live", "polite");
      evidence.append(element("summary", "Conferir lançamento no razão"), output);
      evidence.addEventListener("toggle", async () => {
        if (!evidence.open || evidence.dataset.loading === "true" || evidence.dataset.loaded === "true") return;
        evidence.dataset.loading = "true";
        output.textContent = "Consultando lançamento de abertura…";
        try {
          const { status, reversal, reversalReconciliation, metadataDifferences, lines } = await api(path);
          const labels = { MATCHED: "Conferido", MISSING_ENTRY: "Lançamento ausente", DIVERGENT: "Divergente",
            MISSING: "Conta ausente", UNEXPECTED: "Conta inesperada", NOT_APPLIED: "Lote sem aplicação" };
          const metadata = { sourceReference: "Referência", period: "Competência", currency: "Moeda", occurredAt: "Data efetiva",
            module: "Módulo", documentId: "Documento", sourceEntryId: "Identificador da origem", sourceType: "Tipo da origem" };
          const money = value => accountingMoney(value, batch.currency);
          output.replaceChildren(element("p", labels[status]));
          if (metadataDifferences.length) output.append(makeTable(["Campo", "Esperado", "Lançado"], metadataDifferences
            .map(row => [metadata[row.field], row.expected ?? "—", row.posted ?? "—"])));
          if (lines.length) output.append(makeTable(["Conta", "Débito esperado", "Débito lançado", "Crédito esperado", "Crédito lançado", "Linhas", "Situação"],
            lines.map(row => [row.account, money(row.expectedDebitMinor), money(row.postedDebitMinor),
              money(row.expectedCreditMinor), money(row.postedCreditMinor), row.postedLineCount, labels[row.status]])));
          if (reversal) output.append(element("p", `Estorno ${reversal.id} aprovado na competência ${reversal.period}.`));
          if (reversalReconciliation) {
            const audit = reversalReconciliation;
            output.append(element("h4", "Conferência do estorno"), element("p", labels[audit.status]));
            if (!audit.approvalMatchesOriginal) output.append(element("p", "O estorno aprovado diverge do inverso do lançamento original."));
            if (audit.metadataDifferences.length) output.append(makeTable(["Campo", "Aprovado", "Lançado"], audit.metadataDifferences
              .map(row => [metadata[row.field], row.expected ?? "—", row.posted ?? "—"])));
            if (audit.lines.length) output.append(makeTable(["Conta", "Débito aprovado", "Débito lançado", "Crédito aprovado", "Crédito lançado", "Linhas", "Situação"],
              audit.lines.map(row => [row.account, money(row.expectedDebitMinor), money(row.postedDebitMinor),
                money(row.expectedCreditMinor), money(row.postedCreditMinor), row.postedLineCount, labels[row.status]])));
          }
          const download = element("a", "Baixar conferência em JSON", "secondary");
          download.href = `${path}?download=1`;
          output.append(download);
          evidence.dataset.loaded = "true";
        } catch (error) { output.textContent = error.message; }
        finally { delete evidence.dataset.loading; }
      });
      controls.append(evidence);
    }
    if (state.actor.role === "accounting_manager" && batch.status === "DRAFT") {
      for (const [action, label] of [["apply", "Aplicar abertura"], ["reject", "Rejeitar lote"]]) controls.append(button(label,
        () => openOperationalForm(label, `${base}/${encodeURIComponent(batch.id)}/actions/${action}`, [{ name: "reason", label: "Justificativa" }])));
    }
    return [batch.reference, batch.period, batch.currency, batch.correctionId ? `Após estorno ${batch.correctionId}` : "Abertura inicial",
      statuses[batch.status], details, batch.reason ?? "—", controls];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar lotes de abertura", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação do lote contábil", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("q", "Referência do lote", { optional: true, maxLength: 120 }),
    field("account", "Código completo da conta", { optional: true, maxLength: 40 }),
    field("origin", "Origem do lote", { optional: true, choices: [["", "Todas"], ["INITIAL", "Abertura inicial"], ["CORRECTED", "Reaplicação após estorno"]] }),
    field("periodFrom", "Competência inicial", { optional: true, type: "month" }),
    field("periodTo", "Competência final", { optional: true, type: "month" }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  const download = element("a", "Baixar saldos de abertura em JSON", "secondary");
  const firstPage = new URLSearchParams({ limit: "50" });
  const show = ({ batches, total, nextCursor }, params) => {
    output.replaceChildren(batches.length
      ? makeTable(["Referência", "Competência", "Moeda", "Origem", "Situação", "Linhas", "Decisão", "Ações"], batches.map(batchRow))
      : element("p", "Nenhum lote neste recorte da filial."));
    download.href = `${base}/export?${params}`;
    status.textContent = `${total} lotes no recorte. ${batches.length} nesta página.`;
    const visit = cursor => {
      const page = new URLSearchParams(params);
      if (cursor) page.set("cursor", cursor);
      else page.delete("cursor");
      void load(page);
    };
    if (params.has("cursor")) output.append(button("Primeira página", () => visit()));
    if (nextCursor) output.append(button("Próxima página", () => visit(nextCursor)));
  };
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Consultando saldos de abertura…";
    try { show(await api(`${base}?${params}`), params); }
    catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams(firstPage);
    for (const [name, input] of new FormData(filters)) {
      const value = input.trim();
      if (value) params.set(name, name === "currency" ? value.toUpperCase() : value);
    }
    void load(params);
  });
  show(initial, firstPage);
  section.append(header, renderOpeningBalanceCoverage(base), filters, status, output, download);
  return section;
}

function renderOpeningBalanceCoverage(base) {
  const path = `${base}/coverage`;
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cobertura", "secondary");
  submit.type = "submit";
  form.append(field("periodFrom", "Competência inicial", { optional: true, type: "month" }),
    field("periodTo", "Competência final", { optional: true, type: "month" }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const result = element("div");
  section.append(element("summary", "Cobertura da abertura no razão"), form, status, result);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Conferindo saldos de abertura…";
    result.replaceChildren();
    const params = new URLSearchParams({ amounts: "1", reversals: "1" });
    for (const [name, input] of new FormData(form)) {
      const value = input.trim().toUpperCase();
      if (value) params.set(name, value);
    }
    try {
      const { groups, issues, issuesTruncated, reversalGroups, reversalIssues, reversalIssuesTruncated } = await api(`${path}?${params}`);
      if (groups.length) result.append(makeTable(["Competência", "Moeda", "Lotes", "Pendentes", "Rejeitados",
        "Conferidos", "Divergentes", "Lançamento ausente", "Estornos aprovados"],
        groups.map(row => [row.period, row.currency, row.total, row.pending, row.rejected,
          row.matched, row.divergent, row.missingEntry, row.reversed])));
      if (groups.length) {
        result.append(element("h4", "Valores originais dos lotes aplicados"),
          makeTable(["Competência", "Moeda", "Débito esperado", "Débito lançado", "Diferença no débito",
            "Crédito esperado", "Crédito lançado", "Diferença no crédito"], groups.map(row => [
            row.period, row.currency, ...["expectedDebitMinor", "postedDebitMinor", "debitDeltaMinor", "expectedCreditMinor",
              "postedCreditMinor", "creditDeltaMinor"].map(key => accountingMoney(row.amounts[key], row.currency)),
          ])));
      }
      if (issues.length) {
        result.append(element("h4", issuesTruncated ? "25 divergências mais recentes" : "Divergências no razão"),
          makeTable(["Referência", "Competência", "Moeda", "Situação", "Diferença no débito", "Diferença no crédito", "Evidência"], issues.map(issue => {
            const link = element("a", "Baixar conferência do lote");
            link.href = `${base}/${encodeURIComponent(issue.id)}/reconciliation?download=1`;
            return [issue.reference, issue.period, issue.currency,
              issue.status === "DIVERGENT" ? "Divergente" : "Lançamento ausente",
              accountingMoney(issue.amounts.debitDeltaMinor, issue.currency), accountingMoney(issue.amounts.creditDeltaMinor, issue.currency), link];
          })));
      }
      if (reversalGroups.length) result.append(element("h4", "Conferência de estornos aprovados"),
        makeTable(["Competência da abertura", "Moeda", "Estornos", "Conferidos", "Divergentes", "Lançamento ausente"],
          reversalGroups.map(row => [row.period, row.currency, row.total, row.matched, row.divergent, row.missingEntry])));
      if (reversalIssues.length) result.append(element("h4", reversalIssuesTruncated ? "25 pendências de estorno mais recentes" : "Pendências de estorno"),
        makeTable(["Referência", "Competência da abertura", "Competência do estorno", "Moeda", "Situação", "Evidência"],
          reversalIssues.map(row => {
            const link = element("a", "Baixar conferência do lote");
            link.href = `${base}/${encodeURIComponent(row.id)}/reconciliation?download=1`;
            return [row.reference, row.period, row.reversalPeriod, row.currency,
              row.status === "DIVERGENT" ? "Divergente" : "Lançamento ausente", link];
          })));
      params.set("download", "1");
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      download.href = `${path}?${params}`;
      result.append(download);
      status.textContent = groups.length ? "Cobertura atualizada." : "Nenhum lote neste recorte da filial.";
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

const accountTypes = { ASSET: "Ativo", LIABILITY: "Passivo", EQUITY: "Patrimônio líquido", REVENUE: "Receita", EXPENSE: "Despesa" };

function renderAccountRuleUsage(code) {
  const details = element("details");
  const result = element("div");
  result.setAttribute("role", "status");
  const path = `/api/accounting/accounts/${encodeURIComponent(code)}/sales-rule-usage`;
  const consult = button("Consultar regras vigentes", async () => {
    consult.disabled = true;
    result.textContent = "Consultando…";
    try {
      const report = await api(path);
      const download = element("a", "Baixar uso da conta em JSON", "secondary");
      download.href = `${path}?download=1`;
      result.replaceChildren(element("p", `${report.total} regra(s) na empresa e ${report.branchTotal} nesta filial.`));
      if (report.rules.length) result.append(makeTable(["Moeda", "Faturamento", "Devolução", "Recebimento", "Reembolso"], report.rules.map(rule => [
        rule.currency, rule.invoice ? "Sim" : "—", rule.return ? "Sim" : "—", rule.collection ? "Sim" : "—", rule.refund ? "Sim" : "—",
      ])));
      if (report.truncated) result.append(element("p", "Exibindo as primeiras 100 regras da filial."));
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { consult.disabled = false; }
  });
  details.append(element("summary", "Uso em regras de venda"), consult, result);
  return details;
}

function renderAccounts() {
  const section = element("section", undefined, "accounting-section");
  const heading = element("div", undefined, "panel-head");
  const manager = state.actor.role === "accounting_manager";
  const chart = state.accounting.chart;
  const asOf = chart.asOf;
  heading.append(element("h3", "Plano de contas da empresa"));
  if (manager && !asOf) heading.append(button("Cadastrar conta", () => openAccountCommand()));
  const path = "/api/accounting/accounts";
  const selection = chart.selection ?? {};
  const form = element("form", undefined, "filter");
  const search = element("button", "Consultar contas", "secondary");
  search.type = "submit";
  form.append(field("code", "Código completo", { optional: true, maxLength: 40, value: selection.code ?? "" }),
    field("subtreeCode", "Conta inicial da hierarquia", { optional: true, maxLength: 40, value: selection.subtreeCode ?? "" }),
    field("type", "Tipo", { optional: true, choices: [["", "Todos"], ...Object.entries(accountTypes)], value: selection.type ?? "" }),
    field("active", "Situação", { optional: true, choices: [["", "Todas"], ["true", "Ativa"], ["false", "Inativa"]], value: selection.active ?? "" }),
    field("postable", "Aceita lançamentos", { optional: true, choices: [["", "Todas"], ["true", "Sim"], ["false", "Não"]], value: selection.postable ?? "" }),
    field("asOf", "Versões registradas até (UTC)", { type: "date", optional: true, value: selection.asOf ?? "" }),
    search);
  const accountsQuery = (filters, cursor) => {
    const params = new URLSearchParams(filters);
    if (cursor) params.set("cursor", cursor);
    return params.size ? `?${params}` : "";
  };
  let busy = false;
  async function loadAccounts(filters, cursor) {
    if (busy) return;
    busy = search.disabled = true;
    try {
      const page = await api(`${path}${accountsQuery(filters, cursor)}`);
      if (!section.isConnected || state.accounting?.chart !== chart) return;
      state.accounting.chart = cursor ? { ...page, selection: filters, accounts: [...chart.accounts, ...page.accounts],
        loadedCursors: [...(chart.loadedCursors ?? []), cursor] } : { ...page, selection: filters };
      const refreshed = renderAccounts();
      section.replaceWith(refreshed);
      refreshed.querySelector('button[type="submit"]').focus();
    } catch (error) {
      if (section.isConnected) feedback(error.message, true);
    } finally { busy = search.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const filters = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (filters.code) filters.code = filters.code.toUpperCase();
    if (filters.subtreeCode) filters.subtreeCode = filters.subtreeCode.toUpperCase();
    void loadAccounts(filters);
  });
  section.append(heading, form);
  if (asOf) section.append(element("p", `Versões registradas até o fim de ${asOf} (UTC).`));
  const columns = ["Código", "Nome", "Tipo", "Conta superior", "Aceita lançamentos", "Situação"];
  if (!asOf) columns.push("Regras de venda");
  section.append(chart.accounts.length ? makeTable(columns, chart.accounts.map(row => [
    row.code, manager && !asOf ? button(row.name, () => openAccountCommand(row), "table-button") : row.name, accountTypes[row.type],
    row.parentCode ?? "—", row.postable ? "Sim" : "Não", row.active ? "Ativa" : "Inativa",
    ...(!asOf ? [row.type === "REVENUE" ? renderAccountRuleUsage(row.code) : "—"] : []),
  ])) : element("p", "Nenhuma conta neste recorte."));
  const downloads = element("div", undefined, "filter");
  for (const cursor of [null, ...(chart.loadedCursors ?? [])]) {
    const label = cursor ? `Baixar contas após ${cursor} em JSON` : "Baixar primeira página do plano de contas em JSON";
    const download = element("a", label, "secondary");
    download.href = `${path}/export${accountsQuery(selection, cursor)}`;
    downloads.append(download);
  }
  section.append(downloads);
  if (chart.nextCursor) {
    const next = button("Carregar mais contas", () => loadAccounts(selection, chart.nextCursor));
    section.append(next);
  }
  return section;
}

const forecastBuckets = {
  overdue: "Vencido", dueToday: "Na data de referência", next7Days: "Próximos 7 dias",
  next30Days: "De 8 a 30 dias", later: "Mais de 30 dias", unknownDueDate: "Sem vencimento",
};

const forecastAmounts = {
  payableMinor: "A pagar", blockedPayableMinor: "A pagar bloqueado", collectibleMinor: "A receber",
  refundableMinor: "A reembolsar", netProjectedMinor: "Projeção líquida",
};

function forecastMoney(amount, code) {
  return code ? accountingMoney(amount, code) : `${amount} unidades monetárias mínimas`;
}

function renderTreasury(container) {
  const { asOf, currencies, counterpartySummary = [], documents, filters = {}, pagination } = state.treasury;
  const partyRoles = { supplier: "Fornecedor", customer: "Cliente" };
  const partyLinks = { LINKED: "Com vínculo", UNLINKED: "Sem vínculo" };
  const title = element("h2", "Projeção por vencimento");
  title.id = "alternate-title";
  title.tabIndex = -1;
  const header = element("div", undefined, "panel-head");
  const filter = element("form", undefined, "filter");
  const input = field("asOf", "Data de referência", { type: "date", value: asOf });
  const search = element("button", "Consultar", "secondary");
  search.type = "submit";
  const movementKinds = Object.entries(forecastAmounts).filter(([key]) => key !== "netProjectedMinor");
  filter.append(input, field("currency", "Moeda (código ou UNKNOWN)", { optional: true, maxLength: 7, value: filters.currency ?? "" }),
    field("bucket", "Faixa de vencimento", { optional: true, value: filters.bucket ?? "",
      choices: [["", "Todas"], ...Object.entries(forecastBuckets)] }),
    field("dueFrom", "Vencimento a partir de", { type: "date", optional: true, value: filters.dueFrom ?? "" }),
    field("dueTo", "Vencimento até", { type: "date", optional: true, value: filters.dueTo ?? "" }),
    field("minOverdueDays", "Mínimo de dias de atraso", { type: "number", min: 1, max: 3652058, optional: true,
      value: filters.minOverdueDays ?? "" }),
    field("minAmountMinor", "Saldo mínimo do documento em unidades mínimas da moeda", { optional: true, inputMode: "numeric",
      maxLength: 30, value: filters.minAmountMinor ?? "" }),
    field("maxAmountMinor", "Saldo máximo do documento em unidades mínimas da moeda", { optional: true, inputMode: "numeric",
      maxLength: 30, value: filters.maxAmountMinor ?? "" }),
    field("field", "Tipo de documento", { optional: true, value: filters.field ?? "", choices: [["", "Todos"], ...movementKinds] }),
    field("documentId", "ID completo do pedido", { optional: true, maxLength: 36, value: filters.documentId ?? "" }),
    field("invoiceId", "Identificador exato da nota ou fatura", { optional: true, maxLength: 120, value: filters.invoiceId ?? "" }),
    field("counterparty", "Trecho do nome do fornecedor ou cliente", { optional: true, maxLength: 160, value: filters.counterparty ?? "" }),
    field("counterpartyRole", "Papel comercial", { optional: true, value: filters.counterpartyRole ?? "",
      choices: [["", "Todos"], ...Object.entries(partyRoles)] }),
    field("counterpartyLink", "Vínculo cadastral", { optional: true, value: filters.counterpartyLink ?? "",
      choices: [["", "Todos"], ...Object.entries(partyLinks)] }), search);
  async function loadPage(selected, trigger) {
    const version = ++state.selectionVersion;
    trigger.disabled = true;
    try {
      await loadTreasury(version, selected);
      if (version !== state.selectionVersion) return;
      renderTreasury(container);
      select("alternate-title").focus();
      feedback();
    } catch (error) {
      if (version === state.selectionVersion) feedback(error.message, true);
    } finally {
      trigger.disabled = false;
    }
  }
  filter.addEventListener("submit", (event) => {
    event.preventDefault();
    const selected = Object.fromEntries([...new FormData(filter)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    if (selected.currency) selected.currency = selected.currency.toUpperCase();
    void loadPage(selected, search);
  });
  const pageParams = offset => ({ asOf, ...filters, limit: pagination.limit, offset });
  const download = element("a", pagination ? "Baixar página e totais em JSON" : "Baixar previsão da carteira em JSON", "secondary");
  download.href = `/api/treasury/forecast/export?${new URLSearchParams(pagination ? pageParams(pagination.offset) : { asOf, ...filters })}`;
  download.download = "previsao-carteira.json";
  header.append(title, filter, download);
  container.replaceChildren(header, element("p", "A projeção usa os saldos atuais de documentos em aberto. A data organiza os vencimentos. Os valores bloqueados ficam fora da projeção líquida.", "forecast-note"));
  const fields = Object.keys(forecastAmounts);
  for (const group of currencies) {
    const section = element("section", undefined, "accounting-section");
    const buckets = Object.entries(forecastBuckets).map(([key, label]) => [label, ...fields.map((field) => forecastMoney(group.buckets[key][field], group.currency))]);
    buckets.push(["Total", ...fields.map((field) => forecastMoney(group[field], group.currency))]);
    section.append(element("h3", group.currency ?? "Moeda não identificada"), makeTable(["Vencimento", ...Object.values(forecastAmounts)], buckets));
    container.append(section);
  }
  const counterpartyLabel = (name, ordinal) => `${name ?? "Nome não informado"}${ordinal === undefined ? "" : ` (grupo ${ordinal})`}`;
  function filterByLink(row) {
    const counterpartyRole = row.role;
    const counterpartyLink = row.linked ? "LINKED" : "UNLINKED";
    if (counterpartyRole === filters.counterpartyRole && counterpartyLink === filters.counterpartyLink) return partyLinks[counterpartyLink];
    const view = button(partyLinks[counterpartyLink], () => loadPage({ asOf, ...filters, counterpartyRole, counterpartyLink }, view));
    view.setAttribute("aria-label", `Filtrar por ${partyRoles[counterpartyRole].toLowerCase()} ${partyLinks[counterpartyLink].toLowerCase()}`);
    return view;
  }
  if (counterpartySummary.length) {
    const summary = element("details", undefined, "accounting-section");
    summary.append(element("summary", "Totais por contraparte"),
      element("p", "Os totais incluem todo o recorte. Quando há homônimos, a numeração dos grupos vale apenas para esta consulta.", "forecast-note"),
      makeTable(["Contraparte", "Papel", "Vínculo cadastral", "Moeda", ...Object.values(forecastAmounts)], counterpartySummary.map((row) => [
        counterpartyLabel(row.counterparty, row.ordinal), partyRoles[row.role],
        filterByLink(row), row.currency ?? "Moeda não identificada",
        ...fields.map((field) => forecastMoney(row[field], row.currency)),
      ])));
    container.append(summary);
  }
  const details = element("section", undefined, "accounting-section");
  const bankSources = { payableMinor: "SUPPLIER_PAYMENT", blockedPayableMinor: "SUPPLIER_PAYMENT",
    collectibleMinor: "CUSTOMER_RECEIPT", refundableMinor: "CUSTOMER_REFUND" };
  const showBankWorklist = canReadBank();
  function bankWorklistButton({ documentId, invoiceId, field, currency }) {
    if (!invoiceId) return "—";
    const link = button("Ver pendências", () => {
      state.bankWorklistSelection = { asOf, documentId, invoiceId, source: bankSources[field], currency: currency ?? "", candidateState: "ALL" };
      location.hash = "extratos";
    });
    link.setAttribute("aria-label", `Consultar pendências de conciliação de ${invoiceId} no pedido ${documentId}`);
    return link;
  }
  const invoiceReference = ({ documentId, invoiceId }) => {
    if (!invoiceId || (documentId === filters.documentId && invoiceId === filters.invoiceId)) return invoiceId ?? "—";
    const view = button(invoiceId, () => loadPage({ asOf, ...filters, documentId, invoiceId }, view));
    view.setAttribute("aria-label", `Filtrar pela nota ou fatura ${invoiceId} do pedido ${documentId}`);
    return view;
  };
  const documentColumns = ["Pedido", "Documento", "Contraparte", "Tipo", "Vencimento", "Faixa", "Valor"];
  const showsOverdueDays = filters.minOverdueDays !== undefined;
  if (showsOverdueDays) documentColumns.push("Dias de atraso");
  if (showBankWorklist) documentColumns.push("Conciliação");
  details.append(element("h3", "Documentos em aberto"), documents.length ? makeTable(documentColumns,
    documents.map((record) => [record.documentId, invoiceReference(record), counterpartyLabel(record.counterparty, record.counterpartyOrdinal), forecastAmounts[record.field],
      record.dueDate?.split("-").reverse().join("/") ?? "—", forecastBuckets[record.bucket], forecastMoney(record.amountMinor, record.currency),
      ...(showsOverdueDays ? [record.overdueDays] : []),
      ...(showBankWorklist ? [bankWorklistButton(record)] : [])])) :
    element("p", "Nenhum documento em aberto no recorte consultado.", "empty"));
  if (pagination && (pagination.offset > 0 || pagination.total > pagination.limit)) {
    const navigation = element("div", undefined, "filter");
    const first = documents.length ? pagination.offset + 1 : 0;
    const last = documents.length ? pagination.offset + documents.length : 0;
    navigation.append(element("p", `Documentos ${first} a ${last} de ${pagination.total}. Os totais incluem todo o recorte.`));
    if (pagination.offset > 0) {
      const previous = button("Página anterior", () => loadPage(pageParams(Math.max(0, pagination.offset - pagination.limit)), previous));
      navigation.append(previous);
    }
    if (pagination.nextOffset !== null) {
      const next = button("Próxima página", () => loadPage(pageParams(pagination.nextOffset), next));
      navigation.append(next);
    }
    details.append(navigation);
  }
  container.append(details);
  if (["treasury", "controller", "accounting_manager"].includes(state.actor.role)) container.append(renderLiquidityPlans({
    actor: state.actor, asOf, api, element, field, button, makeTable, accountingMoney, openOperationalForm, downloadJson,
  }));
}

const catalogTypes = {
  partners: { label: "Parceiros", singular: "parceiro", resource: "partner", key: "id" },
  products: { label: "Produtos", singular: "produto", resource: "product", key: "sku" },
};
const partnerKinds = { supplier: "Fornecedor", customer: "Cliente", both: "Fornecedor e cliente" };
const catalogAuditStatuses = { MATCHED: "Conferida", MISSING: "Sem registro", DIVERGENT: "Divergente" };

async function loadCatalog(version) {
  const result = await Promise.all(Object.keys(catalogTypes).map(async type => {
    const filters = { limit: "50", auditCoverage: "1" };
    return [type, { ...await api(`/api/catalog/${type}${catalogPageQuery(filters)}`), filters }];
  }));
  if (version === state.selectionVersion) state.catalog = Object.fromEntries(result);
}

function catalogPageQuery(filters, cursor = null) {
  const params = new URLSearchParams(filters);
  if (cursor) params.set("cursor", cursor);
  return params.size ? `?${params}` : "";
}

function renderCatalog(container) {
  const heading = element("div", undefined, "panel-head");
  const title = element("h2", "Cadastros da empresa");
  title.id = "alternate-title";
  title.tabIndex = -1;
  heading.append(title);
  container.replaceChildren(heading);
  for (const type of Object.keys(catalogTypes)) container.append(renderCatalogSection(type));
  container.append(renderCatalogImport(), renderMasterImportBatches());
}

function renderCatalogSection(type) {
  const section = element("section", undefined, "accounting-section");
  const heading = element("div", undefined, "panel-head");
  const { label, singular, key } = catalogTypes[type];
  heading.append(element("h3", label), button(`Novo ${singular}`, () => openCatalogCommand(type)));
  const data = state.catalog[type];
  const filters = data.filters ?? {};
  const path = `/api/catalog/${type}`;
  const partner = type === "partners";
  const form = element("form", undefined, "filter");
  if (partner) {
    form.append(field("id", "UUID do parceiro", { optional: true, maxLength: 36, value: filters.id ?? "" }),
      field("name", "Trecho da razão social", { optional: true, maxLength: 160, value: filters.name ?? "" }),
      field("kind", "Tipo de parceiro", { optional: true, choices: [["", "Todos"], ...Object.entries(partnerKinds)], value: filters.kind ?? "" }),
      field("taxCountry", "País fiscal", { optional: true, choices: [["", "Todos"], ["BR", "Brasil"], ["PT", "Portugal"]], value: filters.taxCountry ?? "" }));
  } else {
    form.append(field("sku", "SKU exato", { optional: true, maxLength: 80, value: filters.sku ?? "" }),
      field("name", "Trecho do nome", { optional: true, maxLength: 160, value: filters.name ?? "" }),
      field("unit", "Unidade de medida", { optional: true, maxLength: 12, value: filters.unit ?? "" }));
  }
  const search = element("button", `Consultar ${label.toLowerCase()}`, "secondary");
  search.type = "submit";
  form.append(field("active", "Situação", { optional: true, choices: [["", "Todas"], ["true", "Ativos"], ["false", "Inativos"]], value: filters.active ?? "" }),
    field("auditStatus", partner ? "Trilha dos metadados vigentes" : "Trilha da versão vigente", { optional: true,
      choices: [["", "Todas"], ...Object.entries(catalogAuditStatuses)], value: filters.auditStatus ?? "" }),
    field("auditFrom", "Registro da trilha a partir de (UTC)", { optional: true, type: "date", value: filters.auditFrom ?? "" }),
    field("auditTo", "Registro da trilha até (UTC)", { optional: true, type: "date", value: filters.auditTo ?? "" }),
    field("minAuditAgeDays", "Idade mínima da trilha (dias completos)", { optional: true, type: "number", min: 0, max: 36500,
      value: filters.minAuditAgeDays ?? "" }),
    field("maxAuditAgeDays", "Idade máxima da trilha (dias completos)", { optional: true, type: "number", min: 0, max: 36500,
      value: filters.maxAuditAgeDays ?? "" }), search);
  let loading = false;
  async function loadPage(selection, cursor, trigger) {
    if (loading) return;
    loading = trigger.disabled = true;
    try {
      const page = await api(`${path}${catalogPageQuery(selection, cursor)}`);
      if (!section.isConnected || state.catalog[type] !== data) return;
      state.catalog[type] = { ...page, filters: selection,
        ...(cursor ? { [type]: [...data[type], ...page[type]], pageCursors: [...(data.pageCursors ?? [null]), cursor] } : {}) };
      const updated = renderCatalogSection(type);
      section.replaceWith(updated);
      updated.querySelector("h3").tabIndex = -1;
      updated.querySelector("h3").focus();
      feedback(`${page[type].length} registros carregados.`);
    } catch (error) {
      if (section.isConnected) feedback(error.message, true);
    } finally {
      loading = trigger.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    if (selection.sku) selection.sku = selection.sku.toUpperCase();
    selection.limit = "50";
    selection.auditCoverage = "1";
    void loadPage(selection, null, search);
  });
  const cols = partner ? ["Razão social", "Identificador fiscal", "Tipo"] : ["Produto", "SKU", "Unidade"];
  const aged = filters.minAuditAgeDays !== undefined || filters.maxAuditAgeDays !== undefined;
  const dated = Boolean(filters.auditFrom || filters.auditTo || aged);
  const rows = data[type].map((record) => {
    const dossier = element("a", "Baixar dossiê em JSON", "secondary");
    dossier.href = `/api/catalog/${type}/${encodeURIComponent(record[key])}/export`;
    const historical = element("details");
    const cutoffForm = element("form", undefined, "filter");
    const consultCutoff = element("button", "Consultar", "secondary");
    consultCutoff.type = "submit";
    cutoffForm.append(field("asOf", "Versões registradas até (UTC)", { type: "date" }), consultCutoff);
    const cutoffResult = element("div");
    cutoffResult.setAttribute("aria-live", "polite");
    cutoffForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (consultCutoff.disabled) return;
      const query = new URLSearchParams(new FormData(cutoffForm));
      consultCutoff.disabled = true;
      cutoffResult.textContent = "Consultando a trilha do cadastro…";
      try {
        const url = `${dossier.getAttribute("href")}?${query}`;
        const report = await api(url);
        const version = partner ? report.partner : report.product;
        const downloadAtCutoff = element("a", "Baixar dossiê do corte em JSON", "secondary");
        downloadAtCutoff.href = url;
        cutoffResult.replaceChildren(
          element("p", `Versão ${version.version} em ${report.asOf} (UTC) · ${version.active ? "Ativo" : "Inativo"}`),
          downloadAtCutoff,
        );
      } catch (error) { cutoffResult.textContent = error.message; }
      finally { consultCutoff.disabled = false; }
    });
    historical.append(element("summary", "Dossiê por data de corte"), cutoffForm, cutoffResult);
    const evidence = element("div");
    evidence.append(dossier, historical);
    if (record.version > 1) evidence.append(renderCatalogVersionComparison(type, record));
    return [button(record.name, () => openCatalogCommand(type, record), "table-button"),
      ...(partner ? [`${record.taxCountry} · ${record.taxId}`, partnerKinds[record.kind]] : [record.sku, record.unit]),
      record.active ? "Ativo" : "Inativo", record.version,
      ...(data.auditSummary ? [catalogAuditStatuses[record.auditStatus]] : []),
      ...(dated ? [record.auditRecordedAt?.slice(0, 10) ?? "—"] : []),
      ...(aged ? [record.auditAgeDays] : []), evidence];
  });
  section.append(heading, form);
  if (data.auditSummary) section.append(makeTable(["Trilhas conferidas", "Sem registro", "Divergentes"],
    [[data.auditSummary.matched, data.auditSummary.missing, data.auditSummary.divergent]]));
  const auditLabel = partner ? "Trilha dos metadados vigentes" : "Trilha da versão vigente";
  section.append(rows.length ? makeTable([...cols, "Situação", "Versão", ...(data.auditSummary ? [auditLabel] : []),
    ...(dated ? ["Registro da trilha (UTC)"] : []), ...(aged ? ["Dias completos desde o registro"] : []), "Dossiê"], rows)
    : element("p", `Nenhum ${singular} neste recorte.`, "empty"));
  if (data.total !== undefined) section.append(element("p", `${data.total} ${label.toLowerCase()} no recorte.`));
  const downloads = element("div", undefined, "filter");
  const exportLabel = partner ? "metadados de parceiros" : "produtos";
  for (const [index, cursor] of (data.pageCursors ?? [null]).entries()) {
    const link = element("a", `Baixar página ${index + 1} de ${exportLabel} em JSON`, "secondary");
    link.href = `${path}/export${catalogPageQuery(filters, cursor)}`;
    downloads.append(link);
  }
  section.append(downloads);
  if (data.nextCursor) {
    const more = button(`Carregar mais ${label.toLowerCase()}`, () => loadPage(filters, data.nextCursor, more));
    const controls = element("div", undefined, "panel-head");
    controls.append(more);
    section.append(controls);
  }
  return section;
}

function renderCatalogVersionComparison(type, record) {
  const path = `/api/catalog/${type}/${encodeURIComponent(record[catalogTypes[type].key])}/comparison`;
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar", "secondary");
  submit.type = "submit";
  form.append(field("fromVersion", "Versão inicial", { type: "number", min: 1, max: record.version - 1, value: record.version - 1 }),
    field("toVersion", "Versão final", { type: "number", min: 2, max: record.version, value: record.version }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { name: "Nome", unit: "Unidade", active: "Situação", taxCountry: "País fiscal", kind: "Tipo de parceiro" };
  const showValue = (key, value) => key === "active" ? (value ? "Ativo" : "Inativo") : key === "kind" ? partnerKinds[value] : value;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando versões do cadastro…";
    const params = new URLSearchParams(new FormData(form));
    try {
      const { before, after, changes, nameChanged } = await api(`${path}?${params}`);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(changes.length ? makeTable(["Campo", `Versão ${before.version}`, `Versão ${after.version}`],
        changes.map(change => [labels[change.field], showValue(change.field, change.before), showValue(change.field, change.after)]))
        : element("p", "Os campos exibidos coincidem nas versões selecionadas."));
      if (nameChanged) output.append(element("p", "A razão social mudou entre as versões selecionadas."));
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element("summary", "Comparar versões"), form, output);
  return details;
}

function renderMasterImportCutover(path) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { AUDIT_MISSING: "Evento de origem ausente", RECORD_MISSING: "Cadastro ausente",
    RECORD_INACTIVE: "Cadastro inativo", RECORD_REVISED: "Cadastro revisado" };
  const fieldLabels = { active: "Atividade", kind: "Tipo de parceiro", name: "Nome", taxCountry: "País fiscal", taxId: "Identificador fiscal", unit: "Unidade" };
  const submit = element("button", "Consultar ocorrências", "secondary");
  submit.type = "submit";
  form.append(field("issue", "Ocorrência no corte", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("collection", "Tipo de cadastro", { optional: true, choices: [["", "Todos"], ["partners", "Parceiros"], ["products", "Produtos"]] }),
    field("entityId", "UUID do parceiro ou SKU completo", { optional: true, maxLength: 80 }),
    field("changedField", "Campo alterado", { optional: true, choices: [["", "Todos"], ...Object.entries(fieldLabels)] }),
    field("cutoffDate", "Data de corte em UTC", { type: "date", optional: true }), submit);
  details.append(element("summary", "Ocorrências de corte"), form, output,
    renderMasterCutoverComparison(`${path}-comparison`, labels));
  function readFilters() {
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    params.set("limit", "50");
    params.set("detail", "1");
    params.set("fieldSummary", "1");
    return params;
  }
  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando ocorrências do lote…";
    try {
      const { summary, fieldSummary, lines, filters, batchStatus, filteredCount, nextCursor } = await api(`${path}?${params}`);
      const cutoffDate = filters.cutoffDate;
      output.replaceChildren(element("p", `${summary.affected} de ${summary.total} linhas do lote com ocorrências · ${summary.distinctAuditMatches} eventos de origem distintos`),
        makeTable(Object.values(labels), [Object.keys(labels).map(code => summary.byIssue[code])]));
      if (fieldSummary) {
        output.append(element("p", `${fieldSummary.changed} linhas com campos alterados · ${fieldSummary.unchanged} sem alterações · ${fieldSummary.unavailable} sem evidência para comparar`),
          makeTable(Object.values(fieldLabels), [Object.keys(fieldLabels).map(key => fieldSummary.byField[key])]));
      }
      if (cutoffDate) {
        const statuses = { PENDING: "Em conferência", APPROVED: "Conferido", REJECTED: "Rejeitado" };
        output.prepend(element("p", `Trilha até o fim de ${cutoffDate} em UTC · ${statuses[batchStatus]}`));
      }
      const versionColumns = cutoffDate ? ["Versão no corte", "Evento no corte"] : ["Versão atual"];
      output.append(lines.length ? makeTable(["Cadastro", "Linha", "Identificador", "Versão importada", ...versionColumns, "Evento de origem", "Ocorrências", "Campos alterados"],
        lines.map(line => [catalogTypes[line.collection]?.label ?? line.collection, line.row, line.entityId, line.recordVersion,
          ...(cutoffDate ? [line.cutoffVersion ?? "—", line.cutoffEventId ?? "—"] : [line.currentVersion ?? "—"]),
          line.auditEventId ?? "—", line.issues.map(code => labels[code]).join(" · "),
          line.changedFields ? line.changedFields.map(key => fieldLabels[key]).join(" · ") || "Sem campos alterados" : "Evidência indisponível"]))
        : element("p", "Nenhuma ocorrência neste recorte."));
      const download = element("a", "Baixar ocorrências de corte em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.append(element("p", `${filteredCount} linhas com ocorrências no recorte.`), download);
      if (params.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor !== null) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  return details;
}

function renderMasterCutoverComparison(path, issueLabels) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const movements = { added: "Adicionadas", resolved: "Resolvidas", persisting: "Mantidas" };
  const statuses = { PENDING: "Em conferência", APPROVED: "Conferido", REJECTED: "Rejeitado" };
  const submit = element("button", "Comparar datas", "secondary");
  submit.type = "submit";
  form.append(field("from", "Corte anterior em UTC", { type: "date" }),
    field("to", "Corte posterior em UTC", { type: "date" }),
    field("movement", "Movimento das ocorrências", { optional: true, choices: [["", "Todos"], ...Object.entries(movements)] }), submit);
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando datas de corte…";
    try {
      const { review, counts, lines, filteredCount, nextCursor } = await api(`${path}?${params}`);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(element("p", `Revisão no primeiro corte ${statuses[review.from]} · segundo corte ${statuses[review.to]}`),
        makeTable(["Cadastros com ocorrências adicionadas", "Cadastros com ocorrências resolvidas", "Cadastros com ocorrências mantidas"],
          [[counts.added, counts.resolved, counts.persisting]]),
        element("p", `${filteredCount} linhas no recorte.`),
        lines.length ? makeTable(["Cadastro", "Linha", "Identificador", ...Object.values(movements)], lines.map(line => [
          catalogTypes[line.collection]?.label ?? line.collection, line.row, line.entityId,
          ...Object.keys(movements).map(movement => line[movement].map(issue => issueLabels[issue]).join(" · ") || "—"),
        ])) : element("p", "Nenhuma ocorrência entre as datas selecionadas."), download);
      if (nextCursor !== null) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    params.set("limit", "50");
    void load(params);
  });
  details.append(element("summary", "Comparar duas datas de corte"), form, output);
  return details;
}

function renderMasterImportComparison(path) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const states = { UNCHANGED: "Inalterado", REVISED: "Revisado", MISSING: "Ausente" };
  const submit = element("button", "Consultar comparação", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da comparação", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("collection", "Tipo de cadastro", { optional: true, choices: [["", "Todos"], ["partners", "Parceiros"], ["products", "Produtos"]] }),
    field("active", "Atividade atual", { optional: true, choices: [["", "Todas"], ["true", "Ativo"], ["false", "Inativo"]] }), submit);
  details.append(element("summary", "Comparar com cadastro atual"), form, output);
  function readFilters() {
    return new URLSearchParams([["limit", "50"], ...[...new FormData(form)].filter(([, value]) => value)]);
  }
  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando versões atuais dos cadastros…";
    try {
      const { counts, lines, filteredCount, nextCursor } = await api(`${path}?${params}`);
      const download = element("a", "Baixar comparação cadastral em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(
        element("p", `Lote completo · ${counts.unchanged} inalterado(s) · ${counts.revised} revisado(s) · ${counts.missing} ausente(s)`),
        element("p", `${filteredCount} linhas no recorte.`),
        lines.length ? makeTable(["Cadastro", "Linha", "Identificador", "Versão importada", "Versão atual", "Atividade", "Comparação"],
          lines.map(row => [catalogTypes[row.collection]?.label ?? row.collection, row.row, row.entityId, row.recordVersion,
            row.currentVersion ?? "—", row.active === null ? "—" : row.active ? "Ativo" : "Inativo", states[row.status]]))
          : element("p", "Nenhum cadastro nesta página."),
        download);
      if (params.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor !== null) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  return details;
}

function renderMasterImportQuality(path, statuses) {
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Comparar qualidade", "secondary");
  submit.type = "submit";
  form.append(field("baselineBatchId", "UUID do lote de referência", { maxLength: 36 }),
    field("otherBatchId", "UUID do lote comparado", { maxLength: 36 }),
    field("cutoffDate", "Data de corte comum (UTC)", { type: "date", value: new Date().toISOString().slice(0, 10) }), submit);
  const labels = { AUDIT_MATCHED: "Cadastros com trilha", AFFECTED: "Cadastros com ocorrência", AUDIT_MISSING: "Origem ausente",
    RECORD_MISSING: "Cadastro ausente", RECORD_INACTIVE: "Cadastro inativo", RECORD_REVISED: "Cadastro revisado" };
  const percent = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
  const formatCount = (count, bp) => bp === null ? String(count) : `${count} (${percent.format(bp / 100)}%)`;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ otherBatchId: data.get("otherBatchId").trim(), cutoffDate: data.get("cutoffDate") });
    const endpoint = `${path}/${encodeURIComponent(data.get("baselineBatchId").trim())}/quality-comparison`;
    submit.disabled = true;
    output.textContent = "Comparando lotes…";
    try {
      const report = await api(`${endpoint}?${params}`);
      const { baseline, compared } = report;
      const summary = [baseline, compared].map(row => [row.batchId, statuses[row.status], row.records]);
      const download = element("a", "Baixar comparação de lotes em JSON", "secondary");
      params.set("download", "1");
      download.href = `${endpoint}?${params}`;
      output.replaceChildren(makeTable(["Lote", "Situação no corte", "Cadastros"], summary),
        makeTable(["Indicador", "Referência", "Comparado", "Diferença em cadastros", "Diferença em pontos percentuais"],
          report.metrics.map(row => [labels[row.code], formatCount(row.baselineCount, row.baselineBasisPoints),
            formatCount(row.comparedCount, row.comparedBasisPoints), row.countDelta,
            row.basisPointDelta === null ? "—" : percent.format(row.basisPointDelta / 100)])), download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", "Comparar qualidade de dois lotes"), form, output);
  return { panel, useBatch(id) {
    const baseline = form.elements.namedItem("baselineBatchId");
    const compared = form.elements.namedItem("otherBatchId");
    (baseline.value ? compared : baseline).value = id;
    panel.open = true;
    (compared.value ? submit : compared).focus();
  } };
}

function renderMasterImportSourceCount(path, statuses, { consolidated = false } = {}) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir contagens", "secondary");
  submit.type = "submit";
  if (consolidated) form.append(field("batchIds", "Identificadores de 2 a 10 lotes separados por vírgula", { maxLength: 380 }));
  form.append(field("cutoffDate", "Data de corte (UTC)", { type: "date", value: new Date().toISOString().slice(0, 10) }),
    field("expectedPartners", "Parceiros declarados no legado", { maxLength: 16 }),
    field("expectedProducts", "Produtos declarados no legado", { maxLength: 16 }), submit);
  const comparison = { MATCHES: "Confere", SHORTFALL: "Faltam registros", EXCESS: "Excedente" };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
    submit.disabled = true;
    output.textContent = "Conferindo contagens do legado…";
    try {
      const report = await api(`${path}?${params}`);
      const download = element("a", "Baixar conferência de contagens em JSON", "secondary");
      params.set("download", "1");
      download.href = `${path}?${params}`;
      if (consolidated) {
        output.replaceChildren(element("p", `Corte de ${report.cutoffDate} UTC · ${report.batches.length} lotes`),
          makeTable(["Cadastro", "Declarados", "Registros distintos", "Linhas repetidas", "Diferença", "Resultado", "Linhas com ocorrências"],
            report.collections.map(row => [catalogTypes[row.collection].label, row.expected, row.uniqueRecords, row.repeatedRows,
              row.delta, comparison[row.countStatus], row.affectedRows])),
          makeTable(["Lote", "Revisão no corte", "Parceiros", "Produtos", "Trilha de origem"],
            report.batches.map(batch => [batch.batchId, statuses[batch.batchStatus], ...batch.collections.map(row => row.imported),
              batch.originEvidenceComplete ? "Completa" : "Incompleta"])), download);
      } else output.replaceChildren(element("p", `Revisão no corte de ${report.cutoffDate} UTC · ${statuses[report.batchStatus]}`),
        makeTable(["Cadastro", "Declarados", "Importados", "Diferença", "Resultado", "Com ocorrências", "Sem trilha de origem"],
          report.collections.map(row => [catalogTypes[row.collection].label, row.expected, row.imported, row.delta,
            comparison[row.countStatus], row.affected, row.byIssue.AUDIT_MISSING])),
        download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", consolidated ? "Conferir contagens do legado em vários lotes" : "Conferir contagens declaradas do legado"), form, output);
  return { panel, useBatch(id) {
    const input = form.elements.namedItem("batchIds");
    const ids = input.value.split(",").map(value => value.trim()).filter(Boolean);
    if (!ids.some(value => value.toLowerCase() === id)) {
      if (ids.length >= 10) {
        output.textContent = "Remova um lote da seleção antes de adicionar outro.";
      } else {
        input.value = [...ids, id].join(",");
      }
    }
    panel.open = true;
    input.focus();
  } };
}

function masterImportManifestReport(report) {
  const status = { MATCHES: "Confere", DIVERGENT: "Divergente", INCONCLUSIVE: "Inconclusivo" };
  const positions = rows => rows.map(row => `${row.batchId} · ${row.row}`).join(", ") || "—";
  const check = value => value ? "Confere" : "Pendente";
  return [
    element("p", `Corte de ${report.cutoffDate} UTC · ${report.batches.length} lote(s)`),
    makeTable(["Cadastro", "Resultado", "Declarados", "Encontrados", "Posições do manifesto sem correspondência verificada",
      "Lotes e linhas fora do manifesto", "Lotes e linhas sem chave verificável", "Lotes e linhas repetidos"],
    report.collections.map(row => [catalogTypes[row.collection].label, status[row.status], row.expected, row.matched,
      row.unmatchedSourceRows.join(", ") || "—", positions(row.unexpectedImportRows),
      positions(row.unknownImportRows), positions(row.repeatedImportRows)])),
    makeTable(["Trilha de origem", "Sem ocorrência no corte", "Aprovação independente dos lotes"],
      [[check(report.checks.originEvidenceComplete), check(report.checks.recordsWithoutOccurrences), check(report.checks.independentReviewApproved)]]),
  ];
}

function renderMasterImportManifestEvidence(path) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar evidências", "secondary");
  submit.type = "submit";
  const manifestResults = { MATCHES: "Correspondente", DIVERGENT: "Divergente", INCONCLUSIVE: "Inconclusiva" };
  form.append(field("asOf", "Situação até (UTC)", { type: "date", optional: true }),
    field("cutoffFrom", "Corte original a partir de (UTC)", { type: "date", optional: true }),
    field("cutoffTo", "Corte original até (UTC)", { type: "date", optional: true }),
    field("createdFrom", "Registro a partir de (UTC)", { type: "date", optional: true }),
    field("createdTo", "Registro até (UTC)", { type: "date", optional: true }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }),
    field("status", "Parecer", { optional: true, choices: [["", "Todos"], ["PENDING", "Pendente"],
      ["APPROVED", "Aprovada"], ["REJECTED", "Rejeitada"]] }),
    field("result", "Comparação do manifesto", { choices: [["ALL", "Todos os resultados"], ...Object.entries(manifestResults)] }),
    field("failedCheck", "Verificação de prontidão com falha", { optional: true, choices: [
      ["", "Qualquer situação"], ["manifestMatches", "Correspondência do manifesto"],
      ["originEvidenceComplete", "Trilha de origem"], ["recordsWithoutOccurrences", "Ausência de ocorrências"],
      ["independentReviewApproved", "Aprovação independente dos lotes"],
    ] }), submit);
  const output = element("div");
  const detail = element("div");
  output.setAttribute("aria-live", "polite");
  detail.setAttribute("aria-live", "polite");
  let pageRequest = 0;
  let detailRequest = 0;
  const loadPage = async (selection = new URLSearchParams([...new FormData(form)].filter(([, value]) => value)), cursor) => {
    const request = ++pageRequest;
    ++detailRequest;
    const query = new URLSearchParams(selection);
    if (cursor) query.set("cursor", cursor);
    output.textContent = "Consultando evidências…";
    detail.replaceChildren();
    try {
      const { evidence, nextCursor, total } = await api(query.size ? `${path}?${query}` : path);
      if (request !== pageRequest) return;
      output.replaceChildren(evidence.length ? makeTable(["Extração", "Corte", "Registro", "Resultado", "Parecer", "Data do parecer", "Conferência"], evidence.map(entry => [
        entry.sourceReference, entry.cutoffDate, activityDate(entry.createdAt),
        manifestResults[entry.manifestResult] ?? "—",
        entry.decision === "approve" ? "Aprovada" : entry.decision === "reject" ? "Rejeitada" : "Pendente",
        entry.reviewedAt ? activityDate(entry.reviewedAt) : "—",
        button("Ver conferência", () => showEvidence(entry.id, selection.get("asOf"))),
      ])) : element("p", "Nenhuma evidência corresponde ao recorte da filial."));
      if (total !== undefined) output.prepend(element("p", `${total} evidência(s) no recorte.`));
      const download = element("a", "Baixar página de evidências em JSON", "secondary");
      query.set("download", "1");
      download.href = `${path}?${query}`;
      output.append(download);
      if (cursor) output.append(button("Primeira página", () => loadPage(selection)));
      if (nextCursor) output.append(button("Próxima página", () => loadPage(selection, nextCursor)));
    } catch (error) { if (request === pageRequest) output.textContent = error.message; }
  };
  const showEvidence = async (id, asOf) => {
    const request = ++detailRequest;
    detail.textContent = "Consultando conferência…";
    try {
      const entryPath = `${path}/${encodeURIComponent(id)}`;
      const query = new URLSearchParams(asOf ? { asOf } : {});
      const entry = await api(query.size ? `${entryPath}?${query}` : entryPath);
      if (request !== detailRequest) return;
      const download = element("a", "Baixar evidência em JSON", "secondary");
      query.set("download", "1");
      download.href = `${entryPath}?${query}`;
      detail.replaceChildren(element("h4", entry.sourceReference), ...masterImportManifestReport(entry.report), download);
      if (asOf) detail.append(element("p", `Parecer até ${asOf} (UTC).`));
      if (entry.decision) detail.append(element("p", `Parecer de ${entry.reviewedBy} em ${activityDate(entry.reviewedAt)} · ${entry.reviewReason}`));
      else if (!asOf && state.actor.role === "controller" && state.actor.id !== entry.createdBy) {
        const choices = Object.values(entry.report.checks).every(Boolean) ? [["approve", "Aprovar"], ["reject", "Rejeitar"]] : [["reject", "Rejeitar"]];
        detail.append(button("Registrar parecer", () => openOperationalForm("Parecer da evidência do legado", `${entryPath}/review`, [
          { name: "decision", label: "Parecer", options: { choices } },
          { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
        ])));
      }
    } catch (error) { if (request === detailRequest) detail.textContent = error.message; }
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    void loadPage();
  });
  panel.addEventListener("toggle", () => { if (panel.open) void loadPage(); });
  panel.append(element("summary", "Evidências de manifesto registradas"), form, output, detail);
  return { panel, refresh: () => panel.open && loadPage() };
}

function renderMasterImportSourceManifest(path) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir manifesto", "secondary");
  submit.type = "submit";
  const evidencePath = `${path}/evidence`;
  const registry = renderMasterImportManifestEvidence(evidencePath);
  const captureCommand = {};
  const save = element("button", "Registrar evidência para revisão", "secondary");
  save.type = "submit";
  form.append(field("batchIds", "UUIDs de 1 a 10 lotes separados por vírgula", { maxLength: 380 }),
    field("cutoffDate", "Data de corte (UTC)", { type: "date", value: new Date().toISOString().slice(0, 10) }),
    field("manifest", "Manifesto JSON com listas partners e products", { multiline: true,
      placeholder: '{"partners":[],"products":["SKU-001"]}' }), submit);
  if (state.actor.role === "master_data") {
    form.append(field("sourceReference", "Referência da extração para registrar evidência", { optional: true, maxLength: 160 }), save);
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled || save.disabled) return;
    const capture = event.submitter === save;
    const formData = new FormData(form);
    let manifest;
    try {
      manifest = JSON.parse(formData.get("manifest"));
    } catch {
      output.textContent = "Envie um manifesto JSON válido.";
      return;
    }
    submit.disabled = true;
    save.disabled = true;
    output.textContent = capture ? "Registrando a evidência do manifesto…" : "Conferindo o manifesto no corte…";
    try {
      const selection = { batchIds: formData.get("batchIds"), cutoffDate: formData.get("cutoffDate"),
        partners: manifest?.partners, products: manifest?.products };
      if (capture) {
        const payload = { ...selection, sourceReference: formData.get("sourceReference") };
        const entry = await api(evidencePath, payload, stableKey(captureCommand, payload));
        output.replaceChildren(element("p", "Evidência registrada para revisão."), ...masterImportManifestReport(entry.report));
        void registry.refresh();
      } else {
        const report = await api(path, selection);
        output.replaceChildren(...masterImportManifestReport(report),
          button("Baixar conferência em JSON", () => downloadJson(element, report, "manifesto-origem-cadastral.json")));
      }
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; save.disabled = false; }
  });
  panel.append(element("summary", "Conferir manifesto cadastral do legado"), form, output, registry.panel);
  return panel;
}

function renderMasterImportBatches() {
  const path = "/api/catalog/imports/batches";
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { PENDING: "Em conferência", APPROVED: "Conferido", REJECTED: "Rejeitado" };
  const quality = renderMasterImportQuality(path, labels);
  const groupCount = renderMasterImportSourceCount(`${path}/source-count`, labels, { consolidated: true });
  const evidenceLabels = { COMPLETE: "Completa", PARTIAL: "Parcial", MISSING: "Sem evidência" };
  const originIssues = { NON_INITIAL_VERSION: "Versão importada não inicial", INSERTION_NOT_FOUND: "Inserção não localizada",
    INITIAL_EVENT_NOT_INSERTION: "Evento inicial sem inserção", AUTHOR_MISMATCH: "Autoria divergente" };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar lotes", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação do lote", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("q", "Identificador do lote ou referência da evidência", { optional: true, maxLength: 160 }),
    field("composition", "Composição do lote", { optional: true, choices: [["", "Todas"], ["PARTNERS", "Somente parceiros"],
      ["PRODUCTS", "Somente produtos"], ["MIXED", "Parceiros e produtos"]] }),
    field("evidenceStatus", "Trilha de origem", { optional: true, choices: [["", "—"], ["ALL", "Conferir todas"], ...Object.entries(evidenceLabels)] }),
    field("originIssue", "Causa da ausência de trilha", { optional: true,
      choices: [["", "—"], ["ALL", "Resumir todas"], ...Object.entries(originIssues)] }),
    field("importedFrom", "Importado a partir de (UTC)", { type: "date", optional: true }),
    field("importedTo", "Importado até (UTC)", { type: "date", optional: true }),
    field("reviewedFrom", "Revisado a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Revisado até (UTC)", { type: "date", optional: true }),
    field("minPendingHours", "Mínimo de horas sem parecer", { type: "number", min: 0, max: 87600, optional: true }),
    field("asOf", "Situação até (UTC)", { type: "date", optional: true }), submit);
  details.append(element("summary", "Conferência de lotes de importação cadastral"), filters, output, quality.panel, groupCount.panel,
    renderMasterImportSourceManifest(`${path}/source-manifest`));
  function selection() {
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (params.get("evidenceStatus") === "ALL") {
      params.delete("evidenceStatus");
      params.set("evidenceCoverage", "1");
    }
    if (params.get("originIssue") === "ALL") {
      params.delete("originIssue");
      params.set("originIssueSummary", "1");
    }
    params.set("limit", "50");
    return params;
  }
  async function load(params = selection()) {
    if (submit.disabled) return;
    const query = params.size ? `?${params}` : "";
    submit.disabled = true;
    output.textContent = "Consultando lotes de importação…";
    try {
      const { batches, filteredCount, nextCursor, evidenceSummary, originIssueSummary } = await api(path + query);
      const asOf = params.get("asOf");
      const rows = batches.map(batch => {
        const batchPath = `${path}/${encodeURIComponent(batch.id)}`;
        const audit = element("details");
        const lines = element("div");
        audit.append(element("summary", "Ver registros de origem"), lines);
        audit.addEventListener("toggle", async () => {
          if (!audit.open || audit.dataset.loading || audit.dataset.loaded) return;
          audit.dataset.loading = "true";
          lines.textContent = "Consultando registros da importação…";
          try {
            const { batch: { audit: evidence } } = await api(`${batchPath}?originDiagnostics=1`);
            lines.replaceChildren(element("p", `${evidence.matched} de ${evidence.total} registros localizados na trilha cadastral.`),
              makeTable(["Cadastro", "Linha", "Identificador", "Versão gravada", "Evento de origem", "Data do evento", "Diagnóstico"], evidence.lines.map(row => [
                catalogTypes[row.collection]?.label ?? row.collection, row.row, row.entityId, row.recordVersion,
                row.auditEventId ?? "—", row.occurredAt ? activityDate(row.occurredAt) : "—",
                originIssues[row.originIssue] ?? "Conferido",
              ])));
            const counts = Object.entries(evidence.originIssueCounts).filter(([, count]) => count > 0);
            if (counts.length) lines.append(makeTable(["Causa", "Linhas do lote"],
              counts.map(([issue, count]) => [originIssues[issue], count])));
            const download = element("a", "Baixar dossiê da importação em JSON", "secondary");
            download.href = `${batchPath}/export?originDiagnostics=1`;
            lines.append(download);
            audit.dataset.loaded = "true";
          } catch (error) { lines.textContent = error.message; }
          finally { delete audit.dataset.loading; }
        });
        const evidence = element("div");
        if (asOf) {
          const current = element("a", "Baixar dossiê atual em JSON", "secondary");
          current.href = `${batchPath}/export?originDiagnostics=1`;
          evidence.append(current);
        } else {
          evidence.append(audit, renderMasterImportComparison(`${batchPath}/comparison`), renderMasterImportCutover(`${batchPath}/cutover`),
            renderMasterImportSourceCount(`${batchPath}/source-count`, labels).panel,
            button("Adicionar à conferência de contagens", () => groupCount.useBatch(batch.id)),
            button("Usar na comparação de lotes", () => quality.useBatch(batch.id)));
        }
        const controls = element("div", undefined, "filter");
        if (!asOf && state.actor.role === "controller" && batch.status === "PENDING" && batch.createdBy !== state.actor.id) {
          for (const [decision, title] of [["approve", "Aprovar conferência"], ["reject", "Rejeitar conferência"]]) controls.append(button(title,
            () => openOperationalForm(title, `${batchPath}/review`, [
              { name: "reason", label: "Parecer", options: { maxLength: 400 } },
              { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } },
            ], "", { decision })));
        }
        return [batch.id.slice(0, 8).toUpperCase(), activityDate(batch.createdAt), batch.partnerCount, batch.productCount, labels[batch.status],
          ...(evidenceSummary ? [`${evidenceLabels[batch.evidenceStatus]} · ${batch.matchedRecords} com trilha, ${batch.missingRecords} sem trilha`] : []),
          ...(originIssueSummary ? [Object.entries(batch.originIssueCounts).filter(([, count]) => count > 0)
            .map(([issue, count]) => `${originIssues[issue]} (${count})`).join(" · ") || "—"] : []),
          batch.evidenceReference ?? "—", batch.reviewReason ?? "—", evidence, ...(asOf ? [] : [controls])];
      });
      const columns = ["Lote", "Importado em", "Parceiros", "Produtos", "Situação",
        ...(evidenceSummary ? ["Trilha de origem"] : []), ...(originIssueSummary ? ["Causas por lote"] : []),
        "Evidência", "Parecer", "Conferência cadastral", ...(asOf ? [] : ["Ações"])];
      output.replaceChildren(rows.length ? makeTable(columns, rows)
        : element("p", "Nenhum lote neste recorte da filial."));
      if (evidenceSummary) output.prepend(element("p",
        `Cobertura da trilha: ${evidenceSummary.complete} lote(s) com trilha completa, ${evidenceSummary.partial} com trilha parcial, ${evidenceSummary.missing} sem evidência.`));
      if (originIssueSummary) output.prepend(makeTable(["Causa", "Lotes", "Linhas"],
        originIssueSummary.map(row => [originIssues[row.issue], row.batches, row.lines])));
      output.prepend(element("p", `${filteredCount} lote(s) no recorte.`));
      if (asOf) output.prepend(element("p", `Situação registrada até o fim de ${asOf} (UTC).`));
      const downloadRegistry = element("a", "Baixar metadados dos lotes em JSON", "secondary");
      downloadRegistry.href = `${path}/export${query}`;
      output.append(downloadRegistry);
      if (params.has("cursor")) output.append(button("Primeira página de lotes", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página de lotes", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  return details;
}

function renderCatalogImport() {
  const section = element("section", undefined, "accounting-section catalog-import");
  const template = { partners: [{ name: "Fornecedor Exemplo", taxId: "<CNPJ>", kind: "supplier" }],
    products: [{ sku: "EXEMPLO-01", name: "Produto Exemplo", unit: "UN" }] };
  const format = element("details");
  format.append(element("summary", "Formato do arquivo"), element("p", "Envie até 100 registros no total. Substitua os dados de exemplo pelos dados do cadastro."),
    element("pre", JSON.stringify(template, null, 2)));
  const form = element("form");
  const upload = field("catalogFile", "Arquivo JSON", { type: "file" });
  const fileInput = upload.querySelector("input");
  fileInput.accept = ".json,application/json";
  const actions = element("div", undefined, "catalog-import-actions");
  const status = element("p", undefined, "feedback");
  status.setAttribute("role", "status");
  const results = element("div");
  const preview = element("button", "Validar arquivo", "secondary");
  preview.type = "submit";
  let pending = null;
  const apply = button("Importar cadastros", async () => {
    if (!pending) return;
    apply.disabled = true;
    preview.disabled = true;
    fileInput.disabled = true;
    try {
      const result = await api("/api/catalog/imports", pending.payload, pending.key);
      const receipt = result.imported;
      pending = null;
      if (!section.isConnected) return;
      const version = ++state.selectionVersion;
      await loadCatalog(version);
      if (version !== state.selectionVersion) return;
      renderCatalog(select("alternate-view"));
      select("alternate-title").focus();
      feedback(`${receipt.total} cadastros importados${receipt.batchId ? ` · lote ${receipt.batchId.slice(0, 8).toUpperCase()}` : ""}.`);
    } catch (error) {
      if (section.isConnected) status.textContent = error.message;
    } finally {
      apply.disabled = !pending;
      preview.disabled = false;
      fileInput.disabled = false;
    }
  }, "primary");
  apply.disabled = true;
  fileInput.addEventListener("change", () => {
    pending = null;
    apply.disabled = true;
    status.textContent = "";
    results.replaceChildren();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    pending = null;
    apply.disabled = true;
    preview.disabled = true;
    fileInput.disabled = true;
    results.replaceChildren();
    status.textContent = "Validando o arquivo…";
    try {
      const file = fileInput.files[0];
      if (!file?.size || file.size > 64 * 1024) throw new Error("Escolha um arquivo JSON de até 64 KiB.");
      let payload;
      try { payload = JSON.parse(await file.text()); }
      catch { throw new Error("O arquivo precisa conter JSON válido."); }
      const response = await api("/api/catalog/imports/preview", payload);
      const report = response.preview ?? response;
      if (!section.isConnected) return;
      if (report.ready) pending = { payload, key: crypto.randomUUID() };
      status.textContent = report.ready ? `${report.total} registros prontos para importar.` : "Corrija as linhas indicadas e valide o arquivo novamente.";
      results.replaceChildren(makeTable(["Cadastro", "Linha", "Chave", "Validação"], report.rows.map((row) => [
        catalogTypes[row.collection]?.label ?? row.collection, row.row, row.key ?? "—", row.issues.map((issue) => issue.message).join(" · ") || "Pronto",
      ])));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      apply.disabled = !pending;
      preview.disabled = false;
      fileInput.disabled = false;
    }
  });
  actions.append(preview, apply);
  form.append(upload, actions, status, results);
  section.append(element("h3", "Importar cadastros"), format, form);
  return section;
}

async function openSale(id) {
  const version = ++state.selectionVersion;
  try {
    const { order } = await api(`/api/sales/${encodeURIComponent(id)}`);
    if (version !== state.selectionVersion || state.view !== "vendas") return;
    state.selectedSale = order;
    renderSale(true);
  } catch (error) {
    if (version === state.selectionVersion) feedback(error.message, true);
  }
}

function renderInvoiceLedgerReview(path) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar lançamentos", "secondary");
  submit.type = "submit";
  const labels = { MATCHED: "Correspondente", MISSING: "Ausente no razão", EXTRA: "Sem correspondência no diário", MISMATCH: "Divergente" };
  const kinds = { INVOICE: "Fatura", COLLECTION: "Recebimento", RETURN: "Devolução", REFUND: "Reembolso" };
  const mismatchLabels = { period: "Competência", occurredAt: "Data e hora", currency: "Moeda",
    sourceType: "Tipo de origem", sourceReference: "Referência de origem", reversalOf: "Vínculo de estorno", lines: "Partidas" };
  form.append(field("entryStatus", "Situação no razão", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("kind", "Tipo de registro", { optional: true, choices: [["", "Todos"], ...Object.entries(kinds)] }),
    field("period", "Competência contábil", { optional: true, type: "month" }),
    field("account", "Código completo da conta contábil", { optional: true, maxLength: 120 }),
    field("occurredFrom", "Data inicial da ocorrência em UTC", { optional: true, type: "date" }),
    field("occurredTo", "Data final da ocorrência em UTC", { optional: true, type: "date" }),
    field("currency", "Moeda para a faixa de débito", { optional: true, maxLength: 3, placeholder: "BRL" }),
    field("minDebitMinor", "Débito total mínimo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
    field("maxDebitMinor", "Débito total máximo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
    field("evidenceSide", "Origem para os filtros de competência, conta, data e valor", { optional: true, choices:
      [["", "Qualquer lado"], ["EXPECTED", "Diário esperado"], ["LEDGER", "Razão"]] }),
    field("mismatchField", "Campo divergente", { optional: true, choices: [["", "Todos"], ...Object.entries(mismatchLabels)] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Conferir partidas no razão"), form, output);
  function selection() {
    const query = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (query.has("currency")) query.set("currency", query.get("currency").toUpperCase());
    query.set("limit", "50");
    query.set("detail", "1");
    query.set("kindBreakdown", "1");
    query.set("lineDetail", "1");
    return query;
  }
  async function load(query = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando o razão…";
    try {
      const { status, entries, summary, kindSummary, unmappedOrigins, filteredCount, nextCursor } = await api(`${path}?${query}`);
      const download = element("a", "Baixar conferência contábil em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.replaceChildren(element("p", status === "MATCHED" ? "As partidas conferem com o razão." : "A fatura tem pendências contábeis."),
        makeTable(["Correspondentes", "Ausentes", "Excedentes", "Divergentes"], [[summary.matched, summary.missing, summary.extra, summary.mismatched]]));
      output.append(makeTable(["Tipo de registro", "Correspondentes", "Ausentes no razão", "Excedentes", "Divergentes", "Origens sem diário"],
        kindSummary.map(row => [kinds[row.kind], row.matched, row.missing, row.extra, row.mismatched, row.unmapped])));
      output.append(element("p", `${filteredCount} lançamento(s) no recorte.`));
      if (entries.length) {
        output.append(makeTable(["Registro", "Diário", "Razão", "Competência", "Situação", "Campos divergentes", "Partidas"], entries.map(entry => {
          const lines = element("details");
          lines.append(element("summary", "Ver partidas"));
          if (entry.lineDifferences?.length) {
            const changedFields = { account: "Conta", debitMinor: "Débito", creditMinor: "Crédito" };
            const amount = (line, source) => line ? `${line.account} · ${accountingMoney(line.debitMinor, source.currency)} / ${accountingMoney(line.creditMinor, source.currency)}` : "—";
            lines.append(makeTable(["Linha", "Diferença", "Diário (conta, débito / crédito)", "Razão (conta, débito / crédito)"],
              entry.lineDifferences.map(row => [row.number, row.fields?.map(key => changedFields[key]).join(" · ") ?? labels[row.status],
                amount(row.expected, entry.expected), amount(row.ledger, entry.ledger)])));
          }
          for (const [label, source] of [["Diário", entry.expected], ["Razão", entry.ledger]]) {
            if (!source) continue;
            lines.append(element("p", `${label} · ${source.period} · ${source.currency} · ${activityDate(source.occurredAt)}`),
              element("p", `${source.sourceType} · ${source.sourceReference}${source.reversalOf ? ` · Estorno de ${source.reversalOf}` : ""}`));
            if (source.lines.length) lines.append(makeTable(["Linha", "Conta", "Débito", "Crédito"],
              source.lines.map(line => [line.number, line.account, accountingMoney(line.debitMinor, source.currency),
                accountingMoney(line.creditMinor, source.currency)])));
          }
          return [entry.reference, entry.sourceEntryId, entry.ledgerEntryId ?? "—", entry.ledger?.period ?? entry.expected?.period ?? "—",
            labels[entry.status], entry.mismatchFields.map(key => mismatchLabels[key] ?? key).join(" · ") || "—", lines];
        })));
      }
      if (unmappedOrigins.length) {
        output.append(element("p", "Registros da fatura sem vínculo com o diário."),
          makeTable(["Tipo", "Referência"], unmappedOrigins.map(origin => [origin.kind, origin.reference])));
      }
      output.append(download);
      if (query.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(query);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(query);
        next.set("cursor", nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => { if (details.open) void load(); });
  return details;
}

function renderInvoiceBankCoverage(path) {
  const panel = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const kinds = { RECEIPT: "Recebimento", REFUND: "Reembolso" };
  const statuses = { MATCHED: "Conferido", UNMATCHED: "Pendente de conciliação", DIVERGENT: "Divergente" };
  const issues = { STATEMENT_MISSING: "Lançamento ausente na filial", LINK_MISMATCH: "Vínculo divergente",
    AMOUNT_MISMATCH: "Valor divergente", CURRENCY_MISMATCH: "Moeda divergente", DIRECTION_MISMATCH: "Direção divergente" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar extrato", "secondary");
  submit.type = "submit";
  form.append(field("recordStatus", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("kind", "Tipo de registro", { optional: true, choices: [["", "Todos"], ...Object.entries(kinds)] }),
    field("issue", "Causa da divergência", { optional: true, choices: [["", "Todas"], ...Object.entries(issues)] }),
    field("recordId", "ID do recebimento ou reembolso", { optional: true, maxLength: 80 }),
    field("statementEntryId", "UUID do lançamento no extrato", { optional: true, maxLength: 36 }),
    field("statementAccountCode", "Código da conta de extrato", { optional: true, maxLength: 32 }),
    field("postedFrom", "Lançamento inicial no extrato", { optional: true, type: "date" }),
    field("postedTo", "Lançamento final no extrato", { optional: true, type: "date" }),
    field("occurredFrom", "Ocorrência do documento a partir de (UTC)", { optional: true, type: "date" }),
    field("occurredTo", "Ocorrência do documento até (UTC)", { optional: true, type: "date" }),
    field("minAmountMinor", "Valor mínimo do documento em unidades mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }),
    field("maxAmountMinor", "Valor máximo do documento em unidades mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }), submit);
  panel.append(element("summary", "Conferir recebimentos e reembolsos no extrato"), form, output);
  function selection() {
    const query = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    const statementAccount = query.get("statementAccountCode")?.trim();
    if (statementAccount) query.set("statementAccountCode", statementAccount.toUpperCase());
    else query.delete("statementAccountCode");
    query.set("limit", "50");
    if (query.size) query.set("filteredSummary", "1");
    return query;
  }
  async function load(query = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Conferindo registros no extrato…";
    try {
      const { currency, summary, filteredSummary, records, filteredCount, issueSummary, nextCursor } = await api(`${path}?${query}`);
      const download = element("a", "Baixar conferência bancária em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.replaceChildren(element("p", `${filteredCount} registro(s) no recorte.`));
      if (summary.length) output.append(element("p", "Totais da fatura"), makeTable(["Tipo", "Situação", "Registros", "Valor"],
        summary.map(row => [kinds[row.kind], statuses[row.status], row.count, accountingMoney(row.amountMinor, currency)])));
      if (filteredSummary?.length) {
        output.append(element("p", "Totais do recorte"), makeTable(["Tipo", "Situação", "Registros", "Valor"],
          filteredSummary.map(row => [kinds[row.kind], statuses[row.status], row.count, accountingMoney(row.amountMinor, currency)])));
      }
      const foundIssues = issueSummary.filter(row => row.count > 0);
      if (foundIssues.length) output.append(makeTable(["Causa na fatura", "Registros"], foundIssues.map(row => [issues[row.issue], row.count])));
      const showOccurrence = query.has("occurredFrom") || query.has("occurredTo");
      if (records.length) output.append(makeTable(["Tipo", "Registro", ...(showOccurrence ? ["Ocorrência (UTC)"] : []),
        "Valor", "Situação", "Lançamento no extrato", "Diferenças"],
        records.map(row => {
          const evidence = element("div");
          if (row.statement) {
            const statement = row.statement;
            const direction = statement.direction === "CREDIT" ? "Crédito" : "Débito";
            evidence.append(element("p", `${direction} · ${accountingMoney(statement.amountMinor, statement.currency)} · ${statement.postedOn}`),
              element("p", `Extrato consultado · ${statement.id}`));
            if (statement.accountCode) evidence.append(element("p", `Conta do extrato · ${statement.accountCode}`));
          }
          if (row.statementEntryId !== row.linkedStatementId) {
            evidence.append(element("p", `Vínculo no documento · ${row.statementEntryId ?? "—"}`),
              element("p", `Vínculo no extrato · ${row.linkedStatementId ?? "—"}`));
          }
          return [kinds[row.kind], row.id, ...(showOccurrence ? [row.occurredOn] : []), accountingMoney(row.amountMinor, currency), statuses[row.status],
            evidence.childElementCount ? evidence : "—", row.issues.map(code => issues[code]).join(", ") || "—"];
        })));
      else output.append(element("p", "Nenhum recebimento ou reembolso neste recorte."));
      output.append(download);
      if (query.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(query);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(query);
        next.set("cursor", nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });
  return panel;
}

function renderInvoiceRefundReadiness(path) {
  const panel = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  panel.append(element("summary", "Conferir saldo para reembolso"), output);
  const url = `${path}/export?refundReadiness=1`;
  const labels = { SALES_REFUND_ACCESS_DENIED: "O registro exige o perfil de Tesouraria",
    SALES_REFUND_RETURN_EXHAUSTED: "Crédito da devolução esgotado", SALES_REFUND_INVOICE_EXHAUSTED: "Saldo da fatura esgotado",
    SALES_REFUND_INVOICE_BALANCE_UNKNOWN: "Saldo da fatura indisponível" };
  let loading = false;
  panel.addEventListener("toggle", async () => {
    if (!panel.open || loading) return;
    loading = true;
    output.textContent = "Conferindo o saldo para reembolso…";
    try {
      const { currency, refundReadiness } = await api(url);
      const amount = value => value === null ? "—" : accountingMoney(value, currency);
      output.replaceChildren(element("p", `Saldo da fatura para reembolso · ${amount(refundReadiness.invoiceRefundableMinor)}`));
      if (refundReadiness.returns.length) {
        output.append(makeTable(["Devolução", "Já reembolsado", "Crédito remanescente", "Limite para esta devolução", "Registro"],
          refundReadiness.returns.map(row => [row.returnId, amount(row.refundedMinor), amount(row.remainingCreditMinor),
            amount(row.limitMinor), row.allowed ? "Disponível" : labels[row.blocker] ?? row.blocker])),
        element("p", "Cada limite considera o saldo atual da fatura. Um reembolso reduz o saldo disponível para as demais devoluções."));
      } else output.append(element("p", "Nenhuma devolução registrada nesta fatura."));
      const download = element("a", "Baixar conferência em JSON", "secondary");
      download.href = url;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}

function renderSale(focus = false) {
  const detail = select("detail");
  const order = state.selectedSale;
  detail.hidden = !order;
  if (!order) return;
  const heading = element("div", undefined, "panel-head");
  const title = element("h2", `Venda ${purchaseNumber(order)} · ${order.customer}`);
  title.id = "detail-title";
  title.tabIndex = -1;
  heading.append(title, element("span", statusText(order.status), "status"));
  const body = element("div", undefined, "detail-body");
  const records = element("section");
  records.append(element("h3", "Itens"), makeTable(["SKU", "Quantidade", "Valor unitário"],
    order.items.map((item) => [item.sku, item.quantity, money(item.unitPriceMinor)])));
  for (const [key, label] of [["allocations", "Reservas"], ["shipments", "Expedições"], ["invoices", "Faturas comerciais"],
    ["receipts", "Recebimentos"], ["returns", "Devoluções"], ["refunds", "Reembolsos"]]) {
    if (!order[key].length) continue;
    const columns = ["Registro", "Data", "Valor", "Situação"];
    const canDownload = ["invoices", "receipts", "refunds"].includes(key);
    if (canDownload) columns.push("Evidência");
    const rows = order[key].map(record => {
      const row = [record.id, activityDate(record.occurredAt), record.totalMinor !== undefined || record.amountMinor !== undefined ?
        accountingMoney(record.totalMinor ?? record.amountMinor, order.currency) : "—",
      record.reconciliation ? "Conciliado" : statusText(record.status)];
      if (canDownload) {
        const dossier = element("a", `Baixar dossiê de ${record.id} em JSON`, "secondary");
        const documentPath = key === "invoices" ? "invoices" : `settlements/${key}`;
        const path = `/api/sales/${encodeURIComponent(order.id)}/${documentPath}/${encodeURIComponent(record.id)}`;
        dossier.href = `${path}/export`;
        if (key === "invoices" && ["treasury", "controller", "accounting_manager"].includes(state.actor.role)) {
          const controls = element("div");
          controls.append(dossier, renderInvoiceBankCoverage(`${path}/bank-coverage`), renderInvoiceRefundReadiness(path));
          if (["controller", "accounting_manager"].includes(state.actor.role)) controls.append(renderInvoiceLedgerReview(`${path}/ledger`));
          row.push(controls);
        } else row.push(dossier);
      }
      return row;
    });
    records.append(element("h3", label), makeTable(columns, rows));
  }
  if (order.releases?.length) {
    records.append(element("h3", "Liberações de reserva"),
      makeTable(["Registro", "Data", "Reserva", "SKU", "Posição", "Quantidade", "Justificativa"],
        order.releases.flatMap((release) => release.items.map((item) => [
          release.id, activityDate(release.occurredAt), item.allocationId, item.sku, item.positionId, item.quantity, release.reason,
        ]))));
  }
  const lotMovements = [["allocations", "Reserva"], ["shipments", "Expedição"], ["releases", "Liberação"], ["returns", "Devolução"]]
    .flatMap(([key, label]) => (order[key] ?? []).flatMap(record => record.items.filter(item => item.lotCode)
      .map(item => [label, record.id, item.sku, item.lotCode, item.quantity, record.lotInspectionReference ?? "—"])));
  if (lotMovements.length) records.append(element("h3", "Movimentos por lote"),
    makeTable(["Movimento", "Registro", "SKU", "Lote", "Quantidade", "Conferência física"], lotMovements));
  const reconciliationHistory = [...order.receipts, ...order.refunds].flatMap(record => record.reconciliationHistory ?? []);
  if (reconciliationHistory.length) records.append(element("h3", "Histórico de desconciliações"),
    makeTable(["Registro", "Linha de extrato", "Conciliado em", "Desconciliado em", "Responsável", "Justificativa"],
      reconciliationHistory.map(match => [match.receiptId ?? match.refundId, match.statementEntryId, activityDate(match.matchedAt), activityDate(match.unmatchedAt),
        state.personas.find(person => person.id === match.unmatchedBy)?.name ?? match.unmatchedBy, match.unmatchReason])));
  if (order.cancellation) records.append(element("p", `Motivo do cancelamento: ${order.cancellation.reason}`));
  const timeline = renderTimeline(order, salesLabels);
  const download = element("a", "Baixar histórico da venda em JSON", "secondary");
  download.href = `/api/sales/${encodeURIComponent(order.id)}/timeline/export`;
  timeline.append(download);
  body.append(records, timeline);
  if (order.shipments.length && ["warehouse", "sales", "sales_manager", "controller", "transport_dispatcher", "billing"].includes(state.actor.role)) {
    body.append(renderShipmentBillingCoverage(order, { api, element, field, makeTable }));
  }
  if (["warehouse", "sales", "sales_manager", "controller", "transport_dispatcher"].includes(state.actor.role)) {
    const options = { actor: state.actor, api, element, field, button, makeTable, openOperationalForm, activityDate };
    body.append(renderDispatchPacking(order, saleLines(order, "ship"), options));
    if (order.shipments.length) body.append(renderShipmentPackaging(order, options));
  }
  const actions = element("div", undefined, "actions");
  actions.append(...saleActions(order).map((action) => button(salesLabels[action], () => openCommand(action, order, true))));
  actions.hidden = !actions.children.length;
  detail.replaceChildren(heading, body, actions);
  if (focus) title.focus();
}

function statusText(status) {
  return statusLabels[status] ?? status ?? "—";
}

function supplierName(purchase) {
  return typeof purchase.supplier === "string" ? purchase.supplier : purchase.supplier?.name ?? "—";
}

function purchaseNumber(purchase) {
  return purchase.number ?? purchase.id.slice(0, 8).toUpperCase();
}

function total(purchase) {
  return purchase.totalMinor ?? purchase.items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0);
}

function summary() {
  const cards = [
    ["Pedidos na filial", state.purchases.length],
    ["Aguardando aprovação", state.purchases.filter(({ status }) => status === "SUBMITTED").length],
    ["Valor dos pedidos ativos", money(state.purchases.filter(({ status }) => status !== "CANCELLED").reduce((sum, item) => sum + total(item), 0))],
  ];
  select("summary").replaceChildren(...cards.map(([label, value]) => {
    const card = element("div", undefined, "metric");
    card.append(element("span", label), element("strong", value));
    return card;
  }));
  select("summary").hidden = state.loading;
}

function renderList() {
  const query = select("search").value.trim().toLocaleLowerCase("pt-BR");
  const filtered = state.purchases.filter((purchase) => [purchaseNumber(purchase), supplierName(purchase)]
    .some((value) => String(value).toLocaleLowerCase("pt-BR").includes(query)));

  const rows = filtered.map((purchase) => {
    const open = button(purchaseNumber(purchase), () => openPurchase(purchase.id), "table-button");
    if (state.selected?.id === purchase.id) open.setAttribute("aria-current", "true");
    const row = element("tr");
    const identifier = element("th");
    identifier.scope = "row";
    identifier.append(open);
    const status = element("td");
    status.append(element("span", statusText(purchase.status), "status"));
    row.append(identifier, element("td", supplierName(purchase)),
      element("td", purchase.branchName ?? purchase.branchId), status, element("td", money(total(purchase)), "numeric"));
    return row;
  });

  const empty = select("empty");
  empty.hidden = rows.length > 0;
  empty.textContent = state.loading ? "Carregando pedidos…" :
    query ? "Nenhum pedido corresponde à busca." : "Nenhum pedido disponível neste perfil.";
  select("purchase-rows").replaceChildren(...rows);
}

function activityDate(value) {
  const date = new Date(value);
  return Number.isNaN(+date) ? "" : dateTime.format(date);
}

function renderTimeline(purchase, labels = actionLabels, purchaseExportPath) {
  const section = element("section");
  section.append(element("h3", "Histórico"));
  const entries = purchase.timeline ?? [];
  const download = purchaseExportPath && element("a", "Baixar histórico da compra em JSON", "secondary");
  if (download) download.href = purchaseExportPath;
  if (!entries.length) {
    section.append(element("p", "O pedido ainda não registrou eventos."));
    if (download) section.append(download);
    return section;
  }
  const timeline = element("ol", undefined, "timeline");
  const utcDate = download && new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" });
  const events = [...entries].reverse().map((entry) => {
    const event = element("li");
    const name = entry.actorName ?? entry.actorId ?? entry.actor?.name;
    const label = entry.targetType === "REFUND" ? (entry.action === "reconcile" ? "Conciliar reembolso" : "Desconciliar reembolso")
      : labels[entry.action] ?? entry.action ?? entry.type;
    const date = typeof entry.occurredAt === "string" ? new Date(entry.occurredAt) : null;
    const recorded = date && Number.isFinite(date.valueOf());
    const displayedAt = utcDate ? (recorded ? `${utcDate.format(date)} UTC` : "") : activityDate(entry.occurredAt);
    event.append(element("strong", label),
      element("small", [displayedAt, name, entry.targetId].filter(Boolean).join(" · ")));
    if (entry.reviewedPurchase) {
      const { revision, supplier, currency, totalMinor } = entry.reviewedPurchase;
      event.append(element("small", `Revisão ${revision} · ${supplier} · ${accountingMoney(totalMinor, currency)}`));
    }
    if (entry.reason) event.append(element("small", entry.reason));
    return { action: entry.action, day: recorded ? date.toISOString().slice(0, 10) : "", node: event };
  });
  timeline.append(...events.map(({ node }) => node));
  if (download) {
    const actions = [...new Set(entries.map(entry => entry.action))].filter(action => Object.hasOwn(labels, action));
    const control = field("timelineAction", "Tipo de evento", { optional: true,
      choices: [["", "Todos"], ...actions.map(action => [action, labels[action]])] });
    const fromControl = field("timelineFrom", "Data inicial (UTC)", { optional: true, type: "date" });
    const toControl = field("timelineTo", "Data final (UTC)", { optional: true, type: "date" });
    const select = control.querySelector("select");
    const fromInput = fromControl.querySelector("input");
    const toInput = toControl.querySelector("input");
    const feedback = element("p");
    feedback.setAttribute("role", "status");
    function filterEvents() {
      const { value: action } = select;
      const { value: from } = fromInput;
      const { value: to } = toInput;
      download.hidden = Boolean(from && to && from > to);
      if (download.hidden) {
        feedback.textContent = "A data inicial precisa ser igual ou anterior à data final.";
        return;
      }
      let visible = 0;
      for (const event of events) {
        const matchesAction = !action || event.action === action;
        const matchesDates = (!from && !to) || (event.day && (!from || event.day >= from) && (!to || event.day <= to));
        event.node.hidden = !matchesAction || !matchesDates;
        if (!event.node.hidden) visible++;
      }
      feedback.textContent = `${visible} evento(s) no recorte.`;
      const query = new URLSearchParams(Object.entries({ action, from, to }).filter(([, value]) => value));
      download.href = query.size ? `${purchaseExportPath}?${query}` : purchaseExportPath;
    }
    for (const input of [select, fromInput, toInput]) input.addEventListener("change", filterEvents);
    const filters = element("div", undefined, "filter");
    filters.append(control, fromControl, toControl);
    section.append(filters, feedback);
  }
  section.append(timeline);
  if (download) section.append(download);
  return section;
}

function makeTable(headers, values) {
  const frame = element("div", undefined, "table-frame");
  frame.tabIndex = 0;
  frame.setAttribute("role", "region");
  frame.setAttribute("aria-label", `Tabela com rolagem horizontal. Colunas: ${headers.join(", ")}.`);
  const table = element("table");
  const head = table.createTHead();
  const header = head.insertRow();
  for (const title of headers) {
    const cell = element("th", title);
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  for (const line of values) {
    const row = body.insertRow();
    for (const value of line) {
      const cell = element("td");
      cell.append(value instanceof Node ? value : String(value));
      row.append(cell);
    }
  }
  frame.append(table);
  return frame;
}

function renderDetail(focus = false) {
  const detail = select("detail");
  const purchase = state.selected;
  detail.hidden = !purchase;
  if (!purchase) {
    detail.replaceChildren();
    return;
  }

  const heading = element("div", undefined, "panel-head");
  const title = element("h2", `Pedido ${purchaseNumber(purchase)} · ${supplierName(purchase)}`);
  title.id = "detail-title";
  title.tabIndex = -1;
  heading.append(title, element("span", statusText(purchase.status), "status"));

  const body = element("div", undefined, "detail-body");
  const records = element("section");
  if (purchase.deliveryDueDate) records.append(element("p", `Entrega prevista para ${purchase.deliveryDueDate}.`));
  records.append(element("h3", "Itens do pedido"), makeTable(["Item", "Pedido", "Recebido", "Valor unitário"], purchase.items.map((item) => [
    item.description ?? item.sku ?? item.id, item.quantity, item.receivedQuantity, money(item.unitPriceMinor),
  ])));
  appendOperationalRecords(records, purchase);
  records.append(renderPurchaseReceiptReview(purchase, { api, element, field, makeTable, activityDate, accountingMoney }));
  if (["accounts", "controller"].includes(state.actor?.role)) records.append(incomingNfeSection(purchase));
  const timeline = renderTimeline(purchase, actionLabels, `/api/purchases/${encodeURIComponent(purchase.id)}/timeline/export`);
  body.append(records, timeline);

  const actions = element("div", undefined, "actions");
  actions.append(...availableActions(purchase).map((action) =>
    button(actionLabels[action], () => openCommand(action, purchase))));
  actions.hidden = !actions.children.length;
  detail.replaceChildren(heading, body, actions);
  if (focus) title.focus();
}

const nfeLabels = {
  REVIEW_REQUIRED: "Divergências para revisão", PARTIAL_ORDER_QUANTITY: "Quantidade parcial",
  MATCHES_ORDER_FIELDS: "Campos confrontados sem divergência", EXCEEDS_ORDER: "Acima do pedido",
  BELOW_ORDER: "Abaixo do pedido", MATCHES_ORDER: "Igual ao pedido", NOT_DECLARED: "CNPJ esperado não informado",
  MATCHES_PARTNER_MASTER: "Confere com o cadastro", MATCHES_OPERATOR_DECLARATION: "Confere com o CNPJ informado",
  ZERO_QUANTITY: "Quantidade zerada", UNMAPPED_PRODUCT_CODE: "Código sem SKU correspondente",
  CURRENCY_REVIEW_REQUIRED: "Moeda requer conferência", UNIT_PRICE_MISMATCH: "Preço unitário divergente",
  PRODUCT_TOTAL_MISMATCH: "Total do produto divergente",
};

function renderIncomingNfeCoverage(purchaseId) {
  const panel = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const form = element("form", undefined, "filter");
  const refresh = element("button", "Consultar cobertura das pré-entradas", "secondary");
  refresh.type = "submit";
  form.append(field("asOf", "Data de corte (UTC)", { optional: true, type: "date" }), refresh);
  const quantity = value => value === null ? "—" : value.replace(/^(-?)(\d+)$/, (_, sign, digits) => {
    const padded = digits.padStart(5, "0");
    return `${sign}${padded.slice(0, -4)},${padded.slice(-4)}`;
  });
  const unitAmounts = units => units.map(row => `${quantity(row.quantityScaled4)} ${row.unit ?? "sem unidade"}`).join(" · ");
  const labels = { ...nfeLabels, NO_DECLARATION: "Sem declaração", UNIT_REVIEW_REQUIRED: "Unidade a conferir" };
  const receiptLabels = { ...labels, DECLARED_ABOVE_RECEIVED: "Declarado acima do recebido",
    DECLARED_BELOW_RECEIVED: "Declarado abaixo do recebido", MATCHES_RECEIVED: "Igual ao recebido",
    RECEIPT_HISTORY_INCOMPLETE: "Histórico de recebimento incompleto" };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (refresh.disabled) return;
    refresh.disabled = true;
    output.textContent = "Consultando quantidades declaradas…";
    try {
      const query = new URLSearchParams({ purchaseId });
      const asOf = new FormData(form).get("asOf");
      if (asOf) query.set("asOf", asOf);
      const endpoint = `/api/fiscal/nfe/incoming/purchase-coverage?${query}`;
      const report = await api(endpoint);
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      download.href = `${endpoint}&download=1`;
      const cutoff = report.asOf ? ` Corte de eventos até ${report.asOf} UTC, com pedido e unidades vigentes.` : "";
      output.replaceChildren(element("p", `Revisão do pedido ${report.revision ?? "indisponível"}. ${report.documentCount} pré-entrada(s), ${report.reviewRequiredCount} com divergência registrada.${cutoff}`),
        makeTable(["SKU", "Unidade cadastral vigente", "Pedido", "Declarado por unidade", "Diferença", "Conferência"],
          report.items.map(row => [row.sku, row.unit ?? "—", quantity(row.orderedScaled4), unitAmounts(row.units) || "—",
            quantity(row.differenceScaled4), labels[row.status]])),
        makeTable(["SKU", "Recebido vigente", "Recebido estornado", "Declarado menos recebido vigente", "Conferência do recebimento"],
          report.items.map(row => [row.sku, quantity(row.receipts.receivedScaled4), quantity(row.receipts.reversedScaled4),
            quantity(row.receipts.differenceScaled4), report.asOf && row.receipts.undatedScaled4 !== "0"
              ? `${receiptLabels[row.receipts.status]} (${quantity(row.receipts.undatedScaled4)} sem data suficiente)`
              : receiptLabels[row.receipts.status]])), download);
      if (report.unmapped.length) download.before(makeTable(["Código sem SKU no pedido", "Declarado por unidade"],
        report.unmapped.map(row => [row.productCode, unitAmounts(row.units)])));
    } catch (error) { output.textContent = error.message; }
    finally { refresh.disabled = false; }
  });
  panel.append(element("summary", "Cobertura das quantidades declaradas"), form, output);
  return panel;
}

const incomingNfeTestStatuses = { NO_TEST: "Sem ensaio registrado", CURRENT_PASSED: "Último ensaio vigente e aprovado",
  CURRENT_FAILED: "Último ensaio vigente e reprovado", OUTDATED: "Último ensaio desatualizado" };
const incomingNfeTestFields = { purchaseRevision: "Revisão da compra", purchaseStatus: "Situação da compra",
  status: "Prontidão", checks: "Verificações", units: "Unidades comerciais" };
const incomingNfeReadinessChecks = { TEST_ENVIRONMENT: "Ambiente de teste declarado", PURCHASE_APPROVED: "Compra aprovada",
  PURCHASE_FIELDS: "Itens conferidos com a compra", ISSUER_MASTER: "Emitente confere com o fornecedor cadastrado",
  RECIPIENT_DECLARATION: "Destinatário confere com a declaração registrada",
  COMMERCIAL_UNITS: "Unidades comerciais conferem com o cadastro", DECLARED_PROTOCOL_NUMBER: "Número do protocolo declarado" };

function incomingNfeInternalTestCoverage() {
  const details = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cobertura", "secondary");
  submit.type = "submit";
  const outcomes = { NO_TEST: "Sem ensaio", PASSED: "Aprovado", FAILED: "Reprovado" };
  const reviews = { NO_TEST: "Sem ensaio", UNREVIEWED: "Ensaio sem parecer", CONFIRMED: "Confirmado", REJECTED: "Rejeitado" };
  form.append(field("asOf", "Data de corte (UTC)", { type: "date", optional: true }),
    field("importedFrom", "Importadas a partir de (UTC)", { type: "date", optional: true }),
    field("importedTo", "Importadas até (UTC)", { type: "date", optional: true }),
    field("outcome", "Detalhar pré-entradas por resultado", { optional: true,
      choices: [["", "Todos"], ...Object.entries(outcomes)] }),
    field("reviewStatus", "Parecer do último ensaio", { choices: [["ALL", "Todos"], ...Object.entries(reviews)] }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }), submit);
  let request = 0;
  const load = async (filters = [...new FormData(form)].filter(([, value]) => value), cursor) => {
    const serial = ++request;
    const query = new URLSearchParams(filters);
    if (cursor) query.set("cursor", cursor);
    const endpoint = "/api/fiscal/nfe/incoming/internal-test-coverage";
    const path = query.size ? `${endpoint}?${query}` : endpoint;
    output.replaceChildren(element("p", "Consultando ensaios internos…"));
    try {
      const report = await api(path);
      if (!details.isConnected || serial !== request) return;
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      query.set("download", "1");
      download.href = `${endpoint}?${query}`;
      output.replaceChildren(element("p", `Pré-entradas no recorte: ${report.documentCount}.`),
        makeTable(["Último resultado registrado", "Pré-entradas"], [
          ["Sem ensaio", report.noTestCount], ["Aprovado", report.passedCount], ["Reprovado", report.failedCount],
        ]));
      const { noTest, unreviewed, confirmed, rejected } = report.reviewSummary;
      output.append(makeTable(["Parecer do último ensaio", "Pré-entradas"], [
        [reviews.NO_TEST, noTest], [reviews.UNREVIEWED, unreviewed], [reviews.CONFIRMED, confirmed], [reviews.REJECTED, rejected],
      ]));
      if (report.detail) {
        if (report.detail.filteredCount !== undefined) {
          output.append(element("p", `Pré-entradas que correspondem aos filtros: ${report.detail.filteredCount}.`));
        }
        output.append(report.detail.entries.length
          ? makeTable(["Pré-entrada", "Importação", "Último resultado", "Registro do ensaio", "Parecer", "Data do parecer"], report.detail.entries.map(row => {
            const link = element("a", row.documentId);
            link.href = `/api/fiscal/nfe/incoming/${encodeURIComponent(row.documentId)}/internal-tests/validity?detail=1&download=1`;
            link.setAttribute("aria-label", `Baixar vigência atual da pré-entrada ${row.documentId}`);
            return [link, activityDate(row.importedAt), outcomes[row.outcome], row.recordedAt ? activityDate(row.recordedAt) : "—",
              reviews[row.reviewStatus], row.reviewedAt ? activityDate(row.reviewedAt) : "—"];
          })) : element("p", "Nenhuma pré-entrada corresponde aos filtros."));
        if (cursor) output.append(button("Primeira página", () => void load(filters)));
        if (report.detail.nextCursor) output.append(button("Próxima página", () => void load(filters, report.detail.nextCursor)));
      }
      output.append(download);
    } catch (error) {
      if (details.isConnected && serial === request) output.replaceChildren(element("p", error.message, "feedback error"));
    }
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => {
    if (details.open) void load();
  });
  details.append(element("summary", "Cobertura dos ensaios internos de NF-e na filial"),
    element("p", "O resumo usa o último ensaio registrado de cada pré-entrada. Consulte a vigência na pré-entrada correspondente."), form, output);
  return details;
}

function incomingNfeInternalTestTrail() {
  const endpoint = "/api/fiscal/nfe/incoming/internal-test-trail";
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar ensaios", "secondary");
  submit.type = "submit";
  const results = { PASSED: "Aprovado", FAILED: "Reprovado" };
  const reviews = { UNREVIEWED: "Sem parecer", CONFIRMED: "Confirmado", REJECTED: "Rejeitado" };
  form.append(field("recordedFrom", "Registrados a partir de (UTC)", { type: "date", optional: true }),
    field("recordedTo", "Registrados até (UTC)", { type: "date", optional: true }),
    field("reviewedFrom", "Com parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Com parecer até (UTC)", { type: "date", optional: true }),
    field("asOf", "Reconstruir até (UTC)", { type: "date", optional: true }),
    field("outcome", "Resultado", { optional: true, choices: [["", "Todos"], ...Object.entries(results)] }),
    field("reviewStatus", "Parecer independente", { choices: [["ALL", "Todos"], ...Object.entries(reviews)] }),
    field("minPendingReviewHours", "Mínimo de horas sem parecer", { optional: true, type: "number", min: 0, max: 87600 }),
    field("maxPendingReviewHours", "Máximo de horas sem parecer", { optional: true, type: "number", min: 0, max: 87600 }), submit);
  async function load(filters, cursor) {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams(filters);
    if (cursor) query.set("cursor", cursor);
    output.textContent = "Consultando ensaios da filial…";
    try {
      const { entries, summary, reviewSummary, nextCursor, filteredPendingReviewCount, filters: selection } = await api(`${endpoint}?${query}`);
      query.set("download", "1");
      const download = element("a", "Baixar página de ensaios em JSON", "secondary");
      download.href = `${endpoint}?${query}`;
      output.replaceChildren(element("p", `${summary.passed} aprovado(s) e ${summary.failed} reprovado(s) no período.`));
      if (selection.asOf) output.append(element("p", `Ensaios e pareceres registrados até ${selection.asOf} (UTC).`));
      output.append(element("p", `${reviewSummary.unreviewed} sem parecer, ${reviewSummary.confirmed} confirmado(s) e ${reviewSummary.rejected} rejeitado(s) no período.`));
      const showWait = filteredPendingReviewCount !== undefined;
      if (showWait) output.append(element("p", `${filteredPendingReviewCount} ensaio(s) sem parecer no recorte de espera.`));
      output.append(entries.length ? makeTable(["Ensaio", "Resultado", "Parecer", "Data do parecer",
        ...(showWait ? ["Horas completas de espera"] : []), "Revisão da compra", "Registrado em", "Autor", "Evidência"],
        entries.map(row => {
          const downloadQuery = new URLSearchParams({ testId: row.id, download: "1", ...(selection.asOf ? { asOf: selection.asOf } : {}) });
          const evidence = element("a", "Baixar evidência do ensaio");
          const documentPath = `/api/fiscal/nfe/incoming/${encodeURIComponent(row.documentId)}`;
          evidence.href = `${documentPath}/internal-tests?${downloadQuery}`;
          evidence.setAttribute("aria-label", `Baixar evidência do ensaio ${row.reference} em JSON`);
          const docket = element("a", "Baixar dossiê atual");
          docket.href = `${documentPath}/homologation-dossier?detail=1&download=1`;
          docket.setAttribute("aria-label", `Baixar dossiê atual da pré-entrada ${row.documentId}`);
          const downloads = element("div", undefined, "filter");
          downloads.append(evidence, docket);
          return [row.reference, results[row.outcome], reviews[row.reviewStatus], row.reviewedAt ? activityDate(row.reviewedAt) : "—",
            ...(showWait ? [row.pendingReviewHours] : []), row.purchaseRevision ?? "—", activityDate(row.recordedAt), row.recordedBy, downloads];
        })) : element("p", "Nenhum ensaio corresponde aos filtros."), download);
      if (cursor) output.append(button("Primeira página", () => void load(filters)));
      if (nextCursor) output.append(button("Próxima página", () => void load(filters, nextCursor)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load([...new FormData(form)].filter(([, value]) => value));
  });
  details.append(element("summary", "Trilha de ensaios internos por filial"), form, output);
  return details;
}

function incomingNfeInternalTestValidityPage() {
  const endpoint = "/api/fiscal/nfe/incoming/internal-test-validity";
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar vigência", "secondary");
  submit.type = "submit";
  const actionLabels = { FIX_READINESS: "Corrigir verificações pendentes", RUN_TEST: "Executar ensaio interno",
    RETEST: "Repetir ensaio interno", REQUEST_REVIEW: "Obter parecer independente", INTERNAL_REVIEW_CONFIRMED: "Parecer interno confirmado" };
  form.append(field("purchaseId", "ID do pedido", { maxLength: 36, optional: true }),
    field("from", "Importadas a partir de (UTC)", { type: "date", optional: true }),
    field("to", "Importadas até (UTC)", { type: "date", optional: true }), submit);
  async function load(filters, cursor) {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams(filters);
    query.set("triage", "1");
    if (cursor) query.set("cursor", cursor);
    output.textContent = "Conferindo a vigência dos ensaios…";
    try {
      const { entries, pageSummary, pageActions, blockersByCheck, filteredCount, nextCursor } = await api(`${endpoint}?${query}`);
      const download = element("a", "Baixar vigência desta página em JSON", "secondary");
      query.set("download", "1");
      download.href = `${endpoint}?${query}`;
      output.replaceChildren(element("p", `${filteredCount} pré-entrada(s) no recorte.`));
      if (entries.length) {
        output.append(makeTable(["Vigência", "Pré-entradas nesta página"],
          Object.entries(incomingNfeTestStatuses).map(([code, label]) => [label, pageSummary[code]])),
        makeTable(["Ação interna", "Pré-entradas nesta página"],
          Object.entries(pageActions).filter(([, count]) => count).map(([code, count]) => [actionLabels[code], count])),
        makeTable(["Pré-entrada", "Importação", "Vigência", "Ação interna", "Verificações pendentes", "Campos alterados"], entries.map(row => {
          const link = element("a", row.documentId);
          link.href = `/api/fiscal/nfe/incoming/${encodeURIComponent(row.documentId)}/internal-tests/validity?detail=1&download=1`;
          link.setAttribute("aria-label", `Baixar vigência da pré-entrada ${row.documentId}`);
          return [link, activityDate(row.importedAt), incomingNfeTestStatuses[row.status],
            actionLabels[row.nextAction],
            row.blockers.map(code => incomingNfeReadinessChecks[code]).join(", ") || "—",
            row.changedFields.map(field => incomingNfeTestFields[field]).join(", ") || "—"];
        })));
        if (Object.keys(blockersByCheck).length) {
          output.append(makeTable(["Verificação pendente", "Pré-entradas nesta página"],
            Object.entries(blockersByCheck).map(([code, count]) => [incomingNfeReadinessChecks[code], count])));
        }
      }
      output.append(download);
      if (cursor) output.append(button("Primeira página", () => void load(filters)));
      if (nextCursor) output.append(button("Próxima página", () => void load(filters, nextCursor)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
  });
  details.append(element("summary", "Vigência atual dos ensaios por filial"), form, output);
  return details;
}

function incomingNfeSection(purchase) {
  const section = element("details");
  section.id = "incoming-nfe";
  const documents = element("div");
  documents.setAttribute("aria-live", "polite");
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar pré-entradas", "secondary");
  submit.type = "submit";
  filters.append(field("comparisonStatus", "Situação da conferência", {
    optional: true, choices: [["", "Todas"], ...["REVIEW_REQUIRED", "PARTIAL_ORDER_QUANTITY", "MATCHES_ORDER_FIELDS"].map(status => [status, nfeLabels[status]])],
  }), field("issue", "Divergência registrada", { optional: true, choices: [
    ["", "Todas"], ["ZERO_QUANTITY", "Quantidade zero"], ["UNMAPPED_PRODUCT_CODE", "Produto sem vínculo com o pedido"],
    ["CURRENCY_REVIEW_REQUIRED", "Moeda a conferir"], ["UNIT_PRICE_MISMATCH", "Preço unitário divergente"],
    ["PRODUCT_TOTAL_MISMATCH", "Total do produto divergente"], ["EXCEEDS_ORDER", "Quantidade acima do pedido"],
  ] }), field("productCode", "Código exato do produto no XML", { optional: true, maxLength: 60 }),
  field("from", "Data inicial da importação (UTC)", { type: "date", optional: true }),
  field("to", "Data final da importação (UTC)", { type: "date", optional: true }), submit);
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
    void loadIncomingNfe(section, documents, purchase.id, query);
  });
  section.append(element("summary", "Pré-entrada de NF-e"),
    element("p", "Vincule um XML de homologação para comparar os dados declarados com o pedido. O registro não valida a NF-e nem movimenta estoque ou financeiro."),
    button("Vincular XML de NF-e", () => openNfeCommand(purchase)), renderIncomingNfeCoverage(purchase.id), filters, documents);
  section.addEventListener("toggle", () => {
    if (section.open) void loadIncomingNfe(section, documents, purchase.id);
  });
  return section;
}

async function loadIncomingNfe(section, container, purchaseId, params = new URLSearchParams(section.dataset.nfeFilters)) {
  const request = String(Number(section.dataset.nfeRequest ?? 0) + 1);
  section.dataset.nfeRequest = request;
  const query = new URLSearchParams(params);
  query.set("purchaseId", purchaseId);
  query.set("limit", "50");
  query.set("issueSummary", "1");
  container.replaceChildren(element("p", "Carregando pré-entradas…"));
  try {
    const { documents, filteredCount, nextCursor, issueCounts } = await api(`/api/fiscal/nfe/incoming?${query}`);
    if (!section.isConnected || section.dataset.nfeRequest !== request) return;
    section.dataset.nfeFilters = params.toString();
    const download = element("a", "Baixar registro de pré-entradas em JSON", "secondary");
    download.href = `/api/fiscal/nfe/incoming/export?${query}`;
    const navigation = element("div", undefined, "filter");
    navigation.append(download);
    if (params.has("cursor")) navigation.append(button("Primeira página", () => {
      const first = new URLSearchParams(params);
      first.delete("cursor");
      void loadIncomingNfe(section, container, purchaseId, first);
    }));
    if (nextCursor) navigation.append(button("Próxima página", () => {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      void loadIncomingNfe(section, container, purchaseId, next);
    }));
    const foundIssues = Object.entries(issueCounts).filter(([, count]) => count !== "0");
    container.replaceChildren(element("p", `${filteredCount} pré-entrada(s) no recorte.`),
      ...(foundIssues.length ? [makeTable(["Divergência registrada", "Pré-entradas no recorte"],
        foundIssues.map(([code, count]) => [nfeLabels[code] ?? code, count]))] : []),
      ...(documents.length ? documents.map(renderIncomingNfe) : [element("p", "Nenhuma pré-entrada neste recorte.")]), navigation);
  } catch (error) {
    if (section.isConnected && section.dataset.nfeRequest === request) container.replaceChildren(element("p", error.message, "feedback error"));
  }
}

function renderIncomingNfe(document) {
  const { preview, comparison, provenance } = document;
  const result = element("details");
  result.append(element("summary", `NF-e ${preview.number} · ${nfeLabels[comparison.status] ?? comparison.status}`));
  const description = element("dl");
  for (const [label, value] of [
    ["Verificação", "Não verificada"], ["Chave de acesso", document.accessKey], ["Protocolo declarado", preview.protocol.number],
    ["Emitente", `${preview.issuer.name} · ${preview.issuer.identifier.value} · ${nfeLabels[comparison.issuer.status]}`],
    ["Destinatário", `${preview.recipient.name} · ${preview.recipient.identifier.value} · ${nfeLabels[comparison.recipient.status]}`],
    ["Importada em", activityDate(provenance.importedAt)],
    ["Valor declarado em produtos", accountingMoney(comparison.details.declaredProductTotalMinor, "BRL")],
  ]) {
    description.append(element("dt", label), element("dd", value));
  }
  result.append(description);
  const quantities = (value) => {
    const amount = BigInt(value);
    return `${amount / 10000n},${String(amount % 10000n).padStart(4, "0")}`;
  };
  if (comparison.quantities.length) result.append(makeTable(["SKU", "Quantidade declarada", "Quantidade pedida", "Conferência"],
    comparison.quantities.map((row) => [row.sku, quantities(row.declaredScaled4), quantities(row.orderedScaled4), nfeLabels[row.status]])));
  const issues = comparison.lines.filter((line) => line.issues.length);
  if (issues.length) result.append(makeTable(["Item da NF-e", "Código", "Divergências"],
    issues.map((line) => [line.number, line.productCode, line.issues.map((issue) => nfeLabels[issue] ?? issue).join(" · ")])));
  const download = element("a", "Baixar dossiê da pré-entrada em JSON", "secondary");
  download.href = `/api/fiscal/nfe/incoming/${encodeURIComponent(document.id)}/export`;
  const review = element("details");
  const reviewOutput = element("div");
  reviewOutput.setAttribute("aria-live", "polite");
  review.append(element("summary", "Conferir com a compra atual"), reviewOutput);
  const endpoint = `/api/fiscal/nfe/incoming/${encodeURIComponent(document.id)}/comparison`;
  const issuerLabels = { ...nfeLabels, NFE_FOREIGN_SUPPLIER: "Fornecedor atual fora do piloto brasileiro",
    INVALID_PARTNER_CNPJ: "Identificação do fornecedor atual inconsistente", INVALID_EXPECTED_CNPJ: "Declaração anterior inconsistente",
    NFE_PARTY_MISMATCH: "Emitente diverge do fornecedor atual", NFE_PARTNER_DECLARATION_CONFLICT: "Declaração anterior diverge do fornecedor atual" };
  review.addEventListener("toggle", async () => {
    if (!review.open || review.dataset.loading) return;
    review.dataset.loading = "true";
    reviewOutput.textContent = "Conferindo a compra atual…";
    try {
      const report = await api(endpoint);
      const comparisonDownload = element("a", "Baixar comparação em JSON", "secondary");
      comparisonDownload.href = `${endpoint}?download=1`;
      if (!report.current) {
        reviewOutput.replaceChildren(element("p", "Compra indisponível nesta filial."), comparisonDownload);
        return;
      }
      const { recorded, current } = report;
      const money = amount => amount == null ? "—" : accountingMoney(amount, "BRL");
      const issueText = codes => codes.map(code => nfeLabels[code] ?? code).join(" · ") || "—";
      reviewOutput.replaceChildren(makeTable(["Campo", "Na importação", "Atual"], [
        ["Revisão da compra", recorded.revision ?? "—", current.revision ?? "—"],
        ["Conferência", nfeLabels[recorded.status], nfeLabels[current.status]],
        ["Emitente", issuerLabels[recorded.issuerStatus] ?? "—", issuerLabels[current.issuerStatus]],
      ]), makeTable(["Item", "Código", "Quantidade no XML", "Preço unitário no XML (BRL)", "Unitário da compra",
        "Total no XML", "Total esperado", "Pendências na importação", "Pendências atuais"],
      report.lines.map(line => [line.number, line.productCode, line.declaredQuantity, line.declaredUnitPrice, money(line.orderUnitMinor),
        money(line.declaredLineMinor), money(line.expectedLineMinor), issueText(line.recordedIssues), issueText(line.issues)])),
      makeTable(["SKU", "Quantidade declarada", "Quantidade pedida atualmente", "Conferência"],
        report.quantities.map(row => [row.sku, quantities(row.declaredScaled4), quantities(row.orderedScaled4), nfeLabels[row.status]])),
      comparisonDownload);
    } catch (error) { reviewOutput.textContent = error.message; }
    finally { delete review.dataset.loading; }
  });
  result.append(download, review, incomingNfeHomologationReadiness(document.id));
  return result;
}

const incomingNfeUnitStates = { UNMAPPED_PRODUCT_CODE: "Código sem SKU no pedido", PRODUCT_UNAVAILABLE: "SKU sem cadastro",
  PRODUCT_INACTIVE: "SKU inativo", UNIT_MISMATCH: "Unidade divergente", MATCHES_CATALOG: "Unidade correspondente" };

function incomingNfeHomologationReadiness(id) {
  const details = element("details");
  const output = element("div");
  const endpoint = `/api/fiscal/nfe/incoming/${encodeURIComponent(id)}/homologation-readiness`;
  const dossierPath = `/api/fiscal/nfe/incoming/${encodeURIComponent(id)}/homologation-dossier`;
  const internalTestsPath = `/api/fiscal/nfe/incoming/${encodeURIComponent(id)}/internal-tests`;
  const handoffAction = { FIX_READINESS: "Resolver verificações pendentes", RUN_TEST: "Registrar o primeiro ensaio",
    RETEST: "Repetir o ensaio", REQUEST_REVIEW: "Solicitar parecer independente",
    INTERNAL_REVIEW_CONFIRMED: "Encaminhar para validação externa" };
  const externalEvidenceLabels = { PILOT_ESTABLISHMENT_AND_ACCESS: "Estabelecimento e acesso da empresa-piloto",
    OFFICIAL_DOCUMENT_VALIDATION: "Validação do documento em ambiente oficial", ORIGINAL_DOCUMENT_CUSTODY: "Guarda do documento original" };
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Prontidão para ensaio da pré-entrada"), output);
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loading) return;
    details.dataset.loading = "true";
    output.textContent = "Conferindo evidências do ensaio…";
    try {
      const { internalTest: { current: report }, handoff } = await api(`${dossierPath}?handoff=1`);
      const download = element("a", "Baixar prontidão em JSON", "secondary");
      download.href = `${endpoint}?download=1`;
      const dossier = element("a", "Baixar dossiê do ensaio em JSON", "secondary");
      dossier.href = `${dossierPath}?detail=1&handoff=1&download=1`;
      output.replaceChildren(
        element("p", report.status === "READY_FOR_INTERNAL_TEST" ? "Pronto para o ensaio interno com a compra vigente."
          : "Há pendências antes do ensaio interno com a compra vigente."),
        makeTable(["Verificação interna", "Resultado"],
          report.checks.map(row => [incomingNfeReadinessChecks[row.code], row.passed ? "Conferido" : "Pendente"])),
        makeTable(["Item", "SKU", "Unidade declarada", "Unidade cadastrada", "Resultado"], report.units.map(row =>
          [row.number, row.sku ?? "—", row.declaredUnit, row.catalogUnit ?? "—", incomingNfeUnitStates[row.status]])),
        element("p", handoffAction[handoff.internalAction]), download, dossier);
      if (handoff.stage === "EXTERNAL_VALIDATION_PENDING") {
        const evidence = element("ul");
        evidence.append(...handoff.externalEvidencePending.map(code => element("li", externalEvidenceLabels[code] ?? code)));
        output.append(element("h4", "Evidências externas pendentes"), evidence);
      }
      if (report.status === "READY_FOR_INTERNAL_TEST") {
        output.append(button("Registrar resultado do ensaio interno", () => openOperationalForm("Registrar ensaio da pré-entrada",
          internalTestsPath, [
            { name: "reference", label: "Referência interna", options: { maxLength: 80 } },
            { name: "outcome", label: "Resultado do ensaio", options: { choices: [["PASSED", "Aprovado"], ["FAILED", "Reprovado"]] } },
          ], "A prontidão vigente será conferida e arquivada com o resultado.")));
      }
      output.append(renderIncomingNfeInternalTests(internalTestsPath));
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  });
  return details;
}

function renderIncomingNfeInternalTests(path) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar histórico", "secondary");
  submit.type = "submit";
  form.append(field("outcome", "Resultado do ensaio", { optional: true,
    choices: [["", "Todos"], ["PASSED", "Aprovado"], ["FAILED", "Reprovado"]] }),
  field("recordedFrom", "Registrados a partir de (UTC)", { type: "date", optional: true }),
  field("recordedTo", "Registrados até (UTC)", { type: "date", optional: true }),
  field("reviewStatus", "Parecer independente", { optional: true,
    choices: [["", "Todos"], ["UNREVIEWED", "Sem parecer"], ["CONFIRMED", "Confirmado"], ["REJECTED", "Rejeitado"]] }),
  field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
  field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }),
  field("asOf", "Situação ao fim de (UTC)", { type: "date", optional: true }), submit);
  const output = element("div");
  const selection = element("p");
  const comparison = element("div");
  output.setAttribute("aria-live", "polite");
  selection.setAttribute("role", "status");
  comparison.setAttribute("aria-live", "polite");
  let loading = false;
  let base = null;
  let currentCutoff = null;
  let comparisonVersion = 0;
  const reviewBlockers = {
    NFE_INTERNAL_TEST_REVIEW_DENIED: "Somente a controladoria pode emitir o parecer.",
    NFE_INTERNAL_TEST_REVIEW_SEGREGATION: "O parecer precisa ser emitido por outra pessoa da controladoria.",
    NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED: "A confirmação exige ensaio aprovado e vigente.",
  };
  function selectBase(record) {
    base = record;
    comparisonVersion += 1;
    selection.textContent = `Ensaio de referência: ${record.reference}. Escolha outro registro para comparar.`;
    comparison.replaceChildren();
  }
  async function compareWith(record) {
    if (!base || base.id === record.id) {
      selection.textContent = base ? "Escolha um ensaio diferente da referência." : "Escolha primeiro um ensaio de referência.";
      return;
    }
    const version = ++comparisonVersion;
    const parameters = new URLSearchParams({ from: base.id, to: record.id });
    if (currentCutoff) parameters.set("asOf", currentCutoff);
    const endpoint = `${path}/comparison?${parameters}`;
    comparison.textContent = "Comparando os registros dos ensaios…";
    try {
      const report = await api(endpoint);
      if (version !== comparisonVersion) return;
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${endpoint}&download=1`;
      const fields = report.changedFields.filter(field => field !== "checks" && field !== "units");
      const outcome = value => value === "PASSED" ? "Aprovado" : "Reprovado";
      const headings = ["Registro", "Referência", "Resultado", "Data"];
      if (report.asOf) headings.push("Parecer até o corte");
      const records = [["Ensaio de referência", report.from], ["Ensaio comparado", report.to]];
      comparison.replaceChildren(makeTable(headings, records.map(([label, item]) => [
        label, item.reference, outcome(item.outcome), activityDate(item.recordedAt),
        ...(report.asOf ? [item.review
          ? `${item.review.decision === "confirm" ? "Confirmado" : "Rejeitado"} · ${activityDate(item.review.reviewedAt)}`
          : "Sem parecer"] : []),
      ])));
      if (report.asOf) comparison.prepend(element("p", `Comparação até o fim de ${report.asOf} (UTC).`));
      if (fields.length) comparison.append(makeTable(["Campo alterado", "Referência", "Comparado"], fields.map(field =>
        [incomingNfeTestFields[field] ?? field, report.from.readiness[field] ?? "—", report.to.readiness[field] ?? "—"])));
      const check = row => row ? (row.passed ? "Conferido" : "Pendente") : "—";
      if (report.checkChanges.length) comparison.append(makeTable(["Verificação alterada", "Referência", "Comparado"],
        report.checkChanges.map(row => [incomingNfeReadinessChecks[row.code] ?? row.code, check(row.from), check(row.to)])));
      const unit = row => row ? `${row.sku ?? "—"} · declarada ${row.declaredUnit ?? "—"} · cadastrada ${row.catalogUnit ?? "—"}` : "—";
      if (report.unitChanges.length) comparison.append(makeTable(["Item com evidência de unidade alterada", "Referência", "Comparado"],
        report.unitChanges.map(row => [row.number, unit(row.from), unit(row.to)])));
      if (!report.changedFields.length) comparison.append(element("p", "As evidências de prontidão registradas coincidem."));
      comparison.append(download);
    } catch (error) {
      if (version === comparisonVersion) comparison.textContent = error.message;
    }
  }
  async function load(filters = [...new FormData(form)].filter(([, value]) => value), cursor) {
    if (loading) return;
    loading = true;
    submit.disabled = true;
    output.textContent = "Consultando ensaios registrados…";
    try {
      const query = new URLSearchParams(filters);
      if (cursor) query.set("cursor", cursor);
      const [page, validity] = await Promise.all([api(`${path}?${query}`), api(`${path}/validity?detail=1&reviewActions=1`)]);
      const cutoff = page.filters?.asOf ?? null;
      if (cutoff !== currentCutoff) {
        currentCutoff = cutoff;
        base = null;
        comparisonVersion += 1;
        selection.textContent = "";
        comparison.replaceChildren();
      }
      const download = element("a", "Baixar ensaios em JSON", "secondary");
      query.set("download", "1");
      download.href = `${path}?${query}`;
      const validityDownload = element("a", "Baixar vigência em JSON", "secondary");
      validityDownload.href = `${path}/validity?detail=1&reviewActions=1&download=1`;
      const validityLabel = validity.latest
        ? `${incomingNfeTestStatuses[validity.status]} · ${validity.latest.reference}` : incomingNfeTestStatuses[validity.status];
      output.replaceChildren(element("p", `Vigência atual · ${validityLabel}`),
        validityDownload, page.records.length
        ? makeTable(["Referência", "Resultado", "Revisão da compra", "Autor", "Data", "Parecer interno", "Comparação"], page.records.map(record => {
          const actions = element("div");
          const select = button("Usar como referência", () => selectBase(record));
          const compare = button("Comparar", () => void compareWith(record));
          select.setAttribute("aria-label", `Usar ${record.reference} como referência`);
          compare.setAttribute("aria-label", `Comparar com ${record.reference}`);
          actions.append(select, " ", compare);
          return [record.reference, record.outcome === "PASSED" ? "Aprovado" : "Reprovado", record.readiness.purchaseRevision ?? "—",
            record.recordedBy, activityDate(record.recordedAt), record.review
              ? `${record.review.decision === "confirm" ? "Confirmado" : "Rejeitado"} · ${record.review.reviewedBy} · ${activityDate(record.review.reviewedAt)} · ${record.review.reason}`
              : "—", actions];
        }))
        : element("p", "Nenhum ensaio interno corresponde aos filtros."), download);
      if (!query.has("asOf") && validity.latest && !validity.review) {
        const actions = validity.reviewActions;
        const choices = [["confirm", "Confirmar resultado interno"], ["reject", "Rejeitar revisão interna"]]
          .filter(([decision]) => actions[decision].allowed);
        const blocker = reviewBlockers[actions.confirm.blocker];
        if (blocker) validityDownload.before(element("p", blocker));
        if (choices.length) {
          validityDownload.before(button("Emitir parecer sobre o último ensaio", () => openOperationalForm("Parecer interno do ensaio",
            `${path}/${encodeURIComponent(validity.latest.id)}/review`, [
              { name: "decision", label: "Decisão", options: { choices } },
              { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
            ])));
        }
      }
      if (page.outcomeSummary) validityDownload.after(element("p",
        `${page.outcomeSummary.passed} aprovado(s) e ${page.outcomeSummary.failed} reprovado(s) no período, antes dos filtros de resultado e situação do parecer.`));
      if (page.filters?.asOf) validityDownload.after(element("p", `Histórico até o fim de ${page.filters.asOf} (UTC).`));
      if (validity.changes?.fields.length) validityDownload.before(makeTable(["Campo alterado", "Último ensaio", "Atual"],
        validity.changes.fields.map(({ field, from, to }) => [incomingNfeTestFields[field] ?? field, from ?? "—", to ?? "—"])));
      if (validity.changes?.checks.length) {
        const label = check => check ? (check.passed ? "Conferido" : "Pendente") : "Sem registro";
        validityDownload.before(makeTable(["Verificação alterada", "Último ensaio", "Atual"],
          validity.changes.checks.map(({ code, from, to }) => [incomingNfeReadinessChecks[code] ?? code, label(from), label(to)])));
      }
      if (validity.changes?.units.length) {
        const label = unit => unit
          ? `${unit.sku ?? "—"} · declarada ${unit.declaredUnit ?? "—"} · cadastrada ${unit.catalogUnit ?? "—"} · ${incomingNfeUnitStates[unit.status] ?? unit.status}`
          : "Sem registro";
        validityDownload.before(makeTable(["Item com unidade alterada", "Último ensaio", "Atual"],
          validity.changes.units.map(({ number, from, to }) => [number, label(from), label(to)])));
      }
      if (cursor) output.append(button("Primeira página", () => void load(filters)));
      if (page.nextCursor) output.append(button("Próxima página", () => void load(filters, page.nextCursor)));
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  panel.append(element("summary", "Histórico dos ensaios internos"), form, output, selection, comparison);
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });
  return panel;
}

async function openPurchase(id) {
  const version = ++state.selectionVersion;
  try {
    const result = await api(`/api/purchases/${encodeURIComponent(id)}`);
    if (version !== state.selectionVersion) return;
    state.selected = result.purchase;
    feedback();
    renderList();
    renderDetail(true);
  } catch (error) {
    if (version === state.selectionVersion) feedback(error.message, true);
  }
}

async function reloadPurchases() {
  const actorId = state.actor.id;
  state.loading = true;
  renderList();
  try {
    const [result, budget] = await Promise.all([api("/api/purchases"),
      state.actor.role === "requester" ? api("/api/budget/registry") : { centers: [], budgets: [] },
    ]);
    if (actorId === state.actor.id) {
      state.purchases = result.purchases;
      state.purchaseBudgets = budget;
    }
  } finally {
    if (actorId === state.actor.id) {
      state.loading = false;
      if (state.view === "compras") {
        summary();
        renderList();
      }
    }
  }
}

function stableKey(command, payload) {
  const serialized = JSON.stringify(payload);
  if (command.serialized !== serialized) {
    command.key = crypto.randomUUID();
    command.serialized = serialized;
  }
  return command.key;
}

function appendOperationalRecords(section, purchase) {
  if (purchase.receipts.length) {
    section.append(element("h3", "Recebimentos"), makeTable(["Recebimento", "Situação", "Valor"],
      purchase.receipts.map((record) => [record.id, statusText(record.status), money(record.totalMinor)])));
  }
  if (purchase.invoices.length) {
    section.append(element("h3", "Notas e divergências"), makeTable(["Nota", "Situação", "Valor", "A pagar"],
      purchase.invoices.map((record) => [
        record.id, statusText(record.status), money(record.totalMinor),
        ["BLOCKED", "REVERSED"].includes(record.status) ? "—" : money(record.totalMinor - record.paidMinor),
      ])));
    if (["treasury", "controller"].includes(state.actor?.role)) {
      for (const invoice of purchase.invoices) section.append(renderPurchaseInvoiceBankCoverage(purchase.id, invoice.id));
    }
    for (const record of purchase.invoices.filter(({ status }) => status === "BLOCKED")) {
      const issues = record.issues.map((issue) => {
        const format = issue.code === "PRICE" ? money : String;
        return `${issue.sku} · ${issue.code === "PRICE" ? "Preço" : "Quantidade"} · esperado ${format(issue.expected)}, informado ${format(issue.actual)}`;
      });
      const list = element("ul");
      list.append(...issues.map((issue) => element("li", issue)));
      section.append(element("p", `Nota ${record.id} pendente de conferência`), list);
    }
  }
  if (purchase.payments.length) {
    section.append(element("h3", "Pagamentos"), makeTable(["Pagamento", "Nota", "Situação", "Valor", "Extrato", "Dossiê"],
      purchase.payments.map(record => {
        const dossier = element("a", "Baixar dossiê do pagamento em JSON", "secondary");
        dossier.href = `/api/purchases/${encodeURIComponent(purchase.id)}/payments/export?${new URLSearchParams({ paymentId: record.id })}`;
        return [record.id, record.invoiceId, statusText(record.status), money(record.amountMinor),
          record.reconciliation?.reference ?? "—", dossier];
      })));
    const reconciliationHistory = purchase.payments.flatMap(payment => (payment.reconciliationHistory ?? []).map(record => [payment.id, record]));
    if (reconciliationHistory.length) {
      const history = element("details");
      history.append(element("summary", "Histórico de desconciliações"), makeTable(["Pagamento", "Extrato", "Data", "Responsável", "Justificativa"],
        reconciliationHistory.map(([paymentId, record]) => [paymentId, record.bankStatement?.reference ?? record.reference,
          activityDate(record.unmatchedAt), record.unmatchedBy, record.unmatchReason])));
      section.append(history);
    }
  }
  if (purchase.journal.length) {
    const journal = element("details");
    journal.append(element("summary", "Lançamentos contábeis"), makeTable(["Lançamento", "Origem", "Conta", "Débito", "Crédito"],
      purchase.journal.flatMap((entry) => entry.lines.map((line) => [
        entry.id, entry.reversalOf ? `Estorno de ${entry.reversalOf}` : entry.sourceId,
        line.account, money(line.debitMinor), money(line.creditMinor),
      ]))));
    section.append(journal);
  }
}

function renderPurchaseInvoiceBankCoverage(purchaseId, invoiceId) {
  const panel = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar pagamentos", "secondary");
  submit.type = "submit";
  panel.append(element("summary", `Conferir pagamentos da nota ${invoiceId} no extrato`), form, output);
  const path = `/api/purchases/${encodeURIComponent(purchaseId)}/invoices/bank-coverage`;
  const statuses = { MATCHED: "Conferido", UNMATCHED: "Pendente de conciliação", DIVERGENT: "Divergente",
    REFERENCE_ONLY: "Conciliado por referência externa", REVERSED: "Estornado" };
  const issues = { STATEMENT_MISSING: "Lançamento ausente na filial", LINK_MISMATCH: "Vínculo divergente",
    PAYMENT_STATUS_MISMATCH: "Situação do pagamento divergente", AMOUNT_MISMATCH: "Valor divergente",
    CURRENCY_MISMATCH: "Moeda divergente", DIRECTION_MISMATCH: "Direção divergente" };
  let loading = false;
  form.append(field("status", "Situação da conferência", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("issue", "Divergência", { optional: true, choices: [["", "Todas"], ...Object.entries(issues)] }),
    field("paymentId", "Identificador exato do pagamento", { optional: true, maxLength: 120 }),
    field("statementEntryId", "UUID do lançamento no extrato", { optional: true, maxLength: 36 }),
    field("statementAccountCode", "Código da conta do extrato", { optional: true, maxLength: 32 }),
    field("paymentFrom", "Pagamento registrado a partir de (UTC)", { optional: true, type: "date" }),
    field("paymentTo", "Pagamento registrado até (UTC)", { optional: true, type: "date" }),
    field("postedFrom", "Lançamento no extrato a partir de", { optional: true, type: "date" }),
    field("postedTo", "Lançamento no extrato até", { optional: true, type: "date" }),
    field("minAmountMinor", "Valor mínimo do pagamento em unidades mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }),
    field("maxAmountMinor", "Valor máximo do pagamento em unidades mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }), submit);
  function selectionQuery() {
    const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    params.set("invoiceId", invoiceId);
    params.set("limit", "50");
    params.set("issueBreakdown", "1");
    return params;
  }
  async function load(params = selectionQuery()) {
    if (loading) return;
    loading = true;
    submit.disabled = true;
    output.textContent = "Conferindo pagamentos no extrato…";
    try {
      const { currency, summary, issueSummary, records, selection, nextCursor } = await api(`${path}?${params}`);
      const download = element("a", "Baixar conferência bancária em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren();
      if (summary.length) output.append(makeTable(["Situação na nota", "Pagamentos", "Valor"], summary.map(row =>
        [statuses[row.status], row.count, accountingMoney(row.amountMinor, currency)])));
      if (issueSummary?.length) {
        output.append(makeTable(["Causa da divergência", "Pagamentos", "Valor dos pagamentos"], issueSummary.map(row =>
          [issues[row.issue], row.count, accountingMoney(row.amountMinor, currency)])),
        element("p", "Um pagamento pode aparecer em mais de uma causa."));
      }
      if (selection) output.append(element("p", `${selection.count} pagamento(s) neste recorte · ${accountingMoney(selection.amountMinor, currency)}`));
      if (records.length) {
        const showAccount = params.has("statementAccountCode");
        output.append(makeTable(["Pagamento", "Registro em UTC", "Valor", "Situação", "Extrato no pagamento", "Vínculo no extrato",
          ...(showAccount ? ["Conta do extrato"] : []), "Data no extrato", "Valor no extrato", "Diferenças"], records.map(row => [
          row.paymentId, row.paymentOn ?? "—", accountingMoney(row.amountMinor, currency), statuses[row.status],
          row.statementEntryId ?? "—", row.linkedStatementId ?? "—",
          ...(showAccount ? [row.statement?.accountCode ?? "—"] : []),
          row.statement?.postedOn ?? "—",
          row.statement ? accountingMoney(row.statement.amountMinor, row.statement.currency) : "—",
          row.issues.map(code => issues[code]).join(", ") || "—",
        ])));
      } else {
        output.append(element("p", selection ? "Nenhum pagamento neste recorte." : "Nenhum pagamento nesta nota."));
      }
      if (params.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        void load(next);
      }));
      output.append(download);
    } catch (error) {
      output.textContent = error.message;
    } finally {
      loading = false;
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });
  return panel;
}

function reversibleRecords(purchase) {
  const activePaymentInvoices = new Set(purchase.payments.filter(({ status }) => status !== "REVERSED").map(({ invoiceId }) => invoiceId));
  return [
    ...purchase.receipts.filter(({ status }) => status === "RECORDED").map((record) => ["receipt", "Recebimento", record]),
    ...purchase.invoices.filter(({ status, id }) => status !== "REVERSED" && !activePaymentInvoices.has(id)).map((record) => ["invoice", "Nota", record]),
    ...purchase.payments.filter(({ status }) => status !== "REVERSED").map((record) => ["payment", "Pagamento", record]),
  ];
}

function availableActions(purchase) {
  const { role, id } = state.actor;
  const { status, requesterId, items, receipts, invoices, payments } = purchase;
  const actions = [];
  if (status === "CANCELLED") return actions;
  const approved = ["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED"].includes(status);
  if (role === "requester" && id === requesterId) {
    if (status === "DRAFT") actions.push("submit");
    if (["DRAFT", "SUBMITTED", "REJECTED", "APPROVED"].includes(status) && !receipts.length && !invoices.length) actions.push("amend");
    if (![...receipts, ...invoices].some(({ status: recordStatus }) => recordStatus !== "REVERSED")) actions.push("cancel");
  }
  if (role === "approver" && status === "SUBMITTED" && id !== requesterId) actions.push("approve", "reject");
  if (role === "warehouse" && approved && items.some((item) => item.receivedQuantity < item.quantity)) actions.push("receive");
  if (role === "accounts" && approved) actions.push("invoice");
  if (role === "treasury" && invoices.some(({ status: invoiceStatus }) => ["OPEN", "PARTIALLY_PAID"].includes(invoiceStatus))) actions.push("pay");
  if (role === "controller") {
    if (invoices.some(({ status: invoiceStatus }) => invoiceStatus === "BLOCKED")) actions.push("resolve");
    if (payments.some(({ status: paymentStatus }) => paymentStatus === "RECORDED")) actions.push("reconcile");
    if (reversibleRecords(purchase).length) actions.push("reverse");
  }
  return actions;
}

function field(name, label, options = {}) {
  if (options.checklist) {
    const group = element("fieldset", undefined, "field");
    group.append(element("legend", label));
    for (const [value, caption] of options.checklist) {
      const option = element("label", undefined, "filter");
      const input = element("input");
      input.type = "checkbox";
      input.name = name;
      input.value = value;
      option.append(input, element("span", caption));
      group.append(option);
    }
    return group;
  }
  const wrapper = element("div", undefined, "field");
  const id = `field-${name}-${crypto.randomUUID()}`;
  const text = element("label", label);
  text.htmlFor = id;
  const input = element(options.choices ? "select" : options.multiline ? "textarea" : "input");
  input.id = id;
  input.name = name;
  input.required = !options.optional;
  if (options.choices) {
    input.append(...options.choices.map(([value, caption]) => {
      const option = element("option", caption);
      option.value = value;
      return option;
    }));
    if (options.value !== undefined) input.value = options.value;
  } else {
    if (options.multiline) input.rows = 6;
    else input.type = options.type ?? "text";
    if (options.min !== undefined) input.min = options.min;
    if (options.max !== undefined) input.max = options.max;
    if (options.value !== undefined) input.value = options.value;
    if (options.inputMode) input.inputMode = options.inputMode;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.maxLength) input.maxLength = options.maxLength;
  }
  wrapper.append(text, input);
  return wrapper;
}

function amountField(name, label, options = {}) {
  return field(name, label, { inputMode: "decimal", placeholder: "0,00", ...options });
}

function lineEditor(action, purchase) {
  const wrapper = element("div");
  const groups = element("div");
  const items = purchase?.items ?? [];
  const offered = action === "receive" ? items.filter((item) => item.receivedQuantity < item.quantity) : items;
  function addLine(existing) {
    const group = element("fieldset", undefined, "line-group");
    const fields = element("div", undefined, "line-fields");
    const sku = offered.length && action !== "amend" ? field("sku", "Produto", {
      choices: offered.map((item) => [
        item.sku, action === "receive" ? `${item.sku} · pendente ${item.quantity - item.receivedQuantity}` : item.sku,
      ]),
    }) : field("sku", "Código do produto", { maxLength: 120, value: existing?.sku });
    group.append(element("legend", "Item"), fields);
    fields.append(sku, field("quantity", "Quantidade", { type: "number", min: 1, value: existing?.quantity }));
    if (action !== "receive") {
      const value = existing ? (existing.unitPriceMinor / 100).toFixed(2).replace(".", ",") : undefined;
      fields.append(amountField("unitPrice", "Valor unitário (R$)", { value }));
    }
    group.append(button("Remover item", () => {
      if (groups.children.length === 1) return;
      group.remove();
      updateButtons();
      add.focus();
    }, "secondary remove-line"));
    groups.append(group);
    updateButtons();
    return group;
  }
  function updateButtons() {
    groups.querySelectorAll(".remove-line").forEach((control) => { control.hidden = groups.children.length === 1; });
  }
  const add = button("Adicionar item", () => addLine().querySelector("input, select").focus());
  wrapper.append(groups, add);
  if (action === "amend") items.forEach(addLine);
  else addLine();
  return wrapper;
}

function recordField(name, label, records, display = ({ id }) => id) {
  return field(name, label, { choices: records.map((record) => [record.id, display(record)]) });
}

function commandFields(action, purchase) {
  const reason = () => field("reason", "Justificativa", { maxLength: 400 });
  const delivery = () => field("deliveryDueDate", "Data prevista de entrega", { type: "date", value: purchase?.deliveryDueDate ?? "", optional: true });
  switch (action) {
    case "create":
      return [field("supplier", "Fornecedor", { maxLength: 120 }), delivery(), purchaseBudgetField(), lineEditor(action, purchase)];
    case "amend":
      return [field("supplier", "Fornecedor", { maxLength: 120, value: supplierName(purchase) }), delivery(), purchaseBudgetField(purchase), lineEditor(action, purchase), reason()];
    case "receive":
      return [field("receiptId", "Identificador do recebimento", { maxLength: 120 }), lineEditor(action, purchase)];
    case "invoice":
      return [field("invoiceId", "Identificador da nota", { maxLength: 120 }),
        field("dueDate", "Vencimento", { type: "date", optional: true }), lineEditor(action, purchase)];
    case "resolve":
      return [recordField("invoiceId", "Nota com divergência", purchase.invoices.filter(({ status }) => status === "BLOCKED")), reason()];
    case "pay":
      return [recordField("invoiceId", "Nota", purchase.invoices.filter(({ status }) => ["OPEN", "PARTIALLY_PAID"].includes(status)),
        (record) => `${record.id} · saldo de ${money(record.totalMinor - record.paidMinor)}`),
      field("paymentId", "Identificador do pagamento", { maxLength: 120 }), amountField("amount", "Valor parcial, se houver (R$)", { optional: true })];
    case "reconcile":
      return [recordField("paymentId", "Pagamento", purchase.payments.filter(({ status }) => status === "RECORDED"),
        (record) => `${record.id} · ${money(record.amountMinor)}`),
      field("reference", "Referência do extrato", { maxLength: 120 }), amountField("amount", "Valor do extrato (R$)")];
    case "reverse":
      return [field("target", "Registro", { choices: reversibleRecords(purchase).map(([type, label, record]) => [
        JSON.stringify({ type, id: record.id }), `${label} · ${record.id} · ${statusText(record.status)}`,
      ]) }), reason(), field("reference", "Referência bancária para pagamento conciliado", { maxLength: 120, optional: true })];
    case "reject":
    case "cancel":
      return [reason()];
    default:
      return [element("p", `Confirme a operação no pedido ${purchaseNumber(purchase)}.`)];
  }
}

function purchaseBudgetField(purchase) {
  const { centers = [], budgets = [] } = state.purchaseBudgets ?? {};
  const approved = budgets.filter(budget => budget.status === "APPROVED" && budget.currency === (purchase?.currency ?? "BRL"));
  const choices = [["", purchase?.budget ? `Manter vínculo de ${purchase.budget.period}` : "Sem vínculo orçamentário"]];
  for (const budget of approved) {
    const center = centers.find(row => row.id === budget.costCenterId);
    choices.push([JSON.stringify({ costCenterId: budget.costCenterId, period: budget.period }),
      `${center?.name ?? "Centro de custo"} · ${budget.period} · disponível ${accountingMoney(budget.availableMinor, budget.currency)}`]);
  }
  return field("budget", "Orçamento aprovado", { choices, optional: true });
}

function asMinor(raw) {
  const text = raw.trim();
  const match = /^(\d+)(?:[,.](\d{1,2}))?$/.exec(text);
  if (!match) throw new Error("Informe o valor em reais com até dois centavos, como 125,50.");
  const minor = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) throw new Error("Informe um valor dentro do limite suportado.");
  return minor;
}

function commandPayload(action, form) {
  const values = new FormData(form);
  const payload = {};
  for (const name of ["supplier", "receiptId", "invoiceId", "paymentId", "reason", "reference", "dueDate"]) {
    const value = values.get(name)?.trim();
    if (value) payload[name] = value;
  }
  if (values.get("deliveryDueDate")) payload.deliveryDueDate = values.get("deliveryDueDate");
  else if (action === "amend" && values.has("deliveryDueDate")) payload.deliveryDueDate = null;
  if (values.get("target")) Object.assign(payload, JSON.parse(values.get("target")));
  if (values.get("budget")) payload.budget = JSON.parse(values.get("budget"));
  if (values.get("amount")?.trim()) payload.amountMinor = asMinor(values.get("amount"));
  if (["create", "amend", "receive", "invoice"].includes(action)) {
    payload.items = Array.from(form.querySelectorAll(".line-group"), (line) => {
      const item = { sku: line.querySelector('[name="sku"]').value.trim(), quantity: Number(line.querySelector('[name="quantity"]').value) };
      if (action !== "receive") item.unitPriceMinor = asMinor(line.querySelector('[name="unitPrice"]').value);
      return item;
    });
  }
  return payload;
}

function saleLines(order, action) {
  const lines = [];
  const released = (order.releases ?? []).flatMap((entry) => entry.items);
  if (action === "allocate") {
    for (const { sku, quantity } of order.items) {
      const reserved = order.allocations.flatMap((entry) => entry.items).filter((item) => item.sku === sku)
        .reduce((sum, item) => sum + item.quantity, 0);
      const releasedQuantity = released.filter((item) => item.sku === sku).reduce((sum, item) => sum + item.quantity, 0);
      const available = quantity - reserved + releasedQuantity;
      lines.push({ label: sku, sku, positionId: "principal", available });
    }
  } else if (action === "ship" || action === "release") {
    const consumed = [...order.shipments.flatMap((entry) => entry.items), ...released];
    for (const allocation of order.allocations) {
      for (const { sku, positionId, quantity, lotCode } of allocation.items) {
        const available = quantity - consumed
          .filter((item) => item.sku === sku && item.allocationId === allocation.id && item.positionId === positionId)
          .reduce((sum, item) => sum + item.quantity, 0);
        lines.push({ label: [allocation.id, sku, positionId, lotCode].filter(Boolean).join(" · "),
          sku, positionId, allocationId: allocation.id, available });
      }
    }
  } else if (action === "invoice") {
    for (const shipment of order.shipments) {
      for (const sku of new Set(shipment.items.map((item) => item.sku))) {
        const shipped = shipment.items.filter((item) => item.sku === sku).reduce((sum, item) => sum + item.quantity, 0);
        const billed = order.invoices.flatMap((entry) => entry.items).filter((item) => item.sku === sku && item.shipmentId === shipment.id)
          .reduce((sum, item) => sum + item.quantity, 0);
        lines.push({ label: `${shipment.id} · ${sku}`, sku, shipmentId: shipment.id, available: shipped - billed });
      }
    }
  } else {
    for (const invoice of order.invoices) {
      for (const { sku, shipmentId, quantity } of invoice.items) {
        const sameShipmentItem = item => item.sku === sku && item.shipmentId === shipmentId;
        const returned = order.returns.filter(entry => entry.invoiceId === invoice.id).flatMap(entry => entry.items)
          .filter(sameShipmentItem).reduce((sum, item) => sum + item.quantity, 0);
        const previous = order.returns.flatMap(entry => entry.items).filter(sameShipmentItem);
        const shipped = order.shipments.find(entry => entry.id === shipmentId)?.items.filter(item => item.sku === sku) ?? [];
        for (const lotCode of new Set(shipped.map(item => item.lotCode))) {
          const shippedQuantity = shipped.filter(item => item.lotCode === lotCode).reduce((sum, item) => sum + item.quantity, 0);
          const returnedQuantity = previous.filter(item => item.lotCode === lotCode).reduce((sum, item) => sum + item.quantity, 0);
          lines.push({ label: [invoice.id, shipmentId, sku, lotCode ?? "Sem lote"].join(" · "), sku, shipmentId,
            invoiceId: invoice.id, positionId: "principal", ...(lotCode ? { lotCode } : {}),
            available: Math.min(quantity - returned, shippedQuantity - returnedQuantity) });
        }
      }
    }
  }
  return lines.filter((line) => line.available > 0);
}

function refundableReturns(order) {
  return order.returns.filter((record) => {
    const refunded = order.refunds.filter((item) => item.returnId === record.id).reduce((sum, item) => sum + item.amountMinor, 0);
    return record.amountMinor > refunded && order.invoices.some((item) => item.id === record.invoiceId && item.refundableMinor > 0);
  });
}

function saleActions(order) {
  const { role, id } = state.actor;
  const actions = [];
  if (role === "sales_manager" && order.status === "DRAFT" && id !== order.creatorId) actions.push("confirm");
  if (role === "sales_manager" && ["DRAFT", "CONFIRMED"].includes(order.status) && !order.shipments.length) actions.push("cancel");
  if (role === "warehouse" && ["CONFIRMED", "PARTIALLY_SHIPPED"].includes(order.status)) {
    if (saleLines(order, "allocate").length) actions.push("allocate");
    if (saleLines(order, "ship").length) actions.push("ship", "release");
  }
  if (role === "warehouse" && saleLines(order, "return").length) actions.push("return");
  if (role === "billing" && saleLines(order, "invoice").length) actions.push("invoice");
  if (role === "treasury" && order.invoices.some(({ outstandingMinor }) => outstandingMinor > 0)) actions.push("collect");
  if (role === "treasury" && refundableReturns(order).length) actions.push("refund");
  return actions;
}

function saleFields(action, order) {
  const reference = (name, label) => field(name, label, { maxLength: 120 });
  const reason = () => field("reason", "Justificativa", { maxLength: 400 });
  if (action === "create") return [partnerPicker("customerId", true),
    field("customer", "Nome do cliente para pedido avulso", { maxLength: 160, optional: true }), lineEditor(action, null)];
  if (action === "confirm") return [element("p", `Confirme o pedido ${purchaseNumber(order)}.`)];
  if (action === "cancel") return [element("p", "O cancelamento libera as reservas restantes."), reason()];
  if (action === "collect") {
    return [recordField("invoiceId", "Fatura", order.invoices.filter((item) => item.outstandingMinor > 0),
      (item) => `${item.id} · saldo de ${money(item.outstandingMinor)}`),
    reference("receiptId", "Identificador do recebimento"), amountField("amount", "Valor parcial, se houver (R$)", { optional: true })];
  }
  if (action === "refund") {
    return [recordField("returnId", "Devolução", refundableReturns(order)),
      reference("refundId", "Identificador do reembolso"), amountField("amount", "Valor parcial, se houver (R$)", { optional: true })];
  }
  const references = {
    allocate: ["allocationId", "Identificador da reserva"], ship: ["shipmentId", "Identificador da expedição"],
    release: ["releaseId", "Identificador da liberação"],
    invoice: ["invoiceId", "Identificador da fatura comercial"], return: ["returnId", "Identificador da devolução"],
  };
  const lines = saleLines(order, action);
  const choices = lines.map(({ label, available, ...value }) => [JSON.stringify(value), `${label} · saldo ${available}`]);
  const itemField = field("saleLine", "Item", { choices });
  const quantityField = field("lineQuantity", "Quantidade", { type: "number", min: 1, max: lines[0].available });
  const item = itemField.querySelector("select");
  const quantity = quantityField.querySelector("input");
  item.addEventListener("change", () => { quantity.max = lines[item.selectedIndex].available; });
  const result = [reference(...references[action]), itemField, quantityField];
  if (action === "allocate") result.push(field("lotCode", "Código do lote, se houver", { maxLength: 80, optional: true }));
  if (action === "return" && lines.some(line => line.lotCode)) {
    const inspection = field("lotInspectionReference", "Referência da conferência física do lote", { maxLength: 160 });
    const input = inspection.querySelector("input");
    const updateInspection = () => {
      inspection.hidden = !lines[item.selectedIndex].lotCode;
      input.disabled = inspection.hidden;
    };
    item.addEventListener("change", updateInspection);
    updateInspection();
    result.push(inspection);
  }
  if (action === "invoice") result.push(field("dueDate", "Vencimento", { type: "date", optional: true }));
  if (action === "return" || action === "release") result.push(reason());
  return result;
}

function salePayload(action, form) {
  const values = new FormData(form);
  const payload = commandPayload(action, form);
  for (const name of ["customer", "customerId", "allocationId", "shipmentId", "returnId", "refundId", "releaseId"]) {
    const value = values.get(name)?.trim();
    if (value) payload[name] = value;
  }
  if (values.get("saleLine")) {
    const line = JSON.parse(values.get("saleLine"));
    const lotCode = values.get("lotCode")?.trim();
    if (action === "allocate" && lotCode) line.lotCode = lotCode;
    if (action === "return") {
      payload.invoiceId = line.invoiceId;
      delete line.invoiceId;
      if (line.lotCode) payload.lotInspectionReference = values.get("lotInspectionReference")?.trim();
    }
    payload.items = [{ ...line, quantity: Number(values.get("lineQuantity")) }];
  }
  return payload;
}

function openCommand(action, purchase = null, sales = false) {
  state.command = { action, purchase, sales };
  select("command-title").textContent = (sales ? salesLabels : actionLabels)[action];
  select("command-error").textContent = "";
  select("command-fields").replaceChildren(...(sales ? saleFields(action, purchase) : commandFields(action, purchase)));
  select("command-dialog").showModal();
}

function openAccountingCommand(action, period) {
  state.command = { action, period };
  select("command-title").textContent = accountingLabels[action];
  select("command-error").textContent = "";
  select("command-fields").replaceChildren(element("p", `A alteração do período ${period} vale para todas as filiais da empresa.`),
    field("reason", "Justificativa", { maxLength: 400 }));
  select("command-dialog").showModal();
}

function openManufacturingCommand(action, bill = null) {
  state.command = { manufacturingAction: action, bill };
  const titles = { draft: "Criar revisão da estrutura", activate: "Ativar estrutura", retire: "Retirar estrutura" };
  select("command-title").textContent = titles[action];
  select("command-error").textContent = "";
  const fields = [];
  if (action === "draft") {
    const group = element("div", undefined, "field");
    const label = element("label", "Componentes, um por linha no formato SKU,quantidade");
    const components = element("textarea");
    components.id = "manufacturing-components";
    components.name = "components";
    components.required = true;
    components.rows = 5;
    label.htmlFor = components.id;
    group.append(label, components);
    fields.push(field("sku", "SKU do produto fabricado"), group);
  } else {
    fields.push(element("p", `${bill.sku} · revisão ${bill.revision}`), field("reason", "Justificativa", { maxLength: 400 }));
  }
  select("command-fields").replaceChildren(...fields);
  select("command-dialog").showModal();
}

function openAccountCommand(account = null) {
  state.command = { chartAccount: true, account };
  select("command-title").textContent = account ? `Revisar conta ${account.code}` : "Cadastrar conta contábil";
  select("command-error").textContent = "";
  const fields = [field("name", "Nome da conta", { value: account?.name, maxLength: 120 })];
  if (!account) fields.unshift(field("code", "Código"), field("type", "Tipo", { choices: Object.entries(accountTypes) }));
  fields.push(field("parentCode", "Código da conta superior", { value: account?.parentCode ?? "", optional: true }));
  if (!account?.system) {
    const postable = field("postable", "Aceita lançamentos", { choices: [["true", "Sim"], ["false", "Não"]] });
    postable.querySelector("select").value = String(account?.postable ?? true);
    fields.push(postable);
    if (account) {
      const active = field("active", "Situação", { choices: [["true", "Ativa"], ["false", "Inativa"]] });
      active.querySelector("select").value = String(account.active);
      fields.push(active);
    }
  }
  fields.push(field("reason", "Justificativa", { maxLength: 400 }));
  select("command-fields").replaceChildren(...fields);
  select("command-dialog").showModal();
}

function openInventoryCommand(action, count = null) {
  state.command = { inventoryAction: action, count };
  select("command-title").textContent = countLabels[action];
  select("command-error").textContent = "";
  const fields = [];
  if (action === "open") {
    fields.push(field("sku", "Posição principal do SKU", { choices: state.stock.map(({ sku }) => [sku, sku]) }));
  } else {
    fields.push(element("p", `SKU ${count.sku}. Saldo físico na abertura ${count.expectedOnHand}.`));
    if (action === "submit") fields.push(field("quantity", "Quantidade física contada", { type: "number", min: 0, step: 1 }));
    else fields.push(field("reason", "Justificativa", { maxLength: 400 }));
  }
  select("command-fields").replaceChildren(...fields);
  select("command-dialog").showModal();
}

function openNfeCommand(purchase) {
  const command = { action: "register-incoming-nfe", purchase };
  state.command = command;
  const xml = field("xml", "Arquivo XML de homologação", { type: "file" });
  const input = xml.querySelector("input");
  input.accept = ".xml,text/xml,application/xml";
  input.addEventListener("change", () => { command.serialized = undefined; });
  select("command-title").textContent = "Vincular XML de NF-e";
  select("command-error").textContent = "";
  select("command-fields").replaceChildren(xml,
    field("issuerCnpj", "CNPJ esperado do emitente", { maxLength: 18, optional: true }),
    field("recipientCnpj", "CNPJ esperado do destinatário", { maxLength: 18, optional: true }));
  select("command-dialog").showModal();
}

function openCatalogCommand(type, record = null) {
  const partner = type === "partners";
  state.command = { catalogType: type, catalogRecord: record };
  const caption = catalogTypes[type].singular;
  select("command-title").textContent = `${record ? "Revisar" : "Cadastrar"} ${caption}`;
  select("command-error").textContent = "";
  const fields = [field("name", partner ? "Razão social" : "Nome do produto", { maxLength: 160, value: record?.name })];
  if (partner) {
    if (!record) fields.push(field("taxCountry", "País fiscal", { choices: [["BR", "Brasil"], ["PT", "Portugal"]] }),
      field("taxId", "CNPJ ou NIF", { maxLength: 18 }));
    const kind = field("kind", "Tipo de parceiro", { choices: Object.entries(partnerKinds) });
    if (record) kind.querySelector("select").value = record.kind;
    fields.push(kind);
  } else if (!record) {
    const sku = field("sku", "SKU", { maxLength: 80 });
    sku.querySelector("input").pattern = "[A-Z0-9][A-Z0-9._/\\-]{0,79}";
    fields.push(sku, field("unit", "Unidade", { maxLength: 12 }));
  }
  if (record) {
    const active = field("active", "Situação", { choices: [["true", "Ativo"], ["false", "Inativo"]] });
    active.querySelector("select").value = String(record.active);
    fields.push(active);
  }
  select("command-fields").replaceChildren(...fields);
  select("command-dialog").showModal();
}

async function submitCatalogCommand(command) {
  const { catalogType: type, catalogRecord: record } = command;
  const descriptor = catalogTypes[type];
  const fields = new FormData(select("command-form"));
  const payload = Object.fromEntries([...fields].filter(([name]) => name !== "active").map(([name, value]) => [name, value.trim()]));
  const base = `/api/catalog/${type}`;
  if (record) {
    payload.version = record.version;
    payload.active = fields.get("active") === "true";
  }
  const path = record ? `${base}/${encodeURIComponent(record[descriptor.key])}/revisions` : base;
  const result = await api(path, payload, stableKey(command, payload));
  const saved = result[descriptor.resource];
  select("command-dialog").close();
  if (state.view !== "cadastros" || !state.catalog) return;
  const data = state.catalog[type];
  if (Object.keys(data.filters ?? {}).length) {
    try {
      const page = await api(`${base}${catalogPageQuery(data.filters)}`);
      if (state.view !== "cadastros" || state.catalog?.[type] !== data) return;
      state.catalog[type] = { ...page, filters: data.filters };
    } catch {
      if (state.view === "cadastros" && state.catalog?.[type] === data) feedback("Cadastro salvo. Consulte o recorte para atualizar a lista.", true);
      return;
    }
  } else {
    const index = data[type].findIndex((row) => row[descriptor.key] === saved[descriptor.key]);
    if (index < 0) data[type].unshift(saved);
    else data[type][index] = saved;
  }
  renderCatalog(select("alternate-view"));
  select("alternate-title").focus();
  feedback("Cadastro salvo.");
}

async function submitIncomingNfe(command) {
  const fields = new FormData(select("command-form"));
  const file = fields.get("xml");
  if (!file?.size || file.size > 512 * 1024) throw new Error("Escolha um arquivo XML de até 512 KiB.");
  let xml;
  try {
    xml = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new Error("O arquivo precisa ser um XML em UTF-8 válido.");
  }
  const intent = { purchaseId: command.purchase.id,
    issuerCnpj: fields.get("issuerCnpj").trim() || undefined,
    recipientCnpj: fields.get("recipientCnpj").trim() || undefined };
  const { document } = await api("/api/fiscal/nfe/incoming", { ...intent, xml }, stableKey(command, intent));
  select("command-dialog").close();
  feedback(`Pré-entrada da NF-e ${document.preview.number} vinculada. Documento não verificado.`);
  if (state.view === "compras" && state.selected?.id === intent.purchaseId) {
    const section = select("incoming-nfe");
    if (section.open) await loadIncomingNfe(section, section.lastElementChild, intent.purchaseId);
    else section.open = true;
    section.querySelector("summary").focus();
  }
}

async function submitCommand(event) {
  event.preventDefault();
  const command = state.command;
  const controls = ["submit-command", "cancel-dialog", "close-dialog"].map(select);
  const errorNode = select("command-error");
  controls.forEach((control) => { control.disabled = true; });
  try {
    errorNode.textContent = "";
    if (command.catalogType) {
      await submitCatalogCommand(command);
      return;
    }
    if (command.operationalForm) {
      const form = new FormData(select("command-form"));
      const payload = { ...command.initial };
      for (const field of command.fields) {
        if (field.options?.checklist) {
          payload[field.name] = form.getAll(field.name);
          continue;
        }
        const value = form.get(field.name);
        if (field.options?.optional && !value) continue;
        if (field.unpack) { Object.assign(payload, JSON.parse(value)); continue; }
        if (field.jsonArray) {
          let parsed;
          try { parsed = JSON.parse(value); } catch { throw new Error(`Informe JSON válido em "${field.label}".`); }
          if (!Array.isArray(parsed)) throw new Error(`Informe uma lista JSON em "${field.label}".`);
          payload[field.name] = parsed;
          continue;
        }
        if (field.jsonFile) {
          if (!value?.size || value.size > 48 * 1024) throw new Error("Selecione um arquivo JSON de até 48 KiB.");
          let parsed;
          try { parsed = JSON.parse(await value.text()); } catch { throw new Error("O arquivo não contém JSON válido."); }
          if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("O arquivo deve conter um objeto JSON.");
          Object.assign(payload, parsed);
          continue;
        }
        payload[field.name] = field.minor ? asMinor(value) : field.options?.type === "number" ? Number(value) : field.boolean ? value === "true" : value.trim();
      }
      const { purchaseId, saleId, ...input } = payload;
      const path = command.path ?? (saleId ? `/api/sales/${encodeURIComponent(saleId)}/actions/reconcile`
        : `/api/purchases/${encodeURIComponent(purchaseId)}/actions/reconcile`);
      await api(path, command.path ? payload : input, stableKey(command, payload));
      select("command-dialog").close();
      await loadView();
      feedback("Operação registrada.");
      return;
    }
    if (command.manufacturingAction || command.chartAccount) {
      const form = new FormData(select("command-form"));
      let path;
      let payload = { reason: form.get("reason")?.trim() };
      if (command.manufacturingAction) {
        const { bill, manufacturingAction } = command;
        path = "/api/manufacturing/boms";
        if (bill) path += `/${encodeURIComponent(bill.id)}/actions/${manufacturingAction}`;
        else {
          const components = form.get("components").trim().split(/\r?\n/).filter(line => line.trim()).map(line => {
            const parts = line.split(",").map(value => value.trim());
            if (parts.length !== 2 || !/^[1-9]\d*$/.test(parts[1])) throw new Error("Informe cada componente como SKU,quantidade inteira positiva.");
            return { sku: parts[0], quantity: Number(parts[1]) };
          });
          payload = { sku: form.get("sku").trim(), components };
        }
      } else {
        const { account } = command;
        path = "/api/accounting/accounts";
        if (account) path += `/${encodeURIComponent(account.code)}/revisions`;
        payload = { ...payload, name: form.get("name").trim(), parentCode: form.get("parentCode").trim() || null };
        if (account) payload.version = account.version;
        else Object.assign(payload, { code: form.get("code").trim(), type: form.get("type") });
        for (const field of ["postable", "active"]) if (form.has(field)) payload[field] = form.get(field) === "true";
      }
      await api(path, payload, stableKey(command, payload));
      select("command-dialog").close();
      await loadView();
      feedback("Operação registrada.");
      return;
    }
    if (command.action === "register-incoming-nfe") {
      await submitIncomingNfe(command);
      return;
    }
    if (command.inventoryAction) {
      const { inventoryAction: action, count } = command;
      const form = new FormData(select("command-form"));
      const payload = action === "open" ? { sku: form.get("sku") } : action === "submit" ?
        { quantity: Number(form.get("quantity")) } : { reason: form.get("reason").trim() };
      const base = "/api/inventory/counts";
      const path = count ? `${base}/${encodeURIComponent(count.id)}/actions/${action}` : base;
      await api(path, payload, stableKey(command, payload));
      select("command-dialog").close();
      await loadView();
      feedback("Contagem atualizada.");
      return;
    }
    if (command.period) {
      const payload = commandPayload(command.action, select("command-form"));
      const path = `/api/accounting/periods/${encodeURIComponent(command.period)}/actions/${command.action}`;
      const result = await api(path, payload, stableKey(command, { ...payload, period: command.period }));
      const accounting = state.accounting;
      accounting.periods = [...accounting.periods.filter((period) => period.period !== result.period.period), result.period];
      select("command-dialog").close();
      renderAccounting(select("alternate-view"));
      select("alternate-title").focus();
      feedback("Período atualizado.");
      return;
    }
    const payload = (command.sales ? salePayload : commandPayload)(command.action, select("command-form"));
    const endpoint = command.sales ? "/api/sales" : "/api/purchases";
    const path = command.purchase ?
      `${endpoint}/${encodeURIComponent(command.purchase.id)}/actions/${command.action}` : endpoint;
    const result = await api(path, payload, stableKey(command, payload));
    const saved = command.sales ? result.order : result.purchase;
    const collection = command.sales ? state.sales : state.purchases;
    const existing = collection.findIndex((item) => item.id === saved.id);
    if (existing === -1) collection.unshift(saved);
    else collection[existing] = saved;
    select("command-dialog").close();
    feedback("Operação registrada.");
    if (command.sales) {
      state.selectedSale = saved;
      renderAlternate();
      select("detail-title").focus();
    } else {
      state.selected = saved;
      summary();
      renderList();
      renderDetail(true);
    }
  } catch (error) {
    errorNode.textContent = error.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
}

select("search").addEventListener("input", renderList);
document.querySelector(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  select("main").focus();
});
select("create").addEventListener("click", () => openCommand("create", null, state.view === "vendas"));
select("close-dialog").addEventListener("click", () => select("command-dialog").close());
select("cancel-dialog").addEventListener("click", () => select("command-dialog").close());
select("command-dialog").addEventListener("cancel", (event) => {
  if (select("submit-command").disabled) event.preventDefault();
});
select("command-form").addEventListener("submit", submitCommand);
select("persona").addEventListener("change", async (event) => {
  const before = state.actor.id;
  const control = event.currentTarget;
  control.disabled = true;
  state.selectionVersion += 1;
  select("create").disabled = true;
  select("detail").inert = true;
  try {
    const switched = await api("/api/session", { personaId: control.value });
    state.selected = null;
    state.selectedSale = null;
    state.purchases = [];
    state.sales = [];
    state.stock = [];
    state.accounting = null;
    state.accountingPeriod = null;
    state.treasury = null;
    state.bankWorklistSelection = null;
    state.catalog = null;
    renderDetail();
    renderList();
    const session = switched.actor && switched.personas ? switched : await api("/api/session");
    applySession(session);
    await loadView();
    feedback("Perfil alterado.");
  } catch (error) {
    control.value = state.actor?.id ?? before;
    feedback(error.message, true);
  } finally {
    control.disabled = false;
    select("create").disabled = false;
    select("detail").inert = false;
  }
});

window.addEventListener("hashchange", async () => {
  if (!state.actor || select("persona").disabled) return;
  feedback();
  try {
    await loadView();
  } catch (error) {
    feedback(error.message, true);
  }
});

try {
  feedback("Carregando espaço de trabalho…");
  applySession(await api("/api/session"));
  await loadView();
  feedback();
} catch (error) {
  state.loading = false;
  renderList();
  feedback(error.message, true);
}
