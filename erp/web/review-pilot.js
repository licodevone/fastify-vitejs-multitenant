export function renderBank(container, context) {
  const { data, actor, element, button, makeTable, accountingMoney, openOperationalForm } = context;
  const base = "/api/bank/statements";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Extratos da filial"));
  if (actor.role === "treasury") header.append(button("Importar arquivo JSON", () => openOperationalForm("Importar extrato normalizado", base, [
    { name: "statement", label: "Arquivo JSON do extrato", jsonFile: true, options: { type: "file" } },
  ], "Inclua accountCode, accountLabel e entries. Cada linha usa reference, postedOn (AAAA-MM-DD), currency, direction (DEBIT ou CREDIT) e amountMinor.")));
  const rows = data.entries.map(entry => {
    const matched = entry.matchedPurchaseId || entry.matchedSaleId;
    let control = matched ? "Conciliado" : "—";
    if (actor.role === "controller" && entry.matchedSaleId) {
      const receipt = data.orders.find(order => order.id === entry.matchedSaleId)?.receipts.find(item => item.id === entry.matchedReceiptId);
      if (receipt?.reconciliation?.statementEntryId === entry.id) {
        const url = `/api/sales/${encodeURIComponent(entry.matchedSaleId)}/actions/unreconcile`;
        control = button("Desconciliar", () => openOperationalForm(`Desconciliar lançamento ${entry.reference}`, url,
          [{ name: "reason", label: "Justificativa" }], "O crédito fica disponível para outra conciliação. O recebimento da venda é preservado.",
          { receiptId: receipt.id, statementEntryId: entry.id, version: receipt.reconciliation.version ?? 1 }));
      }
    }
    if (actor.role === "controller" && !matched) {
      const choices = entry.direction === "DEBIT" ? data.purchases.filter(purchase => purchase.currency === entry.currency).flatMap(purchase =>
        purchase.payments.filter(payment => payment.status === "RECORDED" && payment.amountMinor === entry.amountMinor).map(payment => [
          JSON.stringify({ purchaseId: purchase.id, paymentId: payment.id }), `${payment.id} · ${purchase.supplier}`,
        ])) : data.orders.filter(order => order.currency === entry.currency).flatMap(order =>
        order.receipts.filter(receipt => !receipt.reconciliation && receipt.amountMinor === entry.amountMinor).map(receipt => [
          JSON.stringify({ saleId: order.id, receiptId: receipt.id }), `${receipt.id} · ${order.customer}`,
        ]));
      if (choices.length) control = button("Conciliar", () => {
        const title = `Conciliar lançamento ${entry.reference}`;
        context.openBankMatch(title, entry.id, choices, entry.direction);
      });
    }
    return [entry.accountCode, entry.postedOn, entry.reference, entry.direction === "DEBIT" ? "Saída" : "Entrada",
      accountingMoney(entry.amountMinor, entry.currency), control];
  });
  container.replaceChildren(header, rows.length ? makeTable(["Conta", "Data", "Referência", "Direção", "Valor", "Conciliação"], rows)
    : element("p", "Nenhum extrato importado nesta filial.", "empty"));
}

export function renderFx(container, { data, actor, api, element, button, field, makeTable, openOperationalForm }) {
  const base = "/api/fx/quotes";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Cotações por empresa"));
  const keyFields = [{ name: "baseCurrency", label: "Moeda de origem" }, { name: "quoteCurrency", label: "Moeda de destino" },
    { name: "rateDate", label: "Data da cotação", options: { type: "date" } }, { name: "source", label: "Fonte" }];
  if (actor.role === "fx_maker") header.append(button("Registrar cotação", () => openOperationalForm("Registrar cotação", base, [
    ...keyFields, { name: "rate", label: "Taxa decimal, com ponto" },
  ])));
  const states = { DRAFT: "Em análise", PENDING: "Em análise", PENDING_REVIEW: "Em análise", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const rows = data.quotes.map(quote => {
    const actions = element("div", undefined, "filter");
    if (actor.role === "fx_checker" && !["APPROVED", "REJECTED"].includes(quote.status)) {
      for (const [decision, title] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) actions.append(button(title,
        () => openOperationalForm(`${title} cotação`, `${base}/${encodeURIComponent(quote.id)}/review`, [{ name: "reason", label: "Justificativa" }], "", { decision })));
    }
    return [quote.baseCurrency, quote.quoteCurrency, quote.rateDate, quote.source, quote.rate, quote.version, states[quote.status] ?? quote.status, actions];
  });
  const form = element("form", undefined, "filter");
  const calculate = element("button", "Simular conversão", "secondary");
  calculate.type = "submit";
  const result = element("p");
  result.setAttribute("aria-live", "polite");
  form.append(...keyFields.map(({ name, label, options }) => field(name, label, options)),
    field("amountMinor", "Valor de origem em unidades mínimas"),
    field("baseScale", "Casas decimais da origem", { type: "number", min: 0, max: 6, value: 2 }),
    field("quoteScale", "Casas decimais do destino", { type: "number", min: 0, max: 6, value: 2 }), calculate);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    values.baseScale = Number(values.baseScale);
    values.quoteScale = Number(values.quoteScale);
    calculate.disabled = true;
    try {
      const { conversion } = await api("/api/fx/conversions", values);
      result.textContent = `${conversion.outputMinor} em unidades mínimas de ${conversion.quoteCurrency} · taxa ${conversion.quote.rate} · versão ${conversion.quote.version}`;
    } catch (error) { result.textContent = error.message; }
    finally { calculate.disabled = false; }
  });
  container.replaceChildren(header, rows.length ? makeTable(["Origem", "Destino", "Data", "Fonte", "Taxa", "Versão", "Situação", "Ações"], rows)
    : element("p", "Nenhuma cotação cadastrada."), element("h3", "Conversão sem lançamento"), form, result);
}

export function renderRegulatory(container, { data, actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const base = "/api/regulatory/changes";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Mudanças regulatórias"));
  const changeFields = change => [{ name: "title", label: "Título", options: { value: change?.title } },
    { name: "jurisdiction", label: "Jurisdição", options: { value: change?.jurisdiction } },
    { name: "effectiveDate", label: "Data de vigência", options: { type: "date", value: change?.effectiveDate } },
    { name: "sourceUrl", label: "Endereço HTTPS da fonte", options: { type: "url", value: change?.sourceUrl } },
    { name: "impact", label: "Impacto registrado", options: { value: change?.impact } }];
  if (actor.role === "regulatory_analyst") header.append(button("Registrar mudança",
    () => openOperationalForm("Registrar mudança regulatória", base, changeFields())));
  const names = { DRAFT: "Rascunho", PREPARED: "Preparada", SIMULATED: "Simulada", IN_REVIEW: "Em revisão",
    APPROVED: "Aprovada", ACTIVATION_RECORDED: "Ativação registrada" };
  const actions = { prepare: "Registrar preparação", simulate: "Registrar simulação", submit: "Enviar para revisão", revise: "Revisar rascunho",
    request_changes: "Solicitar ajustes", approve: "Aprovar", record_activation: "Registrar evidência de ativação" };
  const rows = data.changes.map(change => {
    const path = `${base}/${encodeURIComponent(change.id)}`;
    const tools = element("div", undefined, "filter");
    const history = element("details");
    history.append(element("summary", "Histórico"));
    history.addEventListener("toggle", async () => {
      if (!history.open || history.dataset.loaded) return;
      const result = element("p", "Carregando…");
      history.replaceChildren(history.firstChild, result);
      try {
        const { change: detail } = await api(path);
        result.replaceWith(makeTable(["Etapa", "Data", "Justificativa", "Evidência"], detail.history.map(event => [
          actions[event.action] ?? "Registro", activityDate(event.occurredAt), event.reason ?? "—", event.evidenceReference ?? "—",
        ])));
        history.dataset.loaded = "true";
      } catch (error) { result.textContent = error.message; }
    });
    tools.append(history);
    const available = actor.role === "regulatory_analyst" ? ({ DRAFT: ["revise", "prepare"], PREPARED: ["simulate"], SIMULATED: ["submit"] })[change.status] :
      actor.role === "regulatory_reviewer" && change.status === "IN_REVIEW" ? ["request_changes", "approve"] :
      actor.role === "regulatory_release" && change.status === "APPROVED" ? ["record_activation"] : [];
    for (const action of available ?? []) {
      const fields = [{ name: "reason", label: "Justificativa" }];
      if (action === "revise") fields.unshift(...changeFields(change));
      if (["prepare", "simulate", "record_activation"].includes(action)) fields.push({ name: "evidenceReference", label: "Referência da evidência" });
      tools.append(button(actions[action], () => openOperationalForm(actions[action], `${path}/actions/${action}`, fields)));
    }
    return [change.title, change.jurisdiction, change.effectiveDate, change.impact, change.sourceUrl, names[change.status], tools];
  });
  container.replaceChildren(header, element("p", "A evidência registrada aqui documenta a decisão. A aplicação das regras nos módulos segue um fluxo próprio."),
    rows.length ? makeTable(["Mudança", "Jurisdição", "Vigência", "Impacto", "Fonte", "Etapa", "Ações"], rows)
      : element("p", "Nenhuma mudança registrada nesta filial."));
}
