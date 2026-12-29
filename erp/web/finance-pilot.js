export function renderBudgets(container, { data, actor, api, element, field, button, makeTable, accountingMoney, openOperationalForm, activityDate }) {
  const base = "/api/budget";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Orçamentos da filial"));
  const { centers } = data;
  const usageOutput = element("section", undefined, "accounting-section");
  usageOutput.setAttribute("aria-live", "polite");
  let usageVersion = 0;
  async function loadUsage(path, params = new URLSearchParams()) {
    const version = ++usageVersion;
    usageOutput.textContent = "Conferindo uso do orçamento…";
    try {
      const usage = await api(path + (params.size ? `?${params}` : ""));
      if (version === usageVersion) renderBudgetUsage(usageOutput, usage, {
        api, element, field, button, makeTable, accountingMoney, activityDate,
      }, path, params, selection => loadUsage(path, selection));
    } catch (error) {
      if (version === usageVersion) usageOutput.textContent = error.message;
    }
  }
  if (actor.role === "budget_manager") {
    heading.append(button("Cadastrar centro de custo", () => openOperationalForm("Cadastrar centro de custo", `${base}/centers`, [
      { name: "code", label: "Código" }, { name: "name", label: "Nome" },
    ])));
    if (centers.length) heading.append(button("Novo orçamento", () => openOperationalForm("Novo orçamento", `${base}/allocations`, [
      { name: "costCenterId", label: "Centro de custo", options: { choices: centers.map(center => [center.id, `${center.code} · ${center.name}`]) } },
      { name: "period", label: "Período", options: { type: "month" } },
      { name: "amountMinor", label: "Limite (R$)", minor: true, options: { inputMode: "decimal" } },
    ])));
  }
  const budgetRow = (budget, center) => {
    const approval = budget.approvalAction;
    let action = "—";
    if (approval?.allowed) {
      action = button("Aprovar", () => openOperationalForm("Aprovar orçamento", `${base}/allocations/${encodeURIComponent(budget.id)}/actions/approve`, [
        { name: "reason", label: "Justificativa" },
      ]));
    } else if (budget.status === "DRAFT" && approval?.blocker === "BUDGET_SEGREGATION") {
      action = "A dotação exige aprovação por outra pessoa";
    } else if (budget.status === "DRAFT" && approval?.blocker === "BUDGET_ACCESS_DENIED") {
      action = "A dotação aguarda parecer do aprovador de orçamento";
    }
    if (budget.status === "APPROVED" && ["budget_manager", "budget_approver", "controller"].includes(actor.role)) action = button("Conferir uso",
      () => loadUsage(`${base}/allocations/${encodeURIComponent(budget.id)}/usage`));
    return [center?.name ?? "—", budget.period, budget.status === "APPROVED" ? "Aprovado" : "Em aprovação",
      ...[budget.amountMinor, budget.reservedMinor, budget.committedMinor, budget.availableMinor].map(value => accountingMoney(value, budget.currency)), action];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar dotações", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da dotação", { optional: true, choices: [
    ["", "Todas"], ["DRAFT", "Em aprovação"], ["APPROVED", "Aprovada"],
  ] }), field("costCenterCode", "Código do centro de custo", { optional: true, maxLength: 32 }),
  field("period", "Competência", { optional: true, type: "month" }),
  field("currency", "Moeda", { optional: true, maxLength: 3 }),
  field("minLimitMinor", "Limite mínimo da dotação em unidades monetárias mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
  field("maxLimitMinor", "Limite máximo da dotação em unidades monetárias mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const results = element("div");
  function show({ budgets: records, centers: selectedCenters, total, nextCursor }, params) {
    const names = new Map(selectedCenters.map(center => [center.id, center]));
    const download = element("a", "Baixar este recorte orçamentário em JSON", "secondary");
    download.href = `${base}/registry/export?${params}`;
    results.replaceChildren(records.length
      ? makeTable(["Centro de custo", "Período", "Situação", "Limite", "Reservado", "Comprometido", "Disponível", "Ações"],
        records.map(budget => budgetRow(budget, names.get(budget.costCenterId))))
      : element("p", "Nenhuma dotação neste recorte.", "empty"), download);
    notice.textContent = `${total} dotações no recorte.`;
    const visit = cursor => {
      const page = new URLSearchParams(params);
      if (cursor) page.set("cursor", cursor);
      else page.delete("cursor");
      void load(page);
    };
    if (params.has("cursor")) results.append(button("Primeira página de dotações", () => visit()));
    if (nextCursor) results.append(button("Próxima página de dotações", () => visit(nextCursor)));
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = "Consultando dotações…";
    try {
      const result = await api(`${base}/registry?${params}`);
      usageVersion += 1;
      usageOutput.replaceChildren();
      show(result, params);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  const initial = new URLSearchParams({ limit: "50", approvalAction: "1" });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams(initial);
    for (const [key, value] of new FormData(form)) {
      const input = value.trim();
      if (input) params.set(key, key === "currency" ? input.toUpperCase() : input);
    }
    void load(params);
  });
  show(data, initial);
  container.replaceChildren(heading, form, notice, results, usageOutput);
  if (["budget_manager", "budget_approver", "controller"].includes(actor.role)) {
    container.append(renderBudgetPeriodUsage({ api, element, field, makeTable, accountingMoney }));
  }
  if (centers.length) {
    const section = element("section", undefined, "accounting-section");
    section.append(element("h3", "Centros de custo"), makeTable(["Código", "Nome"], centers.map(center => [center.code, center.name])));
    container.append(section);
  }
}

function renderBudgetPeriodUsage({ api, element, field, makeTable, accountingMoney }) {
  const path = "/api/budget/period-usage";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Conferir competência", "secondary");
  submit.type = "submit";
  form.append(field("period", "Competência das dotações", { type: "month" }),
    field("compareTo", "Competência de referência", { type: "month", optional: true }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("costCenterCode", "Código do centro de custo", { optional: true, maxLength: 32 }),
    field("byCenter", "Detalhamento", { optional: true, choices: [["", "Por moeda"], ["1", "Por moeda e centro de custo"]] }), submit);
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  const amounts = [["Limite", "approvedMinor"], ["Reservado", "reservedMinor"], ["Comprometido", "committedMinor"],
    ["Disponível", "availableMinor"], ["Liberado", "releasedMinor"], ["Faturado", "invoicedMinor"], ["Pago", "paidMinor"],
    ["A pagar", "openPayableMinor"], ["Notas bloqueadas", "blockedInvoiceMinor"]];
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const params = new URLSearchParams({ period: data.get("period") });
    if (data.get("compareTo")) params.set("compareTo", data.get("compareTo"));
    const currency = data.get("currency").trim().toUpperCase();
    if (currency) params.set("currency", currency);
    const center = data.get("costCenterCode").trim().toUpperCase();
    if (center) params.set("costCenterCode", center);
    if (data.get("byCenter")) params.set("byCenter", "1");
    submit.disabled = true;
    result.textContent = "Conferindo a execução da competência…";
    try {
      const report = await api(`${path}?${params}`);
      const download = element("a", "Baixar execução da competência em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      const headers = ["Moeda", "Dotações", ...amounts.map(([label]) => label), "Vínculos divergentes"];
      const values = row => [row.currency, row.budgetCount, ...amounts.map(([, key]) => accountingMoney(row[key], row.currency)), row.mismatchCount];
      const centerTable = rows => makeTable(["Centro de custo", ...headers], rows.map(row =>
        [`${row.costCenterCode} · ${row.costCenterName}`, ...values(row)]));
      result.replaceChildren(report.currencies.length
        ? makeTable(headers, report.currencies.map(values)) : element("p", "Nenhuma dotação aprovada neste recorte."));
      if (report.centers?.length) result.append(centerTable(report.centers));
      if (report.comparison) {
        const { period, currencies, differences, centers, centerDifferences } = report.comparison;
        result.append(element("h4", `Competência de referência · ${period}`), currencies.length
          ? makeTable(headers, currencies.map(values)) : element("p", "Nenhuma dotação aprovada na referência para os filtros aplicados."));
        if (centers?.length) result.append(centerTable(centers));
        if (differences.length) result.append(element("h4", `Variação de ${period} a ${report.period}`),
          makeTable(headers, differences.map(values)));
        if (centerDifferences?.length) result.append(centerTable(centerDifferences));
      }
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("summary", "Execução orçamentária por competência"), form, result);
  return section;
}

function renderBudgetUsage(output, { budget, totals, allocations, nextCursor, filteredCount, filteredSummary }, {
  api, element, field, button, makeTable, accountingMoney, activityDate,
}, path, params, load) {
  const display = value => accountingMoney(value, budget.currency);
  const columns = [["Reservado", "reservedMinor"], ["Comprometido", "committedMinor"], ["Faturado", "invoicedMinor"], ["Pago", "paidMinor"],
    ["Em aberto", "openPayableMinor"], ["Fatura bloqueada", "blockedInvoiceMinor"], ["Diferença faturado − comprometido", "varianceMinor"]];
  const states = { RESERVED: "Reservada", COMMITTED: "Comprometida", RELEASED: "Liberada" };
  const releaseReasons = { amend: "Revisão da compra", reject: "Rejeição da compra", cancel: "Cancelamento da compra" };
  const sourceLabel = match => match == null ? "Não se aplica" : match ? "Sim" : "Divergente";
  const dossier = element("div");
  let selected = 0;
  const dossierButton = row => button("Ver histórico", async () => {
    const revision = ++selected;
    const dossierPath = `${path}/purchases/${encodeURIComponent(row.purchaseId)}/revisions/${row.revision}`;
    dossier.textContent = "Consultando histórico de alocação…";
    try {
      const { allocation } = await api(dossierPath);
      if (revision !== selected) return;
      const history = [["Reserva", allocation.reservedBy, activityDate(allocation.reservedAt), "—"]];
      if (allocation.committedAt) history.push(["Compromisso", allocation.committedBy, activityDate(allocation.committedAt), "—"]);
      if (allocation.releasedAt) history.push(["Liberação", allocation.releasedBy, activityDate(allocation.releasedAt), releaseReasons[allocation.releaseAction]]);
      const download = element("a", "Baixar dossiê da alocação em JSON", "secondary");
      download.href = `${dossierPath}/export`;
      dossier.replaceChildren(element("h4", `Compra ${allocation.purchaseId} · revisão ${allocation.revision}`),
        makeTable(["Etapa", "Autor", "Registrada em", "Motivo da liberação"], history), download);
    } catch (error) {
      if (revision === selected) dossier.textContent = error.message;
    }
  });
  output.replaceChildren(element("h3", `${budget.costCenterCode} · ${budget.period}`),
    makeTable(["Limite", "Disponível", "Liberado", ...columns.map(([label]) => label)], [[display(budget.amountMinor), display(totals.availableMinor),
      display(totals.releasedMinor), ...columns.map(([, key]) => display(totals[key]))]]));
  if (totals.mismatchCount) output.append(element("p", `${totals.mismatchCount} vínculo(s) exigem conferência de origem.`));
  output.append(renderBudgetInvoiceLedger(budget, { api, element, field, button, makeTable, accountingMoney }));
  const form = element("form", undefined, "filter");
  const search = element("button", "Consultar alocações", "secondary");
  search.type = "submit";
  form.append(field("status", "Situação da alocação", { optional: true,
    choices: [["", "Todas"], ...Object.entries(states)], value: params.get("status") ?? "" }),
    field("purchaseId", "UUID da compra", { optional: true, maxLength: 36, value: params.get("purchaseId") ?? "" }),
    field("sourceStatus", "Vínculo de origem", { optional: true, value: params.get("sourceStatus") ?? "", choices: [
      ["", "Todos"], ["MATCHED", "Conferido"], ["DIVERGENT", "Divergente"], ["NOT_APPLICABLE", "Não se aplica"],
    ] }),
    field("minAmountMinor", "Valor mínimo alocado (unidades monetárias mínimas)",
      { optional: true, inputMode: "numeric", maxLength: 30, value: params.get("minAmountMinor") ?? "" }),
    field("maxAmountMinor", "Valor máximo alocado (unidades monetárias mínimas)",
      { optional: true, inputMode: "numeric", maxLength: 30, value: params.get("maxAmountMinor") ?? "" }), search);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selected = new URLSearchParams(params);
    selected.delete("cursor");
    for (const [key, input] of new FormData(form)) {
      const value = input.trim();
      if (value) selected.set(key, value);
      else selected.delete(key);
    }
    if (["status", "purchaseId", "sourceStatus", "minAmountMinor", "maxAmountMinor"].some(key => selected.has(key))) selected.set('filteredSummary', '1');
    else selected.delete('filteredSummary');
    void load(selected);
  });
  output.append(element("p", "Os totais incluem todas as alocações da dotação."), form);
  if (filteredCount !== undefined) output.append(element("p", `${filteredCount} alocações no recorte.`));
  if (filteredSummary?.length) output.append(makeTable(["Situação no recorte", "Alocações", "Valor alocado", "Vínculos divergentes"],
    filteredSummary.map(row => [states[row.status], row.allocationCount, display(row.amountMinor), row.mismatchCount])));
  if (allocations.length) output.append(makeTable(["Compra", "Revisão", "Situação", "Alocação", ...columns.slice(2).map(([label]) => label), "Vínculo conferido", "Ações"],
    allocations.map(row => [row.purchaseId, row.revision, states[row.status] ?? row.status, display(row.amountMinor),
      ...columns.slice(2).map(([, key]) => row[key] == null ? "—" : display(row[key])), sourceLabel(row.sourceMatches), dossierButton(row)])), dossier);
  else output.append(element("p", "Nenhuma alocação nesta página."));
  const navigation = element("div", undefined, "filter");
  if (params.has("cursor")) {
    const firstPage = new URLSearchParams(params);
    firstPage.delete("cursor");
    navigation.append(button("Primeira página", () => load(firstPage)));
  }
  if (nextCursor) {
    const nextPage = new URLSearchParams(params);
    nextPage.set("cursor", nextCursor);
    navigation.append(button("Próximas alocações", () => load(nextPage)));
  }
  const download = element("a", "Baixar página da execução orçamentária em JSON", "secondary");
  download.href = `${path}/export${params.size ? `?${params}` : ""}`;
  download.download = "execucao-orcamentaria.json";
  navigation.append(download);
  output.append(navigation);
}

function renderBudgetInvoiceLedger(budget, { api, element, field, button, makeTable, accountingMoney }) {
  const path = `/api/budget/allocations/${encodeURIComponent(budget.id)}/invoice-ledger`;
  const section = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar pendências", "secondary");
  submit.type = "submit";
  const labels = { MATCHED: "Totais conferidos", MISSING: "Lançamento vigente ausente", MISMATCH: "Lançamento divergente" };
  const lineLabels = { MATCHED: "Partidas conferem com a origem", MISMATCH: "Partidas divergem da origem",
    UNAVAILABLE: "Partidas de origem indisponíveis", NOT_POSTED: "Lançamento vigente ausente" };
  form.append(
    field("exceptionStatus", "Situação da pendência", { optional: true,
      choices: [["", "Todas"], ["MISSING", labels.MISSING], ["MISMATCH", labels.MISMATCH]] }),
    field("minInvoiceMinor", "Valor mínimo da nota (unidades monetárias mínimas)", { optional: true, inputMode: "numeric" }),
    field("maxInvoiceMinor", "Valor máximo da nota (unidades monetárias mínimas)", { optional: true, inputMode: "numeric" }),
    submit,
  );
  const money = value => accountingMoney(value, budget.currency);
  function selection() {
    const query = new URLSearchParams({ limit: "50", expenseDetails: "1" });
    const values = new FormData(form);
    for (const name of ["exceptionStatus", "minInvoiceMinor", "maxInvoiceMinor"]) {
      const value = values.get(name);
      if (value) query.set(name, value);
    }
    return query;
  }
  async function load(query = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Conferindo as notas da dotação com o razão…";
    try {
      const report = await api(`${path}?${query}`);
      output.replaceChildren(report.summary.length ? makeTable(["Conferência", "Notas", "Valor das notas"],
        report.summary.map(row => [labels[row.status], row.count, money(row.invoiceMinor)]))
        : element("p", "Nenhuma nota vigente em compras com vínculo conferido."));
      if (report.unverifiedPurchaseCount !== "0") output.append(element("p",
        `${report.unverifiedPurchaseCount} compra(s) comprometida(s) aguardam a conferência do vínculo.`));
      if (report.lineVerification.length) output.append(makeTable(["Conferência das partidas", "Notas"],
        report.lineVerification.map(row => [lineLabels[row.status], row.count])));
      if (report.balances.length) output.append(makeTable(["Competência do razão", "Conta", "Débito", "Crédito", "Movimento líquido"],
        report.balances.map(row => [row.period, row.account, ...[row.debitMinor, row.creditMinor, row.netMinor].map(money)])));
      const expenseEvidence = report.expenseEvidence;
      output.append(element("h4", "Despesas com partidas conferidas"));
      if (expenseEvidence.balances.length) output.append(makeTable(["Competência do razão", "Conta de despesa", "Notas", "Débito", "Crédito", "Despesa líquida"],
        expenseEvidence.balances.map(row => [row.period, row.account, row.invoiceCount, ...[row.debitMinor, row.creditMinor, row.netMinor].map(money)])));
      else output.append(element("p", "Nenhuma partida de despesa conferida com a origem."));
      if (expenseEvidence.unavailableSourceCount !== "0") output.append(element("p",
        `${expenseEvidence.unavailableSourceCount} nota(s) com totais conferidos têm partidas de origem indisponíveis.`));
      if (report.exceptions.length) output.append(makeTable(["Compra", "Revisão", "Nota", "Valor", "Lançamento", "Conferência", "Partidas"],
        report.exceptions.map(row => [row.purchaseId, row.revision, row.invoiceId, money(row.invoiceMinor), row.ledgerEntryId ?? "—",
          labels[row.status], lineLabels[row.lineStatus]])));
      output.append(element("p", `${report.filteredCount} nota(s) com pendência neste recorte.`));
      const download = element("a", "Baixar conferência das notas em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.append(download);
      if (query.has("cursor")) output.append(button("Primeira página", () => {
        const first = new URLSearchParams(query);
        first.delete("cursor");
        void load(first);
      }));
      if (report.nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(query);
        next.set("cursor", report.nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  section.append(element("summary", "Conferir partidas das notas vinculadas"), form, output);
  return section;
}

export function renderFixedAssets(container, {
  data, actor, api, element, field, button, makeTable, accountingMoney, openOperationalForm, initialMonth, activityDate,
}) {
  const base = "/api/assets";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Ativos patrimoniais"));
  const createButton = actor.role === "asset_registrar" ? button("Cadastrar ativo", () => openOperationalForm("Cadastrar ativo patrimonial", base, [
    { name: "assetTag", label: "Identificação patrimonial" }, { name: "name", label: "Nome do ativo" },
    { name: "acquisitionDate", label: "Data de aquisição", options: { type: "date" } },
    { name: "acquisitionAmountMinor", label: "Valor de aquisição (R$)", minor: true, options: { inputMode: "decimal" } },
    { name: "residualAmountMinor", label: "Valor residual (R$)", minor: true, options: { inputMode: "decimal", optional: true } },
    { name: "usefulLifeMonths", label: "Vida útil em meses", options: { type: "number", min: 1 } },
  ])) : null;
  if (createButton) heading.append(createButton);
  const detail = element("section", undefined, "accounting-section");
  detail.setAttribute("aria-live", "polite");
  const states = { DRAFT: "Rascunho", ACTIVE: "Ativo", DISPOSED: "Baixado" };
  const historyActions = { create: "Cadastro", activate: "Ativação", dispose: "Baixa" };
  const postingStates = { PENDING: "Em revisão", APPROVED: "Contabilizada", REJECTED: "Rejeitada" };
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  let selection = 0;
  function showPurchaseAcquisition(asset, path) {
    ++selection;
    const form = element("form", undefined, "filter");
    const submit = element("button", "Conferir item da nota", "secondary");
    submit.type = "submit";
    form.append(field("purchaseId", "UUID do pedido de compra", { maxLength: 36 }),
      field("invoiceId", "Identificador da nota registrada", { maxLength: 120 }),
      field("sku", "SKU do item da nota", { maxLength: 120 }), submit);
    const result = element("div");
    result.setAttribute("role", "status");
    const blockers = {
      PURCHASE_INVENTORY_RECLASSIFICATION_REQUIRED: "A incorporação depende da reclassificação contábil e da movimentação do estoque da compra.",
      ASSET_NOT_ACTIVE: "O ativo precisa estar em uso.",
      ASSET_ACQUISITION_EXISTS: "O ativo já tem aquisição em revisão ou contabilizada.",
      INVOICE_NOT_POSTED: "A nota não está contabilizada.",
      INVOICE_LEDGER_UNAVAILABLE: "O lançamento original da nota está indisponível ou estornado.",
      CURRENCY_MISMATCH: "A moeda do item difere da moeda de aquisição.",
      AMOUNT_MISMATCH: "O valor do item difere do valor de aquisição.",
      MULTIPLE_UNITS: "O item deve corresponder a uma unidade para a conferência deste ativo.",
    };
    const invoiceStates = { OPEN: "Em aberto", PARTIALLY_PAID: "Pagamento parcial", PAID: "Paga", BLOCKED: "Bloqueada", REVERSED: "Estornada" };
    form.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      result.textContent = "Consultando a compra…";
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
      try {
        const report = await api(`${path}?${params}`);
        const { source } = report;
        const issues = element("ul");
        issues.append(...report.blockers.map(code => element("li", blockers[code] ?? code)));
        const download = element("a", "Baixar pré-conferência em JSON", "secondary");
        params.set("download", "1");
        download.href = `${path}?${params}`;
        result.replaceChildren(makeTable(["Nota", "SKU", "Quantidade", "Situação", "Valor do item", "Valor do ativo", "Lançamento da nota"],
          [[source.invoiceId, source.sku, source.quantity, invoiceStates[source.invoiceStatus] ?? source.invoiceStatus,
            accountingMoney(source.amountMinor, source.currency), accountingMoney(report.asset.amountMinor, report.asset.currency),
            source.ledgerEntryId ? `${source.ledgerEntryId} · ${source.ledgerPeriod}` : "—"]]), issues, download);
      } catch (error) { result.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    detail.replaceChildren(element("h3", `Conferência de aquisição por compra · ${asset.assetTag}`), form, result);
  }
  function showSaleDisposal(asset, path) {
    const current = ++selection;
    const form = element("form", undefined, "filter");
    const submit = element("button", "Conferir fatura de venda", "secondary");
    submit.type = "submit";
    form.append(field("saleId", "UUID do pedido de venda", { maxLength: 36 }),
      field("invoiceId", "Identificador da fatura", { maxLength: 120 }),
      field("shipmentId", "Identificador da expedição", { maxLength: 120 }),
      field("sku", "SKU do item faturado", { maxLength: 120 }), submit);
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    const labels = {
      DISPOSAL_REVENUE_NOT_LINKED: "O vínculo formal entre o ativo e a venda ainda precisa ser comprovado.",
      ASSET_DISPOSAL_NOT_RECORDED: "A baixa operacional ainda está pendente.",
      ASSET_DISPOSAL_ACQUISITION_REQUIRED: "A aquisição contábil do ativo ainda precisa ser conferida.",
      ASSET_DISPOSAL_DEPRECIATION_REQUIRED: "A depreciação anterior à baixa está incompleta ou divergente.",
      ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS: "As contas de ativo e depreciação acumulada precisam de conferência.",
      ASSET_DISPOSAL_EXISTS: "Há baixa contábil em revisão ou efetivada para o ativo.",
      CURRENCY_MISMATCH: "O item faturado e o ativo têm moedas diferentes.",
      MULTIPLE_UNITS: "Selecione um item de uma única unidade.",
      ITEM_RETURNED: "O item tem devolução registrada.",
      INVOICE_LEDGER_UNAVAILABLE: "O lançamento da fatura está ausente, estornado ou diverge do total faturado.",
      PERIOD_MISMATCH: "A competência da fatura diverge da competência da baixa.",
    };
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
      submit.disabled = true;
      output.textContent = "Conferindo a fatura e a base patrimonial…";
      try {
        const report = await api(`${path}?${params}`);
        if (selection !== current) return;
        const { source } = report;
        const issues = element("ul");
        issues.append(...report.blockers.map(code => element("li", labels[code] ?? code)));
        const amount = (value, currency) => value === null ? "—" : accountingMoney(value, currency);
        const download = element("a", "Baixar pré-conferência em JSON", "secondary");
        params.set("download", "1");
        download.href = `${path}?${params}`;
        output.replaceChildren(makeTable(["Fatura", "Expedição", "SKU", "Unidades", "Devolvidas", "Valor do item",
          "Valor contábil do ativo", "Resultado hipotético", "Razão da fatura"], [[source.invoiceId, source.shipmentId,
          source.sku, source.quantity, source.returnedQuantity, amount(source.amountMinor, source.currency),
          amount(report.asset.carryingMinor, report.asset.currency), amount(report.resultMinor, report.asset.currency),
          source.ledger ? `${source.ledger.id} · ${source.ledger.period}` : "—"]]), issues, download);
      } catch (error) { if (selection === current) output.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    detail.replaceChildren(element("h3", `Conferência de alienação por venda · ${asset.assetTag}`), form, output);
  }
  async function showDisposalPreview(asset, postingPath) {
    const current = ++selection;
    const path = `${postingPath}/preview`;
    detail.textContent = "Conferindo a base da baixa sem receita…";
    try {
      const report = await api(path);
      if (selection !== current) return;
      const status = { BASIS_READY: "Base patrimonial conferida", BLOCKED: "Base com pendências", PENDING_REVIEW: "Aguardando revisão",
        POSTED: "Baixa registrada no razão", MATCHED: "Conferida", MISSING: "Ausente", PENDING: "Em revisão",
        MISMATCH: "Divergente", UNEXPECTED: "Fora da projeção", OPEN: "Aberta", CLOSED: "Fechada",
        NOT_REGISTERED: "Ainda sem registros", POLICY_MISSING: "Calendário ausente", NOT_APPLICABLE: "—" };
      const descriptions = {
        ASSET_DISPOSAL_NOT_RECORDED: "Registre a baixa operacional do ativo.",
        ASSET_DISPOSAL_ACQUISITION_REQUIRED: "Conclua a contabilização da aquisição.",
        ASSET_DISPOSAL_DEPRECIATION_REQUIRED: "Conclua ou corrija as competências de depreciação listadas.",
        ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS: "Confira as contas de ativo e de depreciação acumulada.",
        ACCOUNTING_PERIOD_CLOSED: "A competência de baixa está fechada.",
        ACCOUNTING_POLICY_MISSING: "A empresa precisa de um calendário contábil.",
      };
      const download = element("a", "Baixar pré-conferência em JSON", "secondary");
      download.href = `${path}?download=1`;
      const amount = (value, currency = asset.currency) => value == null ? "—" : accountingMoney(value, currency);
      const issues = element("ul");
      issues.append(...report.blockers.map(code => element("li", descriptions[code] ?? code)));
      const periods = report.depreciation.periods.map(row => {
        const dossier = row.posting ? element("a", "Baixar dossiê") : "—";
        if (row.posting) {
          dossier.href = `${base}/${encodeURIComponent(asset.id)}/depreciation/${encodeURIComponent(row.posting.id)}/export`;
          dossier.setAttribute("aria-label", `Baixar dossiê da depreciação de ${row.period}`);
        }
        return [row.period, status[row.status], amount(row.expectedMinor), amount(row.posting?.amount, row.posting?.currency),
          row.posting?.account ?? "—", dossier];
      });
      detail.replaceChildren(element("h3", `Conferência de baixa sem receita · ${asset.assetTag}`), element("p", status[report.status]));
      if (report.blockers.length) detail.append(issues);
      detail.append(makeTable(["Competência da baixa", "Calendário", "Aquisição", "Depreciação acumulada", "Valor contábil"],
        [[report.period.value ?? "—", status[report.period.status], status[report.acquisition.status],
          amount(report.depreciation.accumulatedMinor), amount(report.carryingMinor)]]));
      if (report.lossAccountRequired && report.status !== "POSTED") detail.append(element("p", "A solicitação exige uma conta de perda pelo valor contábil remanescente."));
      if (periods.length) detail.append(makeTable(["Competência", "Conferência", "Valor projetado", "Valor registrado", "Conta acumulada", "Evidência"], periods));
      detail.append(download);
    } catch (error) { if (selection === current) detail.textContent = error.message; }
  }
  function showAssetSnapshot(asset, path, { title, url, filename, linkLabel, render, initialCutoff }) {
    const current = ++selection;
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar", "secondary");
    submit.type = "submit";
    form.append(field("asOf", "Registrado até (UTC)", { type: "date", optional: true, value: initialCutoff ?? "" }), submit);
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    async function load() {
      if (submit.disabled) return;
      submit.disabled = true;
      output.textContent = "Consultando ativo…";
      const asOf = new FormData(form).get("asOf");
      const query = asOf ? `?${new URLSearchParams({ asOf })}` : "";
      try {
        const record = await api(`${path}${url}${query}`);
        if (selection !== current) return;
        const download = element("a", linkLabel, "secondary");
        download.href = `${path}${url}/export${query}`;
        download.download = filename;
        output.replaceChildren(...(asOf ? [element("p", `Registros até o fim de ${asOf} (UTC).`)] : []),
          ...render(record), download);
      } catch (error) { if (selection === current) output.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      void load();
    });
    detail.replaceChildren(element("h3", `${title} · ${asset.assetTag}`), form, output);
    void load();
  }
  const assetRow = (asset, asOf) => {
    const path = `${base}/${encodeURIComponent(asset.id)}`;
    const controls = element("div", undefined, "filter");
    if (!asOf && ["asset_manager", "accounting_manager"].includes(actor.role)) controls.append(button("Conferir aquisição por compra",
      () => showPurchaseAcquisition(asset, `${path}/acquisition/purchase-preview`)));
    if (!asOf && asset.status === "DISPOSED" && ["asset_manager", "accounting_manager"].includes(actor.role)) {
      controls.append(button("Conferir baixa sem receita", () => showDisposalPreview(asset, `${path}/disposal`)));
      controls.append(button("Conferir alienação por venda", () => showSaleDisposal(asset, `${path}/disposal/sale-preview`)));
    }
    controls.append(button("Ver histórico patrimonial", () => showAssetSnapshot(asset, path, {
      title: "Histórico patrimonial", url: "", filename: "dossie-cadastro-patrimonial.json", linkLabel: "Baixar dossiê patrimonial em JSON",
      initialCutoff: asOf,
      render: ({ asset: record }) => [element("p", `Situação: ${states[record.status]}.`),
        record.history.length ? makeTable(["Ação", "Data efetiva", "Registrada em", "Situação anterior", "Nova situação", "Autor", "Justificativa"],
          record.history.map(event => [
            historyActions[event.action] ?? event.action, event.effectiveDate, activityDate(event.occurredAt),
            states[event.previousStatus] ?? "—", states[event.nextStatus] ?? "—", event.actorId, event.reason ?? "—",
          ])) : element("p", "Nenhum evento patrimonial no recorte.")],
    })));
    if (asset.status !== "DRAFT") controls.append(button("Ver projeção", () => showAssetSnapshot(asset, path, {
      title: "Projeção de depreciação", url: "/schedule", filename: "cronograma-depreciacao.json", linkLabel: "Baixar cronograma em JSON",
      initialCutoff: asOf,
      render: ({ schedule }) => [schedule.periods.length ? makeTable(["Período", "Depreciação", "Acumulada", "Valor projetado"],
        schedule.periods.map(period => [period.period,
          ...[period.depreciationMinor, period.accumulatedDepreciationMinor, period.projectedBookValueMinor].map(value => accountingMoney(value, schedule.currency)),
        ])) : element("p", "Nenhum período de depreciação no recorte.")],
    })));
    const postingKinds = asset.status === "DISPOSED" ? ["depreciation", "acquisition", "disposal"] : ["depreciation", "acquisition"];
    if (!asOf && asset.status !== "DRAFT" && ["asset_manager", "accounting_manager"].includes(actor.role)) for (const kind of postingKinds) {
      const acquisition = kind === "acquisition";
      const disposal = kind === "disposal";
      const diagnoseReview = acquisition || disposal;
      const label = { depreciation: "Depreciação contábil", acquisition: "Capitalização por aporte", disposal: "Baixa contábil" }[kind];
      controls.append(button(label, async () => {
        const current = ++selection;
        const postingPath = `${path}/${kind}`;
        detail.textContent = "Consultando contabilizações…";
        try {
          const registry = await api(`${postingPath}${diagnoseReview ? "?reviewActions=1" : ""}`);
          if (selection !== current) return;
          detail.replaceChildren(element("h3", `${label} · ${asset.assetTag}`));
          const alreadyRequested = registry.postings.some(row => row.status !== "REJECTED");
          const canRequest = kind === "depreciation" || (!alreadyRequested && (disposal || asset.status === "ACTIVE"));
          let requestButton;
          if (actor.role === "asset_manager" && canRequest) {
            const title = disposal ? "Solicitar baixa contábil" : acquisition ? "Solicitar capitalização por aporte" : "Solicitar depreciação do mês";
            const fields = disposal ? [
              { name: "lossAccount", label: "Conta de perda, se houver valor residual a baixar", options: { optional: true } },
            ] : acquisition ? [
              { name: "sourceReference", label: "Referência do documento de aporte", options: { maxLength: 120 } },
              { name: "debitAccount", label: "Código da conta do ativo" }, { name: "creditAccount", label: "Código da conta de patrimônio líquido" },
            ] : [
              { name: "period", label: "Competência", options: { type: "month", value: initialMonth } },
              { name: "debitAccount", label: "Código da conta de despesa de depreciação" },
              { name: "creditAccount", label: "Código da conta de depreciação acumulada" },
            ];
            requestButton = button(title, () => openOperationalForm(title, postingPath, [...fields, reason],
              disposal ? "Use para baixa sem receita de alienação. O cálculo considera a capitalização e a depreciação contabilizada." :
                acquisition ? `Use o documento do aporte ocorrido em ${asset.acquisitionDate}.` : "A revisão usa o valor da projeção na competência indicada.",
              acquisition ? { sourceType: "CAPITAL_CONTRIBUTION" } : {}));
            detail.append(requestButton);
          }
          const postingForm = element("form", undefined, "filter");
          const postingSubmit = element("button", "Consultar lançamentos", "secondary");
          postingSubmit.type = "submit";
          postingForm.append(field("status", "Situação do lançamento", { optional: true, choices: [["", "Todas"], ...Object.entries(postingStates)] }));
          if (kind === "depreciation") postingForm.append(field("period", "Competência", { type: "month", optional: true }));
          postingForm.append(field("asOf", "Situação até (UTC)", { type: "date", optional: true }));
          postingForm.append(postingSubmit);
          const result = element("div");
          const notice = element("p");
          notice.setAttribute("role", "status");
          detail.append(postingForm, notice, result);
          const postingRow = (posting, historical) => {
            const actions = element("div", undefined, "filter");
            const download = element("a", historical ? "Baixar dossiê atual em JSON" : "Baixar dossiê do lançamento em JSON", "secondary");
            download.href = `${postingPath}/${encodeURIComponent(posting.id)}/export?check=1`;
            actions.append(download);
            if (!historical && posting.status === "APPROVED") {
              const check = element("details");
              const checkOutput = element("p");
              checkOutput.setAttribute("role", "status");
              check.append(element("summary", "Conferir com o razão"), checkOutput);
              check.addEventListener("toggle", async () => {
                if (!check.open || check.dataset.loading || check.dataset.loaded) return;
                check.dataset.loading = "true";
                checkOutput.textContent = "Consultando lançamento…";
                try {
                  const { ledgerCheck } = await api(download.href);
                  const fields = { PERIOD: "competência", CURRENCY: "moeda", LINES: "partidas", REVERSED: "estorno registrado" };
                  const labels = { MATCHED: "Lançamento confere com a proposta.", MISSING: "Lançamento vinculado ausente no razão.",
                    DIVERGENT: `Diferenças no lançamento: ${ledgerCheck.differences.map(field => fields[field]).join(", ")}.` };
                  const reversal = ledgerCheck.reversalEvidence;
                  checkOutput.textContent = reversal
                    ? `${labels[ledgerCheck.status]} Estorno mais recente no razão ${reversal.id} · ${reversal.period} · ${activityDate(reversal.occurredAt)}.`
                    : labels[ledgerCheck.status];
                  check.dataset.loaded = "true";
                } catch (error) { checkOutput.textContent = error.message; }
                finally { delete check.dataset.loading; }
              });
              actions.append(check);
            }
            if (!historical && actor.role === "accounting_manager" && posting.status === "PENDING") {
              for (const [decision, command] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
                const action = posting.reviewActions?.[decision];
                if (action?.allowed ?? (!diagnoseReview && posting.createdBy !== actor.id)) {
                  actions.append(button(command, () => openOperationalForm(
                    `${command} lançamento`, `${postingPath}/${encodeURIComponent(posting.id)}/review`, [reason], "", { decision },
                  )));
                }
              }
              const blocker = posting.reviewActions?.approve.blocker;
              if (blocker) actions.append(element("p", `Aprovação indisponível. ${blocker.message}`));
            }
            const amount = value => accountingMoney(value, posting.currency);
            const figures = disposal ? [posting.disposalDate, amount(posting.acquisitionMinor), amount(posting.accumulatedMinor), amount(posting.carryingMinor),
              posting.assetAccount, posting.accumulatedAccount ?? "—", posting.lossAccount ?? "—"] : [
              ...(acquisition ? [posting.acquisitionDate, posting.sourceReference] : [posting.period]), amount(posting.amountMinor), posting.debitAccount, posting.creditAccount,
            ];
            return [...figures,
              postingStates[posting.status], posting.reviewReason ?? posting.reason, posting.postedEntryId ?? "—", actions];
          };
          const columns = disposal ? ["Data da baixa", "Custo", "Depreciação acumulada", "Valor contábil", "Conta do ativo", "Conta de depreciação", "Conta de perda"]
            : [...(acquisition ? ["Data de aquisição", "Documento de aporte"] : ["Competência"]), "Valor", "Débito", "Crédito"];
          const dossier = {
            depreciation: ["depreciação", "depreciacao"], acquisition: ["aquisição", "aquisicao"], disposal: ["baixa", "baixa"],
          }[kind];
          function show({ postings, truncated, asOf }, query = "") {
            if (requestButton) requestButton.hidden = Boolean(asOf);
            const download = element("a", `Baixar dossiê de ${dossier[0]} em JSON`, "secondary");
            download.href = `${postingPath}/export${query}`;
            download.download = `dossie-${dossier[1]}-patrimonial.json`;
            result.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []),
              postings.length ? makeTable([...columns, "Situação", "Justificativa", "Lançamento", "Ações"], postings.map(posting => postingRow(posting, Boolean(asOf))))
              : element("p", "Nenhuma solicitação de contabilização neste recorte."));
            if (truncated) result.append(element("p", "Exibindo as solicitações mais recentes."));
            result.append(download);
          }
          postingForm.addEventListener("submit", async event => {
            event.preventDefault();
            if (postingSubmit.disabled) return;
            postingSubmit.disabled = true;
            const params = new URLSearchParams([...new FormData(postingForm)].filter(([, value]) => value));
            const query = params.size ? `?${params}` : "";
            if (diagnoseReview) params.set("reviewActions", "1");
            notice.textContent = "Consultando contabilizações…";
            try {
              const report = await api(`${postingPath}${params.size ? `?${params}` : ""}`);
              if (selection === current) {
                show(report, query);
                notice.textContent = "";
              }
            } catch (error) {
              if (selection === current) notice.textContent = error.message;
            } finally {
              postingSubmit.disabled = false;
            }
          });
          show(registry);
        } catch (error) { if (selection === current) detail.textContent = error.message; }
      }));
    }
    if (!asOf && actor.role === "asset_manager" && asset.status !== "DISPOSED") {
      const action = asset.status === "DRAFT" ? "activate" : "dispose";
      const title = action === "activate" ? "Ativar ativo" : "Registrar baixa";
      controls.append(button(title, () => openOperationalForm(title, `${path}/actions/${action}`, [
        { name: "effectiveDate", label: "Data efetiva", options: { type: "date", min: asset.activationDate ?? asset.acquisitionDate } },
        { name: "reason", label: "Justificativa" },
      ])));
    }
    return [asset.assetTag, asset.name, asset.acquisitionDate, accountingMoney(asset.acquisitionAmountMinor, asset.currency), states[asset.status], controls];
  };
  function renderAssets({ assets, total, nextCursor, acquisitionSummary, asOf }, query) {
    if (createButton) createButton.hidden = Boolean(asOf);
    const download = element("a", "Baixar cadastro patrimonial em JSON", "secondary");
    download.href = `${base}/export?${query}`;
    result.replaceChildren(assets.length
      ? makeTable(["Identificação", "Ativo", "Aquisição", "Valor", "Situação", "Ações"], assets.map(asset => assetRow(asset, asOf)))
      : element("p", "Nenhum ativo nesta consulta.", "empty"), download);
    if (acquisitionSummary?.length) result.prepend(makeTable(["Moeda", "Ativos no recorte", "Custo de aquisição", "Valor residual"],
      acquisitionSummary.map(row => [row.currency, row.assetCount, accountingMoney(row.acquisitionAmountMinor, row.currency),
        accountingMoney(row.residualAmountMinor, row.currency)])));
    notice.textContent = `${total} ativos no recorte. ${assets.length} nesta página.${asOf ? ` Registros até o fim de ${asOf} (UTC).` : ""}`;
    const visit = cursor => {
      const page = new URLSearchParams(query);
      if (cursor) page.set("cursor", cursor);
      else page.delete("cursor");
      void loadAssets(page);
    };
    if (query.has("cursor")) result.append(button("Primeira página", () => visit()));
    if (nextCursor) result.append(button("Próxima página", () => visit(nextCursor)));
  }
  const form = element("form", undefined, "filter");
  const search = element("button", "Consultar ativos", "secondary");
  search.type = "submit";
  form.append(field("q", "Nome ou identificação patrimonial", { optional: true, maxLength: 160 }),
    field("status", "Situação do ativo", { choices: [["", "Todas"], ...Object.entries(states)], optional: true }),
    field("acquiredFrom", "Aquisição a partir de", { type: "date", optional: true }),
    field("acquiredTo", "Aquisição até", { type: "date", optional: true }),
    field("asOf", "Situação registrada até (UTC)", { type: "date", optional: true }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }), search);
  const result = element("section");
  const notice = element("p");
  notice.setAttribute("role", "status");
  async function loadAssets(query) {
    if (search.disabled) return;
    search.disabled = true;
    notice.textContent = "Consultando ativos…";
    try {
      const page = await api(`${base}?${query}`);
      selection += 1;
      detail.replaceChildren();
      renderAssets(page, query);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      search.disabled = false;
    }
  }
  const assetPageSize = "50";
  form.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    if (query.has("currency")) query.set("currency", query.get("currency").toUpperCase());
    query.set("limit", assetPageSize);
    void loadAssets(query);
  });
  renderAssets(data, new URLSearchParams({ limit: assetPageSize }));
  container.replaceChildren(heading, renderAssetDepreciationCoverage({ api, element, field, button, makeTable, accountingMoney, initialMonth }),
    form, notice, result, detail);
}

function renderAssetDepreciationCoverage({ api, element, field, button, makeTable, accountingMoney, initialMonth }) {
  const path = "/api/assets/depreciation-coverage";
  const statuses = { MISSING: "Sem solicitação vigente", PENDING: "Em revisão", APPROVED: "Contabilizada" };
  const amountStates = { MATCHED: "Valor e moeda conferem", DIVERGENT: "Valor ou moeda divergente", WITHOUT_POSTING: "Sem solicitação" };
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar depreciação", "secondary");
  submit.type = "submit";
  form.append(field("period", "Competência", { type: "month", value: initialMonth }),
    field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("currency", "Moeda do ativo", { optional: true, maxLength: 3 }),
    field("q", "Trecho do nome ou da identificação", { optional: true, maxLength: 160 }),
    field("amountState", "Conferência do valor previsto", { choices: [["ALL", "Todas"], ...Object.entries(amountStates)] }),
    field("minScheduledMinor", "Valor previsto mínimo em unidades monetárias mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("maxScheduledMinor", "Valor previsto máximo em unidades monetárias mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("reviewTiming", "Tempo até o parecer", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar dias completos"]] }),
    field("minPendingDays", "Mínimo de dias completos em revisão", { type: "number", min: 0, max: 3650, optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  section.append(element("summary", "Cobertura mensal da depreciação"), form, output);
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando depreciação…";
    try {
      const { summary, assets, nextCursor, filters } = await api(`${path}?${query}`);
      const timing = filters.reviewTiming === "1" || filters.minPendingDays !== undefined;
      output.replaceChildren(summary.length ? makeTable(["Moeda", "Situação", "Ativos", "Valor previsto"], summary.map(row =>
        [row.currency, statuses[row.status], row.assetCount, accountingMoney(row.scheduledMinor, row.currency)]))
        : element("p", "Nenhuma depreciação prevista neste recorte."));
      if (assets.length) output.append(makeTable(["Identificação", "Ativo", "Previsto", "Valor da solicitação", "Diferença", "Conferência", "Situação",
        ...(timing ? ["Tempo em revisão (dias)"] : []), "Evidência"], assets.map(row => {
        const dossier = element("a", row.postingId ? "Baixar dossiê da solicitação" : "Baixar cronograma");
        const asset = `/api/assets/${encodeURIComponent(row.assetId)}`;
        dossier.href = row.postingId ? `${asset}/depreciation/${encodeURIComponent(row.postingId)}/export?check=1` : `${asset}/schedule/export`;
        return [row.assetTag, row.name, accountingMoney(row.scheduledMinor, row.currency),
          row.postingAmountMinor === null ? "—" : accountingMoney(row.postingAmountMinor, row.postingCurrency),
          row.amountDifferenceMinor === null ? "—" : accountingMoney(row.amountDifferenceMinor, row.currency),
          amountStates[row.amountState], statuses[row.status], ...(timing ? [row.reviewDays ?? "—"] : []), dossier];
      })));
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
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
    const query = new URLSearchParams();
    for (const [key, input] of new FormData(form)) {
      const value = input.trim();
      if (value) query.set(key, key === "currency" ? value.toUpperCase() : value);
    }
    void load(query);
  });
  return section;
}

export function renderConsolidation(container, options) {
  const { data, api, element, field, makeTable, accountingMoney, initialMonth } = options;
  const heading = element("h2", "Visão contábil do grupo");
  if (!data.groups.length) { container.replaceChildren(heading, element("p", "Nenhum grupo autorizado para este perfil.")); return; }
  const form = element("form", undefined, "filter");
  const search = element("button", "Consultar", "secondary");
  search.type = "submit";
  form.append(field("groupId", "Grupo", { choices: data.groups.map(group => [group.id, group.name]) }),
    field("period", "Período", { type: "month", value: initialMonth }),
    field("balances", "Detalhamento", { optional: true, choices: [["", "Movimentos do mês"], ["1", "Movimentos e saldos acumulados"]] }),
    field("asOf", "Lançamentos ocorridos até (UTC)", { optional: true, type: "date" }), search);
  const result = element("section", undefined, "accounting-section");
  result.setAttribute("aria-live", "polite");
  container.replaceChildren(heading, form, result);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const selection = new FormData(form);
    search.disabled = true;
    result.textContent = "Carregando balancete…";
    try {
      const base = `/api/consolidation/groups/${encodeURIComponent(selection.get("groupId"))}`;
      const period = selection.get("period");
      const path = `${base}/trial-balance`;
      const query = new URLSearchParams({ period });
      if (selection.get("balances") === "1") query.set("balances", "1");
      const asOf = selection.get("asOf");
      if (asOf) query.set("asOf", asOf);
      const { report } = await api(`${path}?${query}`);
      const download = element("a", "Baixar balancete consolidado em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      const columns = ["Conta", "Moeda", "Débito", "Crédito", "Movimento líquido"];
      const amounts = row => [row.currency, ...[row.debitMinor, row.creditMinor, row.netMinor]
        .map(value => accountingMoney(value, row.currency))];
      result.replaceChildren(element("h3", `${report.group.name} · ${report.period}`),
        download,
        element("p", "Os totais incluem contas mapeadas por moeda. O relatório não aplica câmbio ou eliminações entre empresas."),
        report.totals.length ? makeTable(columns, report.totals.map(row => [row.account, ...amounts(row)]))
          : element("p", "Nenhum movimento mapeado neste período."));
      if (report.asOf) result.prepend(element("p",
        `Lançamentos ocorridos até o fim de ${report.asOf} (UTC). A situação da competência e as equivalências refletem o cadastro atual.`));
      result.append(renderConsolidationBranchReview(base, period, options, report.asOf));
      const companyNames = new Map(report.entities.map(entity => [entity.companyId, entity.name]));
      if (report.position) result.append(renderConsolidatedPosition(report.position, companyNames, options));
      if (report.mappingCoverage.length) {
        result.append(element("h4", "Cobertura das equivalências contábeis"),
          makeTable(["Empresa", "Moeda", "Contas mapeadas", "Contas sem equivalência", "Débitos fora do total",
            "Créditos fora do total", "Movimento líquido fora do total", "Detalhes"], report.mappingCoverage.map(row => [
            companyNames.get(row.companyId), row.currency, row.mappedRows, row.unmappedRows,
            ...[row.unmappedDebitMinor, row.unmappedCreditMinor, row.unmappedNetMinor].map(value => accountingMoney(value, row.currency)),
            row.unmappedRows ? renderMappingGaps(base, period, row, options, report.asOf) : "—",
          ])));
      }
      const periodLabels = { OPEN: "Competência aberta", CLOSED: "Competência fechada", UNREGISTERED: "Competência sem cadastro" };
      for (const entity of report.entities) {
        const section = element("section", undefined, "accounting-section");
        section.append(element("h4", entity.name), element("p", periodLabels[entity.periodStatus]), entity.balances.length
          ? makeTable(["Conta local", "Conta do grupo", ...columns.slice(1)], entity.balances.map(row => [
            row.account, row.groupAccount ?? "Sem equivalência", ...amounts(row),
          ])) : element("p", "Nenhum movimento nesta empresa."));
        result.append(section);
      }
      const reconciliations = renderReconciliations(base, period, options, report.asOf);
      if (!report.asOf) result.append(renderEliminationPreview(base, period, options, reconciliations.refresh));
      result.append(reconciliations.details);
    } catch (error) { result.textContent = error.message; }
    finally { search.disabled = false; }
  });
}

function renderConsolidatedPosition(position, companyNames, { element, makeTable, accountingMoney }) {
  const section = element("details");
  section.open = true;
  const headings = ["Moeda", "Saldo anterior", "Ajuste de abertura", "Saldo de abertura", "Movimento do mês", "Saldo final"];
  const amounts = row => [row.currency,
    ...[row.previousMinor, row.openingAdjustmentMinor, row.openingMinor, row.movementMinor, row.closingMinor]
      .map(value => accountingMoney(value, row.currency))];
  section.append(element("summary", "Saldos acumulados do grupo"), position.totals.length
    ? makeTable(["Conta do grupo", ...headings], position.totals.map(row => [row.account, ...amounts(row)]))
    : element("p", "Nenhum saldo em conta mapeada até esta competência."));
  if (position.unmapped.length) section.append(element("h4", "Saldos fora do total por falta de equivalência"),
    makeTable(["Empresa", ...headings], position.unmapped.map(row => [companyNames.get(row.companyId), ...amounts(row)])));
  if (position.accounts.length) section.append(element("h4", "Saldos por empresa e conta"),
    makeTable(["Empresa", "Conta local", "Conta do grupo", ...headings], position.accounts.map(row => [
      companyNames.get(row.companyId), row.account, row.groupAccount ?? "Sem equivalência", ...amounts(row),
    ])));
  return section;
}

function renderConsolidationBranchReview(base, period, options, initialCutoff) {
  const { api, element, field, makeTable } = options;
  const path = `${base}/branch-review`;
  const section = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cobertura das filiais", "secondary");
  submit.type = "submit";
  form.append(field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true, value: initialCutoff ?? "" }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const periodLabels = { OPEN: "Aberta", CLOSED: "Fechada", UNREGISTERED: "Sem cadastro" };
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = new URLSearchParams({ period });
    const requestedCutoff = new FormData(form).get("asOf");
    if (requestedCutoff) query.set("asOf", requestedCutoff);
    output.textContent = "Conferindo lançamentos por filial…";
    try {
      const { companies, asOf } = await api(`${path}?${query}`);
      const rows = companies.flatMap(company => company.branches.map(branch => [
        company.name, branch.name, periodLabels[company.periodStatus], branch.entryCount, branch.lineCount,
        branch.entriesWithoutLines, branch.invalidEntries, branch.unmappedLines,
        [branch.entriesWithoutLines, branch.invalidEntries, branch.unmappedLines].some(value => value !== "0")
          ? renderConsolidationBranchIssues(path, { period, companyId: company.companyId, branchId: branch.branchId,
            ...(asOf ? { asOf } : {}) }, options) : "—",
      ]));
      output.replaceChildren(rows.length ? makeTable(["Empresa", "Filial", asOf ? "Situação atual da competência" : "Competência da empresa", "Lançamentos", "Partidas",
        "Sem partidas", "Partidas insuficientes ou valores inconsistentes", "Partidas sem equivalência", "Detalhes"], rows)
        : element("p", "Nenhuma filial participante nesta competência."));
      if (asOf) output.prepend(element("p", `Lançamentos ocorridos até o fim de ${asOf} (UTC).`));
      const download = element("a", "Baixar conferência em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  section.append(element("summary", "Conferir cobertura das filiais"), form, output);
  return section;
}

function renderConsolidationBranchIssues(path, scope, { api, element, field, makeTable, accountingMoney }) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  output.tabIndex = -1;
  const labels = { MISSING_LINES: "Sem partidas", INVALID_LINES: "Partidas inconsistentes", UNMAPPED_LINES: "Sem equivalência" };
  const submit = element("button", "Filtrar ocorrências", "secondary");
  submit.type = "submit";
  form.append(field("issue", "Ocorrência", { choices: [["", "Todas"], ...Object.entries(labels)], optional: true }),
    field("module", "Código do módulo", { maxLength: 120, optional: true }),
    field("currency", "Moeda", { maxLength: 3, optional: true }),
    field("account", "Código da conta local", { maxLength: 120, optional: true }), submit);
  let loaded = false;
  async function load(selection = {}, afterEntry) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando ocorrências…";
    try {
      const query = new URLSearchParams({ ...scope, ...selection });
      if (afterEntry) query.set("afterEntry", afterEntry);
      const url = `${path}/issues?${query}`;
      const { entries, filteredCount, nextAfterEntry } = await api(url);
      const download = element("a", "Baixar página em JSON", "secondary");
      download.href = `${url}&download=1`;
      output.replaceChildren(element("p", `${filteredCount} lançamento(s) no recorte.`), download);
      if (entries.length) output.append(makeTable(["Lançamento", "Módulo", "Documento", "Referência", "Partidas", "Sem equivalência",
        "Débito", "Crédito", "Ocorrências"], entries.map(row => [row.entryId, row.module, row.documentId, row.sourceReference ?? "—",
        row.lineCount, row.unmappedLines, accountingMoney(row.debitMinor, row.currency), accountingMoney(row.creditMinor, row.currency),
        row.issues.map(code => labels[code]).join(", ")])));
      for (const [label, cursor] of [["Primeira página", afterEntry ? "" : null], ["Próxima página", nextAfterEntry]]) {
        if (cursor === null) continue;
        const navigate = element("button", label, "secondary");
        navigate.type = "button";
        navigate.addEventListener("click", async () => { await load(selection, cursor); output.focus(); });
        output.append(navigate);
      }
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (selection.currency) selection.currency = selection.currency.toUpperCase();
    void load(selection);
  });
  details.addEventListener("toggle", () => { if (details.open && !loaded) void load(); });
  details.append(element("summary", "Ver lançamentos com ocorrências"), form, output);
  return details;
}

function renderMappingGaps(base, period, { companyId, currency }, { api, element, field, makeTable, accountingMoney }, initialCutoff) {
  const path = `${base}/mapping-gaps`;
  const section = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar lacunas", "secondary");
  submit.type = "submit";
  form.append(field("branchId", "Código da filial", { optional: true, maxLength: 120 }),
    field("account", "Trecho do código da conta local", { optional: true, maxLength: 120 }),
    field("asOf", "Lançamentos ocorridos até (UTC)", { type: "date", optional: true, value: initialCutoff ?? "" }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const columns = ["Filial", "Partidas", "Débito", "Crédito", "Movimento líquido"];
  const money = row => [row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, currency));
  const types = { ASSET: "Ativo", LIABILITY: "Passivo", EQUITY: "Patrimônio líquido", REVENUE: "Receita", EXPENSE: "Despesa" };
  let loaded = false;
  let loading = false;
  async function load(selection = new URLSearchParams(), afterAccount) {
    if (loading) return;
    loading = true;
    const query = new URLSearchParams({ period, companyId, currency });
    for (const [key, value] of selection) query.set(key, value);
    if (afterAccount !== undefined) query.set("afterAccount", afterAccount);
    output.textContent = "Consultando contas locais…";
    try {
      const { totals, accounts, nextAfterAccount } = await api(`${path}?${query}`);
      const download = element("a", "Baixar esta página em JSON", "secondary");
      query.set("download", "1");
      download.href = `${path}?${query}`;
      output.replaceChildren(download, makeTable(["Contas no recorte", ...columns.slice(1)], [[totals.accountCount, totals.lineCount, ...money(totals)]]));
      if (query.has("asOf")) output.prepend(element("p",
        `Lançamentos ocorridos até o fim de ${query.get("asOf")} (UTC), com o plano de contas e as equivalências atuais.`));
      for (const account of accounts) {
        const title = account.name ? `${account.account} · ${account.name}` : account.account;
        const classification = account.type ? `${types[account.type]} · ${account.active ? "Ativa" : "Inativa"} · ${account.postable ? "Lançável" : "Não lançável"}`
          : "Ausente do plano local";
        output.append(element("h4", title), element("p", classification),
          makeTable(columns, account.branches.map(branch => [branch.name, branch.lineCount, ...money(branch)])));
      }
      if (!accounts.length) output.append(element("p", "Nenhuma conta sem equivalência nesta página."));
      if (afterAccount !== undefined) {
        const first = element("button", "Primeira página", "secondary");
        first.type = "button";
        first.addEventListener("click", () => { void load(selection); });
        output.append(first);
      }
      if (nextAfterAccount !== null) {
        const next = element("button", "Próxima página", "secondary");
        next.type = "button";
        next.addEventListener("click", () => { void load(selection, nextAfterAccount); });
        output.append(next);
      }
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  }
  section.addEventListener("toggle", () => {
    if (section.open && !loaded) void load(new URLSearchParams(initialCutoff ? { asOf: initialCutoff } : {}));
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(selection);
  });
  section.append(element("summary", "Ver contas e filiais"), form, output);
  return section;
}

function renderEliminationPreview(base, period, { actor, api, element, field, makeTable, accountingMoney }, refreshReconciliations) {
  const path = `${base}/elimination-preview`;
  const details = element("details", undefined, "accounting-section");
  const filters = element("form", undefined, "filter");
  const search = element("button", "Consultar lançamentos", "secondary");
  search.type = "submit";
  filters.append(field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("amountMinor", "Valor exato em unidades mínimas", { optional: true, maxLength: 19, inputMode: "numeric" }),
    field("anchorEntryId", "Lançamento de referência", { optional: true, maxLength: 19, inputMode: "numeric" }),
    field("anchorLineNumber", "Número da partida de referência", { optional: true, maxLength: 10, inputMode: "numeric" }), search);
  const body = element("div");
  body.setAttribute("aria-live", "polite");
  details.append(element("summary", "Prévia de eliminação entre empresas"), filters, body);
  async function load() {
    if (search.disabled) return;
    search.disabled = true;
    const query = new URLSearchParams({ period });
    for (const [key, value] of new FormData(filters)) {
      if (value.trim()) query.set(key, key === "currency" ? value.trim().toUpperCase() : value.trim());
    }
    body.textContent = "Consultando lançamentos do grupo…";
    try {
      const { lines, anchor, truncated } = await api(`${path}?${query}`);
      const download = element("a", "Baixar lançamentos para eliminação em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      const identifier = line => JSON.stringify({ entryId: line.entryId, lineNumber: line.lineNumber });
      const label = line => {
        const debit = BigInt(line.debitMinor) > 0n;
        const reference = line.sourceReference ? ` · ${line.sourceReference}` : "";
        return `${line.companyName} · ${line.groupAccount} · ${debit ? "Débito" : "Crédito"} ${accountingMoney(debit ? line.debitMinor : line.creditMinor, line.currency)} · ${line.entryId} / ${line.lineNumber}${reference}`;
      };
      const context = [];
      if (anchor) context.push(element("p", `Partida de referência · ${label(anchor)}`));
      if (!anchor && lines.length) {
        const lookup = element("form", undefined, "filter");
        const match = element("button", "Buscar contrapartidas", "secondary");
        match.type = "submit";
        lookup.append(field("anchor", "Partida para localizar contrapartidas", {
          choices: lines.map(line => [identifier(line), label(line)]),
        }), match);
        lookup.addEventListener("submit", event => {
          event.preventDefault();
          const { entryId, lineNumber } = JSON.parse(new FormData(lookup).get("anchor"));
          filters.elements.namedItem("anchorEntryId").value = entryId;
          filters.elements.namedItem("anchorLineNumber").value = lineNumber;
          void load();
        });
        context.push(lookup);
      }
      const available = anchor ? [anchor, ...lines] : lines;
      const debits = available.filter(line => BigInt(line.debitMinor) > 0n);
      const credits = available.filter(line => BigInt(line.creditMinor) > 0n);
      if (truncated) context.push(element("p", "A lista de lançamentos está limitada às primeiras 100 partidas do recorte."));
      if (!debits.length || !credits.length) {
        const empty = anchor ? "Nenhuma contrapartida elegível para a partida de referência."
          : "O recorte não tem débitos e créditos mapeados para esta conferência.";
        body.replaceChildren(...context, element("p", empty), download);
        details.dataset.loaded = "true";
        return;
      }
      const form = element("form", undefined, "filter");
      const output = element("div");
      output.setAttribute("aria-live", "polite");
      const submit = element("button", "Conferir par", "secondary");
      submit.type = "submit";
      form.append(field("debit", "Lançamento a débito", { choices: debits.map(line => [identifier(line), label(line)]) }),
        field("credit", "Lançamento a crédito", { choices: credits.map(line => [identifier(line), label(line)]) }), submit);
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const fields = new FormData(form);
        submit.disabled = true;
        try {
          const selected = ["debit", "credit"].map(key => JSON.parse(fields.get(key)));
          const { preview } = await api(path, { period, lines: selected });
          const names = new Map(preview.lines.map(line => [line.companyId, line.companyName]));
          output.replaceChildren(element("h4", "Contrapartidas para revisão"), makeTable(["Empresa", "Conta do grupo", "Débito", "Crédito"],
            preview.adjustments.map(row => [names.get(row.companyId) ?? row.companyId, row.groupAccount,
              accountingMoney(row.debitMinor, preview.currency), accountingMoney(row.creditMinor, preview.currency)])));
          if (actor.role === "group_controller") {
            const evidenceForm = element("form", undefined, "filter");
            const status = element("p");
            status.setAttribute("role", "status");
            const save = element("button", "Registrar conciliação", "secondary");
            save.type = "submit";
            const references = selected.map((line, index) => {
              const source = preview.lines.find(row => row.entryId === line.entryId && row.lineNumber === line.lineNumber);
              return field(`reference${index}`, `Referência documental de ${source?.companyName ?? line.entryId}`, { maxLength: 240 });
            });
            const requestKeys = new Map();
            evidenceForm.append(...references, field("reason", "Justificativa", { maxLength: 400 }), save);
            evidenceForm.addEventListener("submit", async event => {
              event.preventDefault();
              const fields = new FormData(evidenceForm);
              const evidence = selected.map((line, index) => ({ ...line, reference: fields.get(`reference${index}`).trim() }));
              save.disabled = true;
              try {
                const payload = { period, lines: selected, evidence, reason: fields.get("reason").trim() };
                const signature = JSON.stringify(payload);
                if (!requestKeys.has(signature)) requestKeys.set(signature, crypto.randomUUID());
                await api(`${base}/reconciliations`, payload, requestKeys.get(signature));
                evidenceForm.replaceWith(element("p", "Conciliação enviada à revisão independente."));
                await refreshReconciliations();
              } catch (error) { status.textContent = error.message; save.disabled = false; }
            });
            output.append(evidenceForm, status);
          }
        } catch (error) { output.textContent = error.message; }
        finally { submit.disabled = false; }
      });
      body.replaceChildren(...context, element("p", "Selecione lançamentos de empresas diferentes referentes à mesma operação. A consulta calcula as contrapartidas para revisão."),
        form, output, download);
      details.dataset.loaded = "true";
    } catch (error) { body.textContent = error.message; }
    finally { search.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  return details;
}

function renderReconciliationComparison(path, { api, element, makeTable, accountingMoney }) {
  const details = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Comparar com o razão atual"), output);
  const labels = { MATCHED: "A evidência registrada corresponde ao razão atual.",
    CHANGED: "A prévia atual difere da evidência registrada.",
    UNAVAILABLE: "O registro não tem um par de linhas elegível no razão atual." };
  const fieldLabels = { groupName: "Nome do grupo", currency: "Moeda", amountMinor: "Valor em unidades mínimas",
    companyId: "Código da empresa", companyName: "Nome da empresa", branchId: "Filial", account: "Conta local",
    groupAccount: "Conta do grupo", sourceReference: "Referência de origem", debitMinor: "Débito em unidades mínimas",
    creditMinor: "Crédito em unidades mínimas" };
  const unavailableLabels = {
    INVALID_ELIMINATION_SELECTION: "A referência registrada não identifica duas partidas válidas.",
    ELIMINATION_LINES_INCOMPATIBLE: "As partidas não estão disponíveis ou não atendem aos critérios do par.",
  };
  const sourceRows = snapshot => snapshot.lines.map(line => [
    line.companyName, line.branchId, `${line.entryId} / ${line.lineNumber}`, line.account, line.groupAccount,
    accountingMoney(line.debitMinor, line.currency), accountingMoney(line.creditMinor, line.currency),
  ]);
  const columns = ["Empresa", "Filial", "Lançamento / linha", "Conta local", "Conta do grupo", "Débito", "Crédito"];
  let loading = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loading) return;
    loading = true;
    output.textContent = "Comparando as linhas registradas com o razão…";
    try {
      const { comparisonStatus, recorded, current, differences, unavailableReason } = await api(`${path}?detail=1`);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}?detail=1&download=1`;
      output.replaceChildren(element("p", labels[comparisonStatus]));
      if (unavailableReason) output.append(element("p", unavailableLabels[unavailableReason]));
      if (differences?.length) output.append(makeTable(["Referência", "Campo alterado", "Registrado", "Atual"],
        differences.map(row => [row.scope === "LINE" ? `${row.entryId} / ${row.lineNumber}` : "Prévia",
          fieldLabels[row.field], row.recorded ?? "—", row.current ?? "—"])));
      if (recorded.lines?.length) output.append(element("h4", recorded.group?.name ?
        `Linhas registradas · ${recorded.group.name}` : "Linhas registradas"), makeTable(columns, sourceRows(recorded)));
      if (comparisonStatus === "CHANGED") output.append(element("h4", `Linhas atuais · ${current.group.name}`), makeTable(columns, sourceRows(current)));
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}

function renderReconciliations(base, period, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney }, initialCutoff) {
  const path = `${base}/reconciliations`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const labels = { DRAFT: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar conciliações", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("minAmountMinor", "Valor mínimo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("maxAmountMinor", "Valor máximo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date", value: initialCutoff ?? "" }),
    field("minPendingHours", "Horas completas sem parecer", { optional: true, type: "number", min: 0, max: 87600 }),
    field("decidedFrom", "Parecer a partir de (UTC)", { optional: true, type: "date" }),
    field("decidedTo", "Parecer até (UTC)", { optional: true, type: "date" }),
    field("evidenceReference", "Trecho da referência de evidência", { optional: true, maxLength: 240 }),
    field("recordId", "UUID da conciliação", { optional: true, maxLength: 36 }), submit);
  details.append(element("summary", "Conciliações entre empresas"), form, output);
  let query = new URLSearchParams({ period, limit: "50" });
  if (initialCutoff) query.set("asOf", initialCutoff);
  async function refresh() {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    details.open = true;
    submit.disabled = true;
    output.textContent = "Consultando conciliações…";
    try {
      const { records, summary, nextCursor, asOf } = await api(`${path}?${query}`);
      const rows = records.map(record => {
        const controls = element("div", undefined, "filter");
        const recordPath = `${path}/${encodeURIComponent(record.id)}`;
        const download = element("a", "Baixar conciliação em JSON", "secondary");
        download.href = asOf ? `${recordPath}/export?${new URLSearchParams({ asOf })}` : `${recordPath}/export`;
        download.download = "dossie-conciliacao-intercompanhia.json";
        if (!asOf) controls.append(renderReconciliationComparison(`${recordPath}/comparison`, { api, element, makeTable, accountingMoney }));
        controls.append(download);
        const documents = element("ul");
        for (const proof of record.evidence) {
          const line = record.snapshot.lines?.find(item => item.entryId === proof.entryId && item.lineNumber === proof.lineNumber);
          documents.append(element("li", `${line?.companyName ?? proof.companyId} · ${proof.reference}`));
        }
        if (!asOf && record.status === "DRAFT" && actor.role === "group_reviewer" && record.createdBy !== actor.id) {
          for (const [decision, action] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(action,
            () => openOperationalForm(`${action} conciliação`, `${recordPath}/review`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
        }
        return [record.id, activityDate(record.createdAt), labels[record.status], documents, record.reason,
          record.decision ? `${activityDate(record.decision.at)} · ${record.decision.reason}` : "—", controls];
      });
      output.replaceChildren(
        ...(asOf ? [element("p", `Registros e pareceres até ${asOf} (UTC).`)] : []),
        ...(summary.length ? [makeTable(["Situação", "Moeda", "Conciliações no recorte", "Valor registrado", "Sem valor disponível"],
          summary.map(row => [labels[row.status], row.currency ?? "—", row.count,
            row.totalAmountMinor === null ? "—" : accountingMoney(row.totalAmountMinor, row.currency), row.unavailableValueCount]))] : []),
        rows.length ? makeTable(["UUID da conciliação", "Registro", "Situação", "Documentos", "Justificativa", "Parecer", "Ações"], rows)
        : element("p", "Nenhuma conciliação neste recorte."));
      if (query.has("cursor")) output.append(button("Voltar à primeira página", () => {
        query.delete("cursor");
        void refresh();
      }));
      if (nextCursor) output.append(button("Próxima página de conciliações", () => {
        query.set("cursor", nextCursor);
        void refresh();
      }));
      const download = element("a", "Baixar página de conciliações em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      output.append(download);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally {
      delete details.dataset.loading;
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (submit.disabled) return;
    query = new URLSearchParams({ period, limit: "50" });
    for (const [key, value] of new FormData(form)) if (value.trim()) query.set(key, value.trim());
    if (query.has("currency")) query.set("currency", query.get("currency").toUpperCase());
    void refresh();
  });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
  return { details, refresh };
}
export function renderAccountingCorrections({ actor, month, api, element, field, button, makeTable, accountingMoney, openOperationalForm }) {
  const path = "/api/accounting/corrections";
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { PENDING: "Em revisão", APPROVED: "Contabilizada", REJECTED: "Rejeitada" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar retificações", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("period", "Competência do estorno", { optional: true, type: "month" }),
    field("entryId", "Identificador do lançamento original", { optional: true, inputMode: "numeric", maxLength: 19 }), submit);
  details.append(element("summary", "Retificações de saldos de abertura"), form, output);
  const maker = actor.role === "controller";
  if (maker) details.insertBefore(renderCorrectionSources({ path, month, api, element, field, button, makeTable, openOperationalForm }), form);
  const openingPath = "/api/accounting/opening-balances";
  let corrected;
  function firstPage() {
    return new URLSearchParams([["limit", "50"], ...[...new FormData(form)]
      .map(([key, value]) => [key, value.trim()]).filter(([, value]) => value)]);
  }
  async function load(params = firstPage()) {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    submit.disabled = true;
    output.textContent = "Consultando retificações…";
    const query = `?${params}`;
    try {
      const [{ corrections, total, nextCursor }, stagedCorrected] = await Promise.all([
        api(`${path}${query}`),
        maker ? corrected ?? api(`${openingPath}/corrected-sources`) : null,
      ]);
      corrected = stagedCorrected;
      const rows = corrections.map(record => {
        const lines = element("details");
        lines.append(element("summary", "Ver contrapartidas"), makeTable(["Conta", "Débito", "Crédito"], record.lines.map(line => [
          line.account, accountingMoney(line.debitMinor, record.currency), accountingMoney(line.creditMinor, record.currency),
        ])));
        const controls = element("div", undefined, "filter");
        const dossier = element("a", "Baixar dossiê da retificação em JSON", "secondary");
        dossier.href = `${path}/${encodeURIComponent(record.id)}/export`;
        controls.append(dossier);
        if (actor.role === "accounting_manager" && record.status === "PENDING" && record.createdBy !== actor.id) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
            () => openOperationalForm(`${label} retificação`, `${path}/${encodeURIComponent(record.id)}/review`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
        }
        return [record.sourceReference, record.entryId, record.sourcePeriod, record.period, statuses[record.status], lines,
          record.reason, record.reviewReason ?? "—", record.postedEntryId ?? "—", controls];
      });
      output.replaceChildren(element("p", `${total} retificação(ões) no recorte.`));
      if (corrected?.sources.length) output.append(button("Registrar abertura corrigida", () => openOperationalForm(
        "Registrar abertura corrigida", openingPath, [
          { name: "openingBatch", label: "Arquivo JSON com o saldo corrigido", jsonFile: true, options: { type: "file" } },
          { name: "correctionId", label: "Estorno aprovado", options: { choices: corrected.sources.map(row => [row.id,
            `${row.sourceReference} · ${row.period} · ${row.currency}`]) } },
        ], "Use reference, period, currency e lines no arquivo. Cada linha usa account, debitMinor e creditMinor. A competência deve ser igual ou posterior à do estorno.")));
      output.append(rows.length ? makeTable(["Abertura", "Lançamento original", "Competência original", "Competência do estorno", "Situação", "Contas", "Motivo",
        "Parecer", "Lançamento do estorno", "Ações"], rows) : element("p", "Nenhuma retificação neste recorte."));
      if (corrected?.truncated) output.append(element("p", "A seleção de estornos elegíveis exibe os 100 registros mais recentes."));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void load(page);
      };
      if (params.has("cursor")) output.append(button("Primeira página de retificações", () => visit()));
      if (nextCursor) output.append(button("Próxima página de retificações", () => visit(nextCursor)));
      const download = element("a", "Baixar retificações em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.append(download);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally {
      delete details.dataset.loading;
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  return details;
}

function renderCorrectionSources({ path, month, api, element, field, button, makeTable, openOperationalForm }) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar origens elegíveis", "secondary");
  submit.type = "submit";
  form.append(field("entryId", "Identificador do lançamento", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("period", "Competência original", { optional: true, type: "month" }),
    field("reference", "Referência completa da abertura", { optional: true, maxLength: 100 }), submit);
  details.append(element("summary", "Solicitar estorno de abertura"), form, output);
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando origens elegíveis…";
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    try {
      const { sources, truncated } = await api(`${path}/sources?${params}`);
      const rows = sources.map(row => [row.entryId, row.reference, row.period, row.currency,
        button("Solicitar estorno", () => openOperationalForm("Solicitar estorno de abertura", path, [
          { name: "period", label: "Competência do estorno", options: { type: "month", value: month < row.period ? row.period : month } },
          { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
        ], `Abertura ${row.reference} · lançamento ${row.entryId}. A aprovação registra o estorno integral em uma competência aberta.`, { entryId: row.entryId }))]);
      output.replaceChildren(rows.length ? makeTable(["Lançamento", "Referência", "Competência original", "Moeda", "Ação"], rows)
        : element("p", "Nenhum lançamento elegível neste recorte."));
      if (truncated) output.append(element("p", "Refine os filtros para localizar origens além das 100 mais recentes."));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  return details;
}

export function renderLiquidityPlans({ actor, asOf, api, element, field, button, makeTable, accountingMoney, openOperationalForm, downloadJson }) {
  const path = "/api/treasury/liquidity-plans";
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  const projectionOutput = element("section");
  output.setAttribute("aria-live", "polite");
  projectionOutput.setAttribute("aria-live", "polite");
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  const statuses = { PENDING: "Em revisão", APPROVED: "Aprovado", REJECTED: "Rejeitado" };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar planos", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação do plano", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }),
    field("planId", "UUID do plano", { optional: true, maxLength: 36 }),
    field("from", "Horizonte a partir de", { type: "date", optional: true }),
    field("to", "Horizonte até", { type: "date", optional: true }),
    field("recordedThrough", "Data de corte dos registros (UTC)", { type: "date", optional: true }),
    field("reviewedFrom", "Com parecer a partir de (UTC)", { type: "date", optional: true }),
    field("reviewedTo", "Com parecer até (UTC)", { type: "date", optional: true }), submit);
  details.append(element("summary", "Planos de liquidez da filial"), filters, output, projectionOutput);
  let version = 0;

  function shortfallBreakdown(title, periods, amount) {
    const section = element("section");
    section.append(element("h6", title), makeTable(["Início", "Último dia abaixo do mínimo", "Dias", "Pico", "Data do pico", "Recuperação"],
      periods.map(period => [period.from, period.through, period.dayCount, amount(period.peakShortfallMinor),
        period.peakDate, period.recoveryDate ?? "Sem recuperação no horizonte"])));
    return section;
  }

  function scenarioForm(plan, current) {
    const form = element("form", undefined, "filter");
    const submit = element("button", "Comparar cenário", "secondary");
    submit.type = "submit";
    const result = element("div");
    result.setAttribute("aria-live", "polite");
    const adjustments = element("div");
    const addAdjustment = button("Adicionar movimento extraordinário", () => {
      const movement = element("fieldset", undefined, "filter");
      const date = field("adjustmentDate", "Data", { type: "date", min: plan.asOf, max: plan.through });
      movement.append(element("legend", "Movimento extraordinário"), date,
        field("adjustmentDirection", "Direção", { choices: [["", "Selecione"], ["INFLOW", "Entrada"], ["OUTFLOW", "Saída"]] }),
        field("adjustmentMinor", "Valor em unidades mínimas", { inputMode: "numeric", maxLength: 30 }),
        button("Remover movimento", () => {
          movement.remove();
          addAdjustment.disabled = false;
          addAdjustment.focus();
        }));
      adjustments.append(movement);
      addAdjustment.disabled = adjustments.childElementCount >= 10;
      date.querySelector("input").focus();
    });
    form.append(field("openingMinor", "Saldo inicial alternativo em unidades mínimas", { value: plan.openingMinor, maxLength: 31 }),
      field("minimumMinor", "Saldo mínimo alternativo em unidades mínimas", { value: plan.minimumMinor, maxLength: 30 }),
      field("fundingLimitMinor", "Teto de aportes por cenário em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
      field("fundingDailyLimitMinor", "Teto diário de aportes em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30 }),
      field("fundingAvailableFrom", "Primeira data disponível para aportes", { type: "date", optional: true, min: plan.asOf, max: plan.through }),
      field("receiptDelayDays", "Atraso dos recebimentos em dias", { optional: true, inputMode: "numeric", maxLength: 3 }),
      field("outflowAdvanceDays", "Antecipação das saídas em dias", { optional: true, inputMode: "numeric", maxLength: 3 }),
      adjustments, addAdjustment, submit);
    async function loadScenario(params) {
      if (submit.disabled) return;
      submit.disabled = true;
      result.textContent = "Comparando saldos diários…";
      try {
        const scenarioPath = `${path}/${encodeURIComponent(plan.id)}/scenario`;
        const { projection, scenario, shortfall, months, fundingComparison } = await api(`${scenarioPath}?${params}`);
        if (version !== current) return;
        const amount = value => accountingMoney(value, plan.currency);
        const download = element("a", "Baixar comparação em JSON", "secondary");
        download.href = `${scenarioPath}/export?${params}`;
        download.download = "comparacao-cenarios-liquidez.json";
        result.replaceChildren(makeTable(["Indicador", "Plano aprovado", "Cenário alternativo"], [
          ["Primeiro dia abaixo do mínimo", projection.firstShortfallDate ?? "Sem insuficiência", scenario.projection.firstShortfallDate ?? "Sem insuficiência"],
          ["Dias abaixo do mínimo", shortfall.baseline.daysBelowMinimum, shortfall.alternative.daysBelowMinimum],
          ["Menor saldo de fechamento", ...[shortfall.baseline, shortfall.alternative].map(row => `${amount(row.lowestClosingMinor)} · ${row.lowestClosingDate}`)],
          ["Saldo inicial necessário", amount(shortfall.baseline.requiredOpeningMinor), amount(shortfall.alternative.requiredOpeningMinor)],
          ["Reforço inicial necessário", amount(shortfall.baseline.additionalOpeningMinor), amount(shortfall.alternative.additionalOpeningMinor)],
        ]), ...[
          ["Períodos abaixo do mínimo no plano", projection.shortfallPeriods],
          ["Períodos abaixo do mínimo no cenário", scenario.projection.shortfallPeriods],
        ].filter(([, periods]) => periods.length).map(([title, periods]) => shortfallBreakdown(title, periods, amount)),
        makeTable(["Data", "Saldo no plano", "Insuficiência no plano", "Saldo no cenário", "Insuficiência no cenário"],
          projection.days.map((day, index) => {
            const alternate = scenario.projection.days[index];
            return [day.date, ...[day.closingMinor, day.shortfallMinor, alternate.closingMinor, alternate.shortfallMinor].map(amount)];
          })), download);
        if (fundingComparison) {
          const { baseline, alternative } = fundingComparison;
          const scenarios = [baseline, alternative];
          result.prepend(element("h6", "Aportes por cenário"),
            makeTable(["Indicador após os aportes", "Plano aprovado", "Cenário alternativo"], [
              ...(baseline.availableFrom ? [["Disponíveis a partir de", ...scenarios.map(row => row.availableFrom)]] : []),
              ["Total de aportes", ...scenarios.map(row => amount(row.totalMinor))],
              ...(baseline.dailyLimitMinor === undefined ? [] : [["Teto diário", ...scenarios.map(row => amount(row.dailyLimitMinor))]]),
              ...(baseline.limitMinor === undefined ? [] : [
                ["Teto de aportes", ...scenarios.map(row => amount(row.limitMinor))],
                ["Limite disponível", ...scenarios.map(row => amount(row.remainingLimitMinor))],
              ]),
              ["Saldo final", ...scenarios.map(row => amount(row.closingAfterFundingMinor))],
              ["Primeira insuficiência", ...scenarios.map(row => row.firstUnfundedDate ?? "—")],
              ["Maior insuficiência", ...scenarios.map(row => amount(row.peakUnfundedMinor))],
              ["Dias abaixo do mínimo", ...scenarios.map(row => row.unfundedDays)],
            ]));
        }
        if (months?.length) {
          const monthly = element("details");
          monthly.append(element("summary", "Comparação mensal"),
            makeTable(["Período", "Fechamento no plano", "Fechamento no cenário", "Variação do saldo",
              "Variação das entradas", "Variação das saídas", "Variação dos dias abaixo do mínimo"], months.map(row => [
              `${row.from} a ${row.to}`,
              ...[row.baseline.closingMinor, row.alternative.closingMinor, row.variation.closingMinor,
                row.variation.inflowMinor, row.variation.outflowMinor].map(amount), row.variation.daysBelowMinimum,
            ])));
          result.prepend(monthly);
        }
        if (scenario.receiptDelay) {
          const { days, affectedDocumentCount, affectedMinor, deferredBeyondHorizonMinor } = scenario.receiptDelay;
          result.prepend(makeTable(["Atraso em dias", "Recebimentos deslocados", "Valor deslocado", "Valor deslocado para fora do horizonte"],
            [[days, affectedDocumentCount, amount(affectedMinor), amount(deferredBeyondHorizonMinor)]]));
        }
        if (scenario.outflowAdvance) {
          const { days, affectedDocumentCount, affectedMinor } = scenario.outflowAdvance;
          result.prepend(makeTable(["Antecipação em dias", "Saídas antecipadas", "Valor antecipado"],
            [[days, affectedDocumentCount, amount(affectedMinor)]]));
        }
        const movements = scenario.adjustments ?? (scenario.adjustment ? [scenario.adjustment] : []);
        if (movements.length) {
          result.prepend(makeTable(["Data do movimento extraordinário", "Direção", "Valor"],
            movements.map(({ date, direction, amountMinor }) => [date, direction === "INFLOW" ? "Entrada" : "Saída", amount(amountMinor)])));
        }
        if (scenario.shiftedDocuments) {
          const { documents, pagination } = scenario.shiftedDocuments;
          const changeTypes = { collectibleMinor: "Recebimento", payableMinor: "Pagamento", refundableMinor: "Reembolso" };
          result.append(element("h6", "Documentos deslocados"), element("p", `${pagination.total} documentos no cenário.`));
          if (documents.length) result.append(makeTable(["Documento", "Referência", "Movimento", "Vencimento", "Data no plano", "Data no cenário", "Valor"],
            documents.map(row => [row.documentId, row.invoiceId, changeTypes[row.field] ?? "Saída", row.dueDate,
              row.fromDate, row.toDate ?? "Após o horizonte", amount(row.amountMinor)])));
          const openPage = offset => {
            const next = new URLSearchParams(params);
            next.set("shiftedOffset", offset);
            void loadScenario(next);
          };
          if (pagination.offset) result.append(button("Página anterior", () => openPage(Math.max(0, pagination.offset - pagination.limit))));
          if (pagination.nextOffset !== null) result.append(button("Próxima página", () => openPage(pagination.nextOffset)));
        }
      } catch (error) { if (version === current) result.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      const params = new URLSearchParams(new FormData(form));
      const amounts = params.getAll("adjustmentMinor");
      const directions = params.getAll("adjustmentDirection");
      const movements = params.getAll("adjustmentDate").map((date, index) => ({
        date, direction: directions[index], amountMinor: amounts[index].trim(),
      }));
      for (const key of ["adjustmentDate", "adjustmentDirection", "adjustmentMinor"]) params.delete(key);
      if (movements.length) params.set("adjustments", JSON.stringify(movements));
      for (const key of ["receiptDelayDays", "outflowAdvanceDays", "fundingLimitMinor", "fundingAvailableFrom", "fundingDailyLimitMinor"]) {
        const value = params.get(key)?.trim();
        if (value) params.set(key, value);
        else params.delete(key);
      }
      if (params.has("receiptDelayDays") || params.has("outflowAdvanceDays")) params.set("shiftedLimit", "25");
      params.set("monthly", "1");
      void loadScenario(params);
    });
    const section = element("section");
    section.append(element("h5", "Cenário de liquidez"),
      element("p", "A antecipação pode trazer as saídas previstas até o primeiro dia do plano. Você pode simular até dez movimentos fora da carteira."), form, result);
    return section;
  }

  function bankOpeningForm(plan, current) {
    const section = element("details");
    const form = element("form", undefined, "filter");
    const submit = element("button", "Conferir saldo de abertura", "secondary");
    submit.type = "submit";
    const entries = element("div");
    const add = button("Adicionar conta", () => appendAccount(true));
    function appendAccount(removable) {
      if (entries.childElementCount >= 30) return;
      const entry = element("fieldset");
      entry.append(element("legend", "Conta de extrato"), field("accountCode", "Código interno", { maxLength: 32 }),
        field("baselineMinor", "Saldo informado em unidades mínimas", { maxLength: 31 }));
      if (removable) entry.append(button("Remover esta conta", () => {
        entry.remove();
        add.disabled = false;
        add.focus();
      }));
      entries.append(entry);
      add.disabled = entries.childElementCount >= 30;
      if (removable) entry.querySelector("input").focus();
    }
    appendAccount(false);
    form.append(field("baselineOn", "Data do fechamento informado", { type: "date" }), entries, add, submit);
    const result = element("div");
    result.setAttribute("aria-live", "polite");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const formData = new FormData(form);
      const balances = formData.getAll("baselineMinor");
      const accounts = formData.getAll("accountCode").map((accountCode, index) => ({ accountCode, baselineMinor: balances[index].trim() }));
      const endpoint = `${path}/${encodeURIComponent(plan.id)}/bank-opening/accounts`;
      submit.disabled = true;
      result.textContent = "Conferindo os lançamentos do extrato…";
      try {
        const report = await api(endpoint, { baselineOn: formData.get("baselineOn"), accounts, reconciliation: "1" });
        if (current !== version) return;
        const amount = value => accountingMoney(value, plan.currency);
        result.replaceChildren(makeTable(["Conta", "Lançamentos importados", "A conciliar", "Saldo informado", "Créditos", "Débitos", "Abertura calculada"],
          report.accounts.map(row => [`${row.account.code} · ${row.account.label}`, row.entryCount,
            row.reconciliation.unmatched.entryCount,
            ...[row.baselineMinor, row.creditMinor, row.debitMinor, row.calculatedOpeningMinor].map(amount)])),
        makeTable(["Conciliação dos lançamentos", "Lançamentos", "Créditos", "Débitos", "Movimento líquido"],
          [["Conciliados", report.reconciliation.matched], ["A conciliar", report.reconciliation.unmatched]].map(([label, row]) =>
            [label, row.entryCount, ...[row.creditMinor, row.debitMinor, row.netMinor].map(amount)])),
        makeTable(["Abertura calculada das contas", "Abertura do plano", "Diferença"],
          [[report.totals.calculatedOpeningMinor, report.planOpeningMinor, report.differenceMinor].map(amount)]),
        button("Baixar conferência em JSON", () => downloadJson(element, report, "conferencia-abertura-liquidez.json")));
      } catch (error) { if (current === version) result.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    section.append(element("summary", "Conferir a abertura com contas de extrato"),
      element("p", "Informe o fechamento das contas na mesma data. A comparação soma somente as contas selecionadas e usa os lançamentos importados antes do início do plano."), form, result);
    return section;
  }

  async function loadProjection(id, { fundingLimitMinor = "", fundingAvailableFrom = "", fundingDailyLimitMinor = "" } = {}) {
    const current = ++version;
    projectionOutput.textContent = "Projetando saldos diários…";
    try {
      const projectionPath = `${path}/${encodeURIComponent(id)}/projection`;
      const query = new URLSearchParams({ summary: "1", monthly: "1", fundingSchedule: "1", openingExposure: "1" });
      if (fundingLimitMinor) query.set("fundingLimitMinor", fundingLimitMinor);
      if (fundingAvailableFrom) query.set("fundingAvailableFrom", fundingAvailableFrom);
      if (fundingDailyLimitMinor) query.set("fundingDailyLimitMinor", fundingDailyLimitMinor);
      const { plan, projection, summary, months, fundingSchedule, openingExposure } = await api(`${projectionPath}?${query}`);
      if (version !== current) return;
      const amount = value => accountingMoney(value, plan.currency);
      const fundingForm = element("form", undefined, "filter");
      const fundingSubmit = element("button", "Simular aportes", "secondary");
      fundingSubmit.type = "submit";
      const fundingField = field("fundingLimitMinor", "Teto de aportes em unidades mínimas", {
        optional: true, maxLength: 30, inputMode: "numeric", value: fundingLimitMinor,
      });
      const fundingInput = fundingField.querySelector("input");
      fundingInput.pattern = "0|[1-9][0-9]{0,29}";
      fundingInput.title = "Informe um número inteiro não negativo de até 30 dígitos.";
      fundingForm.append(fundingField, field("fundingDailyLimitMinor", "Teto diário de aportes em unidades mínimas", {
        optional: true, maxLength: 30, inputMode: "numeric", value: fundingDailyLimitMinor,
      }), field("fundingAvailableFrom", "Primeira data disponível para aportes", {
        type: "date", optional: true, min: plan.asOf, max: plan.through, value: fundingAvailableFrom,
      }), fundingSubmit);
      fundingForm.addEventListener("submit", event => {
        event.preventDefault();
        void loadProjection(id, Object.fromEntries([...new FormData(fundingForm)].map(([key, value]) => [key, value.trim()])));
      });
      const evidence = element("section");
      evidence.setAttribute("aria-live", "polite");
      let evidenceVersion = 0;
      const reasonLabels = { BLOCKED: "Bloqueados", UNDATED: "Sem vencimento", AFTER_HORIZON: "Após o horizonte" };
      async function loadDocuments(selection, offset = 0) {
        const request = ++evidenceVersion;
        const { date, reason, direction, timing, documentId, invoiceId, field: documentField, minAmountMinor, maxAmountMinor, dueFrom, dueTo } = selection;
        const evidencePath = `${path}/${encodeURIComponent(id)}${reason ? "/exclusions" : `/days/${encodeURIComponent(date)}`}`;
        const query = new URLSearchParams({ limit: "50", offset: String(offset) });
        if (reason) query.set("reason", reason);
        if (direction) query.set("direction", direction);
        if (timing) query.set("timing", timing);
        if (documentId) query.set("documentId", documentId);
        if (invoiceId) query.set("invoiceId", invoiceId);
        if (documentField) query.set("field", documentField);
        if (minAmountMinor) query.set("minAmountMinor", minAmountMinor);
        if (maxAmountMinor) query.set("maxAmountMinor", maxAmountMinor);
        if (dueFrom) query.set("dueFrom", dueFrom);
        if (dueTo) query.set("dueTo", dueTo);
        evidence.textContent = "Consultando documentos…";
        try {
          const { day, totals = day, documents, pagination } = await api(`${evidencePath}?${query}`);
          if (version !== current || request !== evidenceVersion) return;
          const file = element("a", "Baixar documentos em JSON", "secondary");
          file.href = `${evidencePath}/export?${query}`;
          const labels = { payableMinor: "Pagamento", blockedPayableMinor: "Pagamento bloqueado", collectibleMinor: "Recebimento", refundableMinor: "Reembolso" };
          const breakdown = documents.length ? makeTable(["Pedido", "Nota ou fatura", "Contraparte", "Vencimento", "Tipo", "Valor"],
            documents.map(row => [row.documentId, row.invoiceId, row.counterparty ?? "—",
              row.carriedForward ? `${row.dueDate} · vencido na abertura` : row.dueDate ?? "—", labels[row.field], amount(row.amountMinor)]))
            : element("p", "Nenhum documento nesta página.");
          evidence.replaceChildren(element("h5", reason ? `Fora da projeção · ${reasonLabels[reason]}` : `Documentos de ${date}`),
            element("p", `Carteira vigente · Entradas ${amount(totals.inflowMinor)} · Saídas ${amount(totals.outflowMinor)} · ${pagination.total} documentos`), breakdown, file);
          const documentFilter = element("form", undefined, "filter");
          const filterSubmit = element("button", "Filtrar documentos", "secondary");
          filterSubmit.type = "submit";
          if (!reason) documentFilter.append(field("direction", "Direção", { optional: true, value: direction ?? "",
              choices: [["", "Todas"], ["INFLOW", "Entradas"], ["OUTFLOW", "Saídas"]] }),
              field("timing", "Vencimento", { optional: true, value: timing ?? "",
                choices: [["", "Todos"], ["OVERDUE", "Vencidos na abertura"], ["DUE_ON_DAY", "Vencem no dia"]] }));
          if (reason !== "UNDATED") documentFilter.append(
            field("dueFrom", "Vencimento original a partir de", { type: "date", optional: true, value: dueFrom ?? "" }),
            field("dueTo", "Vencimento original até", { type: "date", optional: true, value: dueTo ?? "" }));
          documentFilter.append(field("documentId", "UUID do pedido", { optional: true, maxLength: 36, value: documentId ?? "" }),
            field("invoiceId", "Referência exata da nota ou fatura", { optional: true, maxLength: 120, value: invoiceId ?? "" }),
            field("field", "Tipo de documento", { optional: true, value: documentField ?? "", choices: [
              ["", "Todos"], ...Object.entries(labels),
            ] }),
            field("minAmountMinor", "Valor mínimo do documento em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30, value: minAmountMinor ?? "" }),
            field("maxAmountMinor", "Valor máximo do documento em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 30, value: maxAmountMinor ?? "" }),
            filterSubmit);
          documentFilter.addEventListener("submit", event => {
            event.preventDefault();
            const values = Object.fromEntries([...new FormData(documentFilter)].map(([key, value]) => [key, value.trim()]));
            void loadDocuments({ date, reason, ...values });
          });
          evidence.insertBefore(documentFilter, evidence.children[1]);
          if (offset) evidence.append(button("Página anterior de documentos", () => loadDocuments(selection, Math.max(0, offset - pagination.limit))));
          if (pagination.nextOffset !== null) evidence.append(button("Próxima página de documentos", () => loadDocuments(selection, pagination.nextOffset)));
        } catch (error) { if (version === current && request === evidenceVersion) evidence.textContent = error.message; }
      }
      const download = element("a", "Baixar projeção de liquidez em JSON", "secondary");
      download.href = `${projectionPath}/export?${query}`;
      download.download = "projecao-liquidez.json";
      projectionOutput.replaceChildren(element("h4", plan.reference), element("p", projection.firstShortfallDate ?
        `Primeiro saldo abaixo do mínimo em ${projection.firstShortfallDate}.` : "O saldo projetado permanece no mínimo definido ou acima dele."),
      makeTable(["Indicador do horizonte", "Valor"], [["Entradas", amount(summary.inflowMinor)], ["Saídas", amount(summary.outflowMinor)],
        ["Movimento líquido", amount(summary.netMinor)], ["Saldo ao fim do horizonte", amount(summary.closingMinor)],
        ["Menor saldo", `${amount(summary.lowestClosingMinor)} · ${summary.lowestClosingDate}`],
        ["Dias com movimento", summary.activeDays], ["Dias abaixo do mínimo", summary.daysBelowMinimum],
        ["Reforço inicial necessário", amount(summary.additionalOpeningMinor)]]),
      makeTable(["Vencimentos na abertura", "Entradas", "Saídas", "Movimento líquido", "Documentos"], [
        ["Vencidos", "OVERDUE", openingExposure.overdue], ["Vencem na abertura", "DUE_ON_DAY", openingExposure.dueOnDay],
      ].map(([label, timing, row]) => [label, ...[row.inflowMinor, row.outflowMinor, row.netMinor].map(amount),
        row.documentCount ? button(`${row.documentCount} documento(s) · ${label}`, () => loadDocuments({ date: plan.asOf, timing })) : 0])),
      makeTable(["Período do mês", "Saldo de abertura", "Entradas", "Saídas", "Saldo final", "Dias abaixo do mínimo"], months.map(row => [
        `${row.from} a ${row.to}`, ...[row.openingMinor, row.inflowMinor, row.outflowMinor, row.closingMinor].map(amount), row.daysBelowMinimum,
      ])),
      ...(projection.shortfallPeriods.length ? [shortfallBreakdown("Períodos abaixo do mínimo", projection.shortfallPeriods, amount)] : []),
      fundingForm,
      ...(fundingSchedule.unfundedDays === undefined ? [] : [makeTable(["Indicador após os aportes", "Valor"], [
        ...(fundingSchedule.availableFrom ? [["Disponíveis a partir de", fundingSchedule.availableFrom]] : []),
        ...(fundingSchedule.dailyLimitMinor === undefined ? [] : [["Teto diário", amount(fundingSchedule.dailyLimitMinor)]]),
        ...(fundingSchedule.limitMinor === undefined ? [] : [
          ["Teto de aportes", amount(fundingSchedule.limitMinor)], ["Limite de aportes disponível", amount(fundingSchedule.remainingLimitMinor)],
        ]),
        ["Dias abaixo do mínimo", fundingSchedule.unfundedDays], ["Primeira insuficiência", fundingSchedule.firstUnfundedDate ?? "—"],
        ["Maior insuficiência", amount(fundingSchedule.peakUnfundedMinor)],
      ])]),
      ...(fundingSchedule.contributions.length ? [
        element("h5", "Cronograma indicativo de aportes"),
        element("p", `Aportes acumulados de ${amount(fundingSchedule.totalMinor)}. Saldo final com aportes de ${amount(fundingSchedule.closingAfterFundingMinor)}.`),
        makeTable(["Data", "Aporte no dia", "Aportes acumulados", "Saldo com aportes"], fundingSchedule.contributions
          .map(row => [row.date, ...[row.amountMinor, row.cumulativeMinor, row.closingAfterFundingMinor].map(amount)])),
      ] : []),
      makeTable(["Data", "Entradas", "Saídas", "Saldo final", "Falta para o mínimo", "Documentos"], projection.days.map(day => [day.date,
        ...[day.inflowMinor, day.outflowMinor, day.closingMinor, day.shortfallMinor].map(amount),
        button(`Ver documentos de ${day.date}`, () => loadDocuments({ date: day.date })),
      ])), makeTable(["Valores fora da projeção", "Entradas", "Saídas", "Documentos"], [
        ["BLOCKED", "0", projection.blockedMinor],
        ["UNDATED", projection.undatedInflowMinor, projection.undatedOutflowMinor],
        ["AFTER_HORIZON", projection.beyondHorizonInflowMinor, projection.beyondHorizonOutflowMinor],
      ].map(([reason, inflow, outflow]) => [reasonLabels[reason], amount(inflow), amount(outflow),
        button(`Ver documentos · ${reasonLabels[reason]}`, () => loadDocuments({ reason }))])),
      evidence, download, bankOpeningForm(plan, current), scenarioForm(plan, current));
    } catch (error) { if (version === current) projectionOutput.textContent = error.message; }
  }
  function planFilters() {
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(filters)) {
      const input = value.trim();
      if (input) params.set(key, key === "currency" ? input.toUpperCase() : input);
    }
    return params;
  }
  async function loadPlans(params = planFilters()) {
    if (submit.disabled) return;
    params.set("includeTotal", "1");
    params.set("reviewAction", "1");
    const query = `?${params}`;
    const recordedThrough = params.get("recordedThrough");
    if (recordedThrough) {
      version += 1;
      projectionOutput.replaceChildren();
    }
    submit.disabled = true;
    output.textContent = "Consultando planos…";
    try {
      const { plans, nextCursor, total } = await api(path + query);
      output.replaceChildren(element("p", `${total} plano(s) no recorte da filial.`));
      if (recordedThrough) output.append(element("p", `Situação registrada até o fim de ${recordedThrough} (UTC).`));
      if (!recordedThrough && actor.role === "treasury") output.append(button("Registrar plano de liquidez", () => openOperationalForm("Registrar plano de liquidez", path, [
        { name: "reference", label: "Referência do plano" }, { name: "currency", label: "Moeda (código de três letras)", options: { maxLength: 3, value: "BRL" } },
        { name: "asOf", label: "Data inicial", options: { type: "date", value: asOf } }, { name: "through", label: "Data final", options: { type: "date" } },
        { name: "openingMinor", label: "Saldo inicial em unidades mínimas, como centavos", options: { maxLength: 31 } },
        { name: "minimumMinor", label: "Saldo mínimo em unidades mínimas, como centavos", options: { maxLength: 30 } }, reason,
      ], "Informe valores inteiros na moeda do plano. A projeção aplica os documentos em aberto às premissas aprovadas.")));
      const rows = plans.map(plan => {
        const controls = element("div", undefined, "filter");
        const dossier = element("a", "Baixar premissas e parecer em JSON", "secondary");
        const dossierQuery = new URLSearchParams({ reviewAction: "1", ...(recordedThrough ? { recordedThrough } : {}) });
        dossier.href = `${path}/${encodeURIComponent(plan.id)}/export?${dossierQuery}`;
        const identity = element("details");
        identity.append(element("summary", "Ver UUID do plano"), element("p", plan.id));
        controls.append(dossier, identity);
        if (!recordedThrough && plan.status === "APPROVED") controls.append(button("Ver projeção", () => loadProjection(plan.id)));
        if (plan.reviewAction?.allowed) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label, () => openOperationalForm(
            `${label} plano de liquidez`, `${path}/${encodeURIComponent(plan.id)}/review`, [reason], "", { decision },
          )));
        } else if (!recordedThrough && plan.status === "PENDING") {
          controls.append(element("p", plan.reviewAction?.blocker === "LIQUIDITY_PLAN_SEGREGATION"
            ? "O parecer exige uma pessoa diferente de quem registrou o plano." : "Aguardando parecer da controladoria."));
        }
        return [plan.reference, plan.currency, plan.asOf, plan.through, accountingMoney(plan.openingMinor, plan.currency),
          accountingMoney(plan.minimumMinor, plan.currency), statuses[plan.status], plan.reason, plan.reviewReason ?? "—", controls];
      });
      output.append(rows.length ? makeTable(["Referência", "Moeda", "Início", "Fim", "Saldo inicial", "Saldo mínimo", "Situação", "Justificativa", "Parecer", "Ações"], rows)
        : element("p", "Nenhum plano de liquidez neste recorte da filial."));
      const navigation = element("div", undefined, "filter");
      if (params.has("cursor")) {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        navigation.append(button("Primeira página", () => loadPlans(first)));
      }
      if (nextCursor) {
        const next = new URLSearchParams(params);
        next.set("cursor", nextCursor);
        navigation.append(button("Próximos planos", () => loadPlans(next)));
      }
      const download = element("a", "Baixar página de planos em JSON", "secondary");
      download.href = `${path}/export${query}`;
      download.download = "planos-liquidez.json";
      navigation.append(download);
      output.append(navigation);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void loadPlans();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void loadPlans();
  });
  return details;
}
