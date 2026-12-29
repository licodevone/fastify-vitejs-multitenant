import { downloadJson } from './migration-pilot.js';

const bankCandidateDateChoices = [
  ["", "Qualquer data"], ["BEFORE", "Antes da data do extrato"],
  ["SAME_DAY", "Na data do extrato"], ["AFTER", "Depois da data do extrato"],
];

function bankEntryDossierLink(element, id, reference) {
  const dossier = element("a", "Baixar dossiê JSON", "secondary");
  dossier.href = `/api/bank/statements/${encodeURIComponent(id)}/export?auditLink=1&auditDocument=1`;
  dossier.setAttribute("aria-label", `Baixar dossiê JSON do lançamento ${reference}`);
  return dossier;
}

export function renderBank(container, context) {
  const { data, actor, api, element, field, button, makeTable, accountingMoney, openOperationalForm } = context;
  const base = "/api/bank/statements";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Extratos da filial"));
  const entryRow = (entry, targetDocument, candidateDates) => {
    const matched = entry.matchedPurchaseId || entry.matchedSaleId;
    let control = matched ? "Conciliado" : "—";
    if (actor.role === "controller" && entry.matchedPurchaseId) {
      const payment = data.purchases.find(purchase => purchase.id === entry.matchedPurchaseId)?.payments.find(item => item.id === entry.matchedPaymentId);
      if (payment?.reconciliation?.bankStatement?.id === entry.id) {
        const url = `/api/purchases/${encodeURIComponent(entry.matchedPurchaseId)}/actions/unreconcile`;
        control = button("Desconciliar pagamento", () => openOperationalForm(`Desconciliar lançamento ${entry.reference}`, url,
          [{ name: "reason", label: "Justificativa" }], "O débito volta a ficar disponível. O pagamento permanece registrado.",
          { paymentId: payment.id, statementEntryId: entry.id, version: payment.reconciliation.version ?? 1 }));
      }
    }
    if (actor.role === "controller" && entry.matchedSaleId) {
      const order = data.orders.find(order => order.id === entry.matchedSaleId);
      const isRefund = Boolean(entry.matchedRefundId);
      const record = isRefund ? order?.refunds.find(item => item.id === entry.matchedRefundId)
        : order?.receipts.find(item => item.id === entry.matchedReceiptId);
      if (record?.reconciliation?.statementEntryId === entry.id) {
        const url = `/api/sales/${encodeURIComponent(entry.matchedSaleId)}/actions/unreconcile`;
        const key = isRefund ? "refundId" : "receiptId";
        control = button(isRefund ? "Desconciliar reembolso" : "Desconciliar recebimento",
          () => openOperationalForm(`Desconciliar lançamento ${entry.reference}`, url,
            [{ name: "reason", label: "Justificativa" }], "A linha de extrato volta a ficar disponível para conciliação.",
            { [key]: record.id, statementEntryId: entry.id, version: record.reconciliation.version ?? 1 }));
      }
    }
    if (actor.role === "controller" && !matched) {
      control = renderBankMatchCandidates(entry, context, targetDocument, candidateDates);
    } else if (actor.role === "treasury" && !matched) {
      control = renderBankProjectedDocuments(entry, context);
    }
    const dossier = element("div");
    const history = element("details");
    const evidence = element("div");
    evidence.setAttribute("aria-live", "polite");
    const historyForm = element("form", undefined, "filter");
    const historySubmit = element("button", "Consultar eventos", "secondary");
    historySubmit.type = "submit";
    historyForm.append(field("historyAction", "Ação no histórico", { optional: true,
      choices: [["", "Todas"], ["MATCHED", "Conciliação"], ["UNMATCHED", "Desconciliação"]] }),
    field("historyFrom", "Eventos a partir de (UTC)", { type: "date", optional: true }),
    field("historyTo", "Eventos até (UTC)", { type: "date", optional: true }), historySubmit);
    const historyPath = `${base}/${encodeURIComponent(entry.id)}`;
    history.append(element("summary", "Histórico da conciliação"), historyForm, evidence);
    async function loadHistory(filters = [], cursor) {
      if (history.dataset.loading) return;
      history.dataset.loading = "true";
      historySubmit.disabled = true;
      evidence.textContent = "Consultando histórico…";
      const query = new URLSearchParams({ auditLink: "1", auditDocument: "1", historyLimit: "25" });
      if (actor.role === "controller" && matched) query.set("auditLedger", "1");
      for (const [key, value] of filters) if (value) query.set(key, value);
      if (cursor) query.set("historyCursor", cursor);
      try {
        const { reconciliationHistory: events, historyPage, linkAudit, documentAudit, ledgerAudit } = await api(`${historyPath}?${query}`);
        const types = { PURCHASE_PAYMENT: "Pagamento de compra", SALE_RECEIPT: "Recebimento de venda", SALE_REFUND: "Reembolso de venda" };
        const fields = { documentType: "tipo de documento", orderId: "pedido", documentId: "identificador do documento" };
        const status = { CONSISTENT: "O vínculo atual confere com o último evento registrado.", NO_HISTORY: "Conferência indisponível sem eventos na trilha.",
          DIVERGENT: `O vínculo atual diverge do último evento em ${linkAudit.differences.map(field => fields[field]).join(", ")}.` };
        const documentStatus = { CONSISTENT: "O documento e o extrato conferem.", DIVERGENT: "O documento tem divergências com o extrato.",
          DOCUMENT_MISSING: "O documento conciliado está ausente nesta filial.", UNMATCHED: "Lançamento sem documento conciliado." };
        const auditFields = { currency: "Moeda", direction: "Direção", amountMinor: "Valor em unidades mínimas",
          statementEntryId: "Vínculo com o lançamento", paymentStatus: "Situação do pagamento" };
        evidence.replaceChildren(element("p", status[linkAudit.status]), element("p", documentStatus[documentAudit.status]));
        if (documentAudit.differences.length) evidence.append(makeTable(["Campo", "Esperado", "Documento"],
          documentAudit.differences.map(row => [auditFields[row.field], row.statement, row.document ?? "—"])));
        if (ledgerAudit) {
          const ledgerStatuses = { CONSISTENT: "A partida original confere com o extrato.", DIVERGENT: "A partida original diverge do extrato.",
            MISSING_ENTRY: "Partida original ausente no razão.", AMBIGUOUS: "Há mais de uma partida original no razão.",
            UNMATCHED: "Lançamento sem documento conciliado." };
          evidence.append(element("p", ledgerStatuses[ledgerAudit.status]));
          if (ledgerAudit.entry) {
            const posting = ledgerAudit.entry;
            evidence.append(makeTable(["Partida", "Competência", "Contas", "Valor no razão", "Estornada"],
              [[posting.id, posting.period, posting.accounts.join(", ") || "—", accountingMoney(posting.amountMinor, posting.currency),
                posting.reversed ? "Sim" : "Não"]]));
          }
        }
        evidence.append(events.length ? makeTable(["Ação", "Documento", "Pedido", "Responsável", "Data"], events.map(event => [
          event.action === "MATCHED" ? "Conciliado" : "Desconciliado", `${types[event.documentType]} · ${event.documentId}`,
          event.orderId, event.actorId, context.activityDate(event.occurredAt),
        ])) : element("p", "Nenhum evento neste recorte."));
        const download = element("a", "Baixar dossiê com esta página em JSON", "secondary");
        download.href = `${historyPath}/export?${query}`;
        evidence.append(element("p", `${historyPage.total} eventos no recorte.`), download);
        if (cursor) evidence.append(button("Primeira página", () => void loadHistory(filters)));
        if (historyPage.nextCursor) evidence.append(button("Próxima página", () => void loadHistory(filters, historyPage.nextCursor)));
        history.dataset.loaded = "true";
      } catch (error) { evidence.textContent = error.message; }
      finally { delete history.dataset.loading; historySubmit.disabled = false; }
    }
    history.addEventListener("toggle", () => {
      if (history.open && !history.dataset.loaded) void loadHistory();
    });
    historyForm.addEventListener("submit", event => {
      event.preventDefault();
      void loadHistory(new FormData(historyForm));
    });
    dossier.append(history, bankEntryDossierLink(element, entry.id, entry.reference));
    if (matched) dossier.append(renderBankProjectedDocuments(entry, context));
    return [entry.accountCode, entry.postedOn, entry.reference, entry.direction === "DEBIT" ? "Saída" : "Entrada",
      accountingMoney(entry.amountMinor, entry.currency), control, dossier];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar extratos", "secondary");
  submit.type = "submit";
  const pendingOriginLabels = { IMPORTED: "Desde a importação", REOPENED: "Reaberta após desconciliação",
    DIVERGENT: "Divergente da trilha" };
  form.append(field("accountCode", "Código da conta", { optional: true, maxLength: 32 }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }),
    field("from", "Lançamentos a partir de", { type: "date", optional: true }),
    field("to", "Lançamentos até", { type: "date", optional: true }),
    field("nearDate", "Data para priorização", { type: "date", optional: true }),
    field("maxDays", "Distância máxima da data em dias", { type: "number", min: 0, max: 366, optional: true }),
    field("datePosition", "Posição da data de referência em relação ao extrato", { optional: true, choices: bankCandidateDateChoices }),
    field("minimumPendingHours", "Mínimo de horas sem conciliação", { type: "number", min: 0, max: 87600, optional: true }),
    field("pendingOrigin", "Origem da pendência", { optional: true,
      choices: [["", "Qualquer lançamento"], ["ALL", "Todas as pendências"], ...Object.entries(pendingOriginLabels)] }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("direction", "Direção", { optional: true, choices: [["", "Todas"], ["CREDIT", "Entrada"], ["DEBIT", "Saída"]] }),
    field("amountMinor", "Valor exato em unidades mínimas (ex. centavos)", { optional: true, inputMode: "numeric", maxLength: 16 }),
    field("matchedOrderId", "UUID do pedido conciliado", { optional: true, maxLength: 36 }),
    field("matchedDocumentType", "Documento conciliado", { optional: true,
      choices: [["", "Todos"], ["PURCHASE_PAYMENT", "Pagamento de compra"], ["SALE_RECEIPT", "Recebimento de venda"], ["SALE_REFUND", "Reembolso de venda"]] }),
    field("linkStatus", "Confronto com a trilha", { optional: true,
      choices: [["", "—"], ["ALL", "Conferir todos"], ["CONSISTENT", "Consistente"], ["DIVERGENT", "Divergente"], ["NO_HISTORY", "Sem histórico"]] }),
    field("status", "Conciliação", { optional: true, choices: [["", "Todas"], ["MATCHED", "Conciliadas"], ["UNMATCHED", "A conciliar"]] }));
  const ledgerLabels = { CONSISTENT: "Confere", DIVERGENT: "Divergente", MISSING_ENTRY: "Partida ausente",
    AMBIGUOUS: "Mais de uma partida", UNMATCHED: "A conciliar" };
  if (actor.role === "controller") form.append(field("ledgerStatus", "Conferência com o razão", { optional: true,
    choices: [["", "—"], ["ALL", "Conferir todos"], ...Object.entries(ledgerLabels)] }));
  form.append(submit);
  const output = element("div");
  const notice = element("p");
  notice.setAttribute("role", "status");
  let current = new URLSearchParams();
  let cursor;
  let currentCandidate;
  let requestVersion = 0;
  const next = button("Próxima página", () => {
    const params = new URLSearchParams(current);
    params.set("cursor", cursor);
    void loadPage(params, currentCandidate);
  });
  function show({ entries, summary, netByCurrency, movementsByAccount, linkAuditSummary, ledgerAuditSummary, pendingOriginSummary,
    truncated, nextCursor },
    params = new URLSearchParams({ accountTotals: "1" }), targetDocument) {
    output.replaceChildren();
    if (summary.length) output.append(makeTable(["Moeda", "Direção", "Conciliação", "Linhas no recorte", "Valor no recorte"],
      summary.map(row => [row.currency, row.direction === "DEBIT" ? "Saída" : "Entrada",
        row.status === "MATCHED" ? "Conciliado" : "A conciliar", row.count, accountingMoney(row.amountMinor, row.currency)])));
    if (netByCurrency.length) output.append(makeTable(["Moeda", "Movimentação líquida do recorte"],
      netByCurrency.map(row => [row.currency, accountingMoney(row.netMinor, row.currency)])));
    if (movementsByAccount?.length) output.append(element("h3", "Movimentação por conta bancária"),
      makeTable(["Conta", "Moeda", "Lançamentos", "A conciliar", "Entradas", "Saídas", "Movimentação líquida"],
        movementsByAccount.map(row => [row.accountCode, row.currency, row.entryCount, row.unmatchedCount,
          accountingMoney(row.creditMinor, row.currency), accountingMoney(row.debitMinor, row.currency),
          accountingMoney(row.netMinor, row.currency)])));
    const columns = ["Conta", "Data", "Referência", "Direção", "Valor", "Conciliação", "Dossiê"];
    const nearDate = params.get("nearDate");
    if (nearDate) columns.splice(2, 0, `Dias em relação a ${nearDate}`);
    const showingPendingAge = params.has("minimumPendingHours") || params.has("pendingAge") || params.has("pendingOrigin");
    if (showingPendingAge) columns.push("Pendente desde", "Horas pendentes");
    if (pendingOriginSummary) {
      columns.push("Origem da pendência");
      if (pendingOriginSummary.length) output.append(makeTable(["Origem da pendência", "Moeda", "Direção", "Linhas", "Valor"],
        pendingOriginSummary.map(row => [pendingOriginLabels[row.origin], row.currency, row.direction === "DEBIT" ? "Saída" : "Entrada",
          row.count, accountingMoney(row.amountMinor, row.currency)])));
    }
    const linkLabels = { CONSISTENT: "Consistente", DIVERGENT: "Divergente", NO_HISTORY: "Sem histórico" };
    if (linkAuditSummary) {
      columns.push("Trilha");
      output.append(element("h3", "Conferência do vínculo com a trilha"),
        makeTable(["Consistentes", "Divergentes", "Sem histórico"],
          [[linkAuditSummary.consistent, linkAuditSummary.divergent, linkAuditSummary.noHistory]]));
    }
    if (ledgerAuditSummary) {
      const { consistent, divergent, missingEntry, ambiguous, unmatched } = ledgerAuditSummary;
      columns.push("Razão");
      output.append(element("h3", "Conferência das partidas no razão"),
        makeTable(Object.values(ledgerLabels), [[consistent, divergent, missingEntry, ambiguous, unmatched]]));
    }
    output.append(entries.length
      ? makeTable(columns, entries.map(entry => {
        const row = entryRow(entry, targetDocument, targetDocument ? {
          through: params.get("to"), maxDays: params.get("maxDays"), datePosition: params.get("datePosition"),
        } : undefined);
        if (nearDate) row.splice(2, 0, entry.daysFromReference);
        if (showingPendingAge) row.push(entry.pendingSince ? context.activityDate(entry.pendingSince) : "—",
          entry.pendingHours ?? "—");
        if (pendingOriginSummary) row.push(pendingOriginLabels[entry.pendingOrigin]);
        if (linkAuditSummary) row.push(linkLabels[entry.linkAudit.status]);
        if (ledgerAuditSummary) row.push(ledgerLabels[entry.ledgerAudit.status]);
        return row;
      }))
      : element("p", "Nenhuma linha de extrato neste recorte.", "empty"));
    if (truncated) output.append(element("p", "O resumo inclui as linhas além do limite exibido."));
    const download = element("a", "Baixar extratos em JSON", "secondary");
    download.href = params.size ? `${base}/export?${params}` : `${base}/export`;
    output.append(download);
    current = params;
    currentCandidate = targetDocument;
    cursor = nextCursor;
    next.hidden = !cursor;
  }
  async function loadPage(params, targetDocument) {
    params.set("accountTotals", "1");
    const version = ++requestVersion;
    submit.disabled = next.disabled = true;
    notice.textContent = "Consultando extratos…";
    try {
      const registry = await api(params.size ? `${base}?${params}` : base);
      if (version !== requestVersion) return;
      show(registry, params, targetDocument);
      notice.textContent = `Linhas exibidas: ${registry.entries.length}.`;
    } catch (error) {
      if (version === requestVersion) notice.textContent = error.message;
    } finally {
      if (version === requestVersion) submit.disabled = next.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    for (const key of ["accountCode", "currency"]) {
      if (params.has(key)) params.set(key, params.get(key).toUpperCase());
    }
    void loadPage(params);
  });
  show(data.statementRegistry);
  const worklist = renderBankWorklist({ ...context, openMatchingStatements(row, { through, maxDays, datePosition }) {
    form.reset();
    const params = new URLSearchParams({ currency: row.currency, direction: row.direction, amountMinor: row.amountMinor,
      status: "UNMATCHED", nearDate: row.recordedOn });
    if (through) params.set("to", through);
    if (maxDays !== null) params.set("maxDays", maxDays);
    if (datePosition) params.set("datePosition", datePosition);
    for (const [name, value] of params) form.elements.namedItem(name).value = value;
    form.elements.namedItem("amountMinor").focus();
    void loadPage(params, { source: row.source, documentId: row.documentId, reference: row.reference });
  } });
  container.replaceChildren(header, form, notice, output, next, renderBankBalanceCheck(base, context),
    renderBankBalanceEvidence(`${base}/balance-check/evidence`, context),
    renderBankImportReceipts(base, { ...context, openReceiptWorklist: worklist.openReceipt }), worklist.section,
    renderBankReconciliationEvents(context));
  if (actor.role === "treasury") header.after(renderBankImportPreview(base, context));
  if (context.worklistSelection) worklist.openInvoice(context.worklistSelection);
}

function renderBankBalanceCheck(base, { actor, api, element, field, button, makeTable, accountingMoney, openOperationalForm }) {
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir saldo", "secondary");
  submit.type = "submit";
  form.append(field("accountCode", "Conta interna do extrato", { maxLength: 32 }),
    field("currency", "Moeda", { value: "BRL", maxLength: 3 }),
    field("from", "Data inicial do extrato", { type: "date" }),
    field("to", "Data final do extrato", { type: "date" }),
    field("asOf", "Registros bancários até (UTC)", { type: "date", optional: true }),
    field("openingMinor", "Saldo inicial em unidades mínimas", { maxLength: 39 }),
    field("declaredClosingMinor", "Saldo final informado em unidades mínimas", { maxLength: 39 }),
    field("daily", "Detalhamento", { optional: true, choices: [["", "Somente resumo"], ["1", "Incluir evolução diária"]] }),
    field("checkpoints", "Saldos declarados por data em JSON", { optional: true, multiline: true,
      placeholder: '[{"date":"2026-12-20","closingMinor":"10000","creditMinor":"1500","debitMinor":"500"}]' }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
    const checkpointInput = params.get("checkpoints");
    params.delete("checkpoints");
    if (!params.get("daily")) params.delete("daily");
    if (!params.get("asOf")) params.delete("asOf");
    for (const key of ["accountCode", "currency"]) params.set(key, params.get(key).toUpperCase());
    const url = `${base}/balance-check?${params}`;
    submit.disabled = true;
    output.textContent = "Conferindo os lançamentos do período…";
    try {
      let checkpoints;
      if (checkpointInput) {
        try { checkpoints = JSON.parse(checkpointInput); }
        catch { throw new Error("Informe os saldos por data em JSON válido."); }
      }
      const report = checkpointInput
        ? await api(`${base}/balance-check/checkpoints`, { ...Object.fromEntries(params), checkpoints }) : await api(url);
      const status = { NO_ENTRIES: "Sem lançamentos na conta e moeda no período",
        CONSISTENT: "O saldo final calculado confere com o valor informado",
        DIVERGENT: "O saldo final calculado diverge do valor informado" };
      const amount = key => accountingMoney(report[key], report.currency);
      const download = checkpointInput ? button("Baixar conferência em JSON",
        () => downloadJson(element, report, "conferencia-saldos-por-data.json")) : element("a", "Baixar conferência em JSON", "secondary");
      if (!checkpointInput) download.href = `${url}&download=1`;
      output.replaceChildren(element("p", status[report.status]),
        makeTable(["Saldo inicial", "Créditos", "Débitos", "Saldo calculado", "Saldo informado", "Diferença"],
          [["openingMinor", "creditMinor", "debitMinor", "calculatedClosingMinor", "declaredClosingMinor", "differenceMinor"].map(amount)]),
        makeTable(["Lançamentos", "Sem conciliação", "Créditos sem conciliação", "Débitos sem conciliação"],
          [[report.entryCount, report.unmatchedCount, amount("unmatchedCreditMinor"), amount("unmatchedDebitMinor")]]),
        download);
      if (report.asOf) output.prepend(element("p", `Importações e conciliações registradas até o fim de ${report.asOf} (UTC).`));
      if (report.checkpoints) {
        const { consistent, divergent } = report.checkpointSummary;
        download.before(element("p", `${consistent} saldo(s) por data conferem e ${divergent} divergem.`),
          makeTable(["Data informada", "Lançamentos na data", "Saldo informado", "Saldo calculado", "Diferença"],
            report.checkpoints.map(row => [row.date, row.entryCount, ...["declaredClosingMinor", "calculatedClosingMinor", "differenceMinor"]
              .map(key => accountingMoney(row[key], report.currency))])));
      }
      if (checkpointInput && actor.role === "treasury" && !report.asOf) {
        output.append(button("Registrar evidência da conferência", () => openOperationalForm("Registrar evidência de saldo",
          `${base}/balance-check/evidence`, [{ name: "sourceReference", label: "Referência do extrato de origem", options: { maxLength: 160 } }],
          "A conferência será recalculada antes do registro.", { ...Object.fromEntries(params), checkpoints })));
      }
      if (report.movementSummary) {
        const { consistent, divergent } = report.movementSummary;
        download.before(element("p", `Créditos e débitos conferem em ${consistent} dia(s) e divergem em ${divergent}.`),
          makeTable(["Data", "Crédito informado", "Crédito importado", "Diferença de créditos",
            "Débito informado", "Débito importado", "Diferença de débitos"],
          report.checkpoints.filter(row => row.movements).map(({ date, movements }) => [date,
            ...["declaredCreditMinor", "calculatedCreditMinor", "creditDifferenceMinor",
              "declaredDebitMinor", "calculatedDebitMinor", "debitDifferenceMinor"]
              .map(key => accountingMoney(movements[key], report.currency))])));
      }
      if (report.dailyBalances?.length) {
        download.before(makeTable(["Data do lançamento", "Saldo anterior", "Créditos", "Débitos", "Saldo calculado",
          "Lançamentos", "Sem conciliação", "Créditos sem conciliação", "Débitos sem conciliação"],
        report.dailyBalances.map(day => [day.postedOn, ...["openingMinor", "creditMinor", "debitMinor", "closingMinor"]
          .map(key => accountingMoney(day[key], report.currency)), day.entryCount, day.unmatchedCount,
          ...["unmatchedCreditMinor", "unmatchedDebitMinor"].map(key => accountingMoney(day[key], report.currency))])));
      }
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  section.append(element("summary", "Conferir saldo do extrato"),
    element("p", "Use centavos para BRL e sinal negativo para saldos devedores. Para conferir créditos e débitos por dia, informe os dois totais não negativos na mesma data."),
    form, output);
  return section;
}

function renderBankBalanceEvidence(path, { api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney }) {
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar evidências", "secondary");
  submit.type = "submit";
  form.append(field("accountCode", "Conta do extrato", { optional: true, maxLength: 32 }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("recordedFrom", "Registro a partir de (UTC)", { optional: true, type: "date" }),
    field("recordedTo", "Registro até (UTC)", { optional: true, type: "date" }),
    field("asOf", "Situação do registro até (UTC)", { optional: true, type: "date" }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { optional: true, type: "date" }),
    field("reviewedTo", "Parecer até (UTC)", { optional: true, type: "date" }),
    field("minReviewHours", "Mínimo de horas até o parecer", { optional: true, type: "number", min: 0, max: 87600 }),
    field("reviewStatus", "Situação do parecer", { choices: [
      ["ALL", "Todas"], ["PENDING", "Pendentes"], ["APPROVED", "Aprovadas"], ["REJECTED", "Rejeitadas"],
    ] }),
    field("validity", "Vigência das evidências aprovadas", { optional: true, choices: [
      ["", "Somente parecer registrado"], ["1", "Conferir com o extrato atual"],
    ] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  let activeFilters = new URLSearchParams({ reviewStatus: "ALL" });
  async function load(cursor, filters = activeFilters) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando evidências do extrato…";
    try {
      const params = new URLSearchParams(filters);
      if (cursor) params.set("cursor", cursor);
      const page = await api(`${path}?${params}`);
      activeFilters = filters;
      const consultValidity = Boolean(page.validitySummary);
      const showReviewHours = ["reviewedFrom", "reviewedTo", "minReviewHours"].some(key => params.has(key));
      const cutoff = page.filters?.asOf;
      const columns = ["Extrato", "Conta e moeda", "Período", "Registrado em", "Parecer",
        ...(showReviewHours ? ["Horas até o parecer"] : []), ...(consultValidity ? ["Vigência atual"] : []), "Ações"];
      output.replaceChildren(page.evidence.length ? makeTable(columns,
        page.evidence.map(row => {
          const controls = element("div", undefined, "filter");
          const endpoint = `${path}/${encodeURIComponent(row.id)}`;
          const download = element("a", cutoff ? "Baixar dossiê histórico em JSON" : "Baixar dossiê em JSON", "secondary");
          const dossierQuery = new URLSearchParams({ download: "1", ...(cutoff ? { asOf: cutoff } : {}) });
          download.href = `${endpoint}?${dossierQuery}`;
          const comparison = element("details");
          const comparisonOutput = element("div");
          comparisonOutput.setAttribute("aria-live", "polite");
          comparison.append(element("summary", "Comparar com o extrato atual"), comparisonOutput);
          comparison.addEventListener("toggle", async () => {
            if (!comparison.open || comparison.dataset.loading) return;
            comparison.dataset.loading = "true";
            comparisonOutput.textContent = "Conferindo a evidência…";
            try {
              const query = new URLSearchParams({ approvalDetail: "1", ...(cutoff ? {} : { reviewActions: "1" }) });
              const report = await api(`${endpoint}/comparison?${query}`);
              const comparisonDownload = element("a", "Baixar comparação em JSON", "secondary");
              comparisonDownload.href = `${endpoint}/comparison?${query}&download=1`;
              const amount = value => accountingMoney(value ?? "0", report.currency);
              const pair = (change, key) => `${amount(change.recorded?.[key])} → ${amount(change.current?.[key])}`;
              comparisonOutput.replaceChildren(element("p", report.status === "CURRENT"
                ? "Os lançamentos mantêm os totais registrados." : "Os lançamentos mudaram após o registro."),
              element("p", `Saldo registrado ${amount(report.recordedClosingMinor)} · Saldo atual ${amount(report.currentClosingMinor)}`),
              comparisonDownload);
              const { recorded, current, evidenceBlocker } = report.approvalDetail;
              const closingStates = { CONSISTENT: "Consistente", DIVERGENT: "Divergente", NO_ENTRIES: "Sem lançamentos" };
              const approvalLabels = { BANK_BALANCE_EVIDENCE_NOT_READY: "A conferência registrada tem pendências para aprovação.",
                BANK_BALANCE_EVIDENCE_OUTDATED: "A aprovação exige uma nova conferência dos movimentos atuais." };
              const dates = values => values.join(" · ") || "—";
              comparisonDownload.before(element("p", approvalLabels[evidenceBlocker] ?? "A evidência atende aos critérios de saldo e movimentos."),
                makeTable(["Conferência", "Saldo final", "Datas sem totais de créditos e débitos", "Datas com saldos divergentes",
                  "Datas com créditos ou débitos divergentes"], [["Registrada", recorded], ["Atual", current]].map(([name, assessment]) =>
                  [name, closingStates[assessment.closingStatus] ?? assessment.closingStatus, dates(assessment.missingMovementDates),
                    dates(assessment.divergentClosingDates), dates(assessment.divergentMovementDates)])));
              if (report.changes.length) comparisonDownload.before(makeTable(
                ["Data", "Lançamentos", "Créditos", "Débitos", "Pendências de conciliação"],
                report.changes.map(change => [change.date, `${change.recorded?.entryCount ?? "0"} → ${change.current?.entryCount ?? "0"}`,
                  pair(change, "creditMinor"), pair(change, "debitMinor"),
                  `${change.recorded?.unmatchedCount ?? "0"} → ${change.current?.unmatchedCount ?? "0"}`])));
              if (report.reviewActions) {
                const actionLabels = { ...approvalLabels, BANK_STATEMENT_ACCESS_DENIED: "O parecer exige o perfil de controladoria.",
                  BANK_BALANCE_EVIDENCE_SEGREGATION: "O parecer exige uma pessoa diferente de quem registrou a evidência.",
                  BANK_BALANCE_EVIDENCE_REVIEWED: "A evidência já recebeu um parecer." };
                for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
                  const action = report.reviewActions[decision];
                  comparisonDownload.before(action.allowed ? button(label, () => openOperationalForm(`${label} a evidência de saldo`, `${endpoint}/review`,
                    [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "Registre a justificativa do parecer.", { decision }))
                    : element("p", `${label} · ${actionLabels[action.blocker] ?? action.blocker}`));
                }
              }
            } catch (error) { comparisonOutput.textContent = error.message; }
            finally { delete comparison.dataset.loading; }
          });
          controls.append(download, comparison);
          const status = row.decision === "approve" ? "Aprovada" : row.decision === "reject" ? "Rejeitada" : "Pendente";
          const validity = row.validity === "CURRENT" ? "Vigente" : row.validity === "OUTDATED" ? "Desatualizada" : "—";
          return [row.sourceReference, `${row.accountCode} · ${row.currency}`, `${row.from} a ${row.to}`,
            activityDate(row.createdAt), status, ...(showReviewHours ? [row.reviewHours ?? "—"] : []),
            ...(consultValidity ? [validity] : []), controls];
        })) : element("p", "Nenhuma evidência de saldo nesta página."));
      const { pending, approved, rejected } = page.reviewSummary;
      output.prepend(element("p", `${page.filteredCount} evidência(s) no recorte. ${pending} pendente(s), ${approved} aprovada(s) e ${rejected} rejeitada(s) antes do filtro de situação.`));
      if (consultValidity) {
        const { current, outdated } = page.validitySummary;
        output.prepend(element("p", `A conferência desta página com o extrato atual encontrou ${current} evidência(s) vigente(s) e ${outdated} desatualizada(s).`));
      }
      if (cutoff) output.prepend(element("p", `Registros e pareceres até ${cutoff} (UTC).`));
      const registryDownload = element("a", "Baixar página do registro em JSON", "secondary");
      registryDownload.href = `${path}?${params}&download=1`;
      output.append(registryDownload);
      if (cursor) output.append(button("Primeira página", () => void load()));
      if (page.nextCursor) output.append(button("Próxima página", () => void load(page.nextCursor)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const filters = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    for (const key of ["accountCode", "currency"]) if (filters.has(key)) filters.set(key, filters.get(key).toUpperCase());
    void load(undefined, filters);
  });
  section.append(element("summary", "Evidências da conferência de saldo"), form, output);
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  return section;
}

function renderBankReconciliationEvents({ api, element, field, button, makeTable, accountingMoney, activityDate }) {
  const path = "/api/bank/reconciliation-events";
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const actions = { MATCHED: "Conciliação", UNMATCHED: "Desconciliação" };
  const directions = { CREDIT: "Entrada", DEBIT: "Saída" };
  const documents = { PURCHASE_PAYMENT: "Pagamento de compra", SALE_RECEIPT: "Recebimento de venda", SALE_REFUND: "Reembolso de venda" };
  const today = new Date().toISOString().slice(0, 10);
  const submit = element("button", "Consultar trilha", "secondary");
  submit.type = "submit";
  form.append(field("eventFrom", "Ações a partir de (UTC)", { type: "date", value: `${today.slice(0, 7)}-01`, optional: true }),
    field("eventTo", "Ações até (UTC)", { type: "date", value: today, optional: true }),
    field("accountCode", "Código da conta", { optional: true, maxLength: 32 }),
    field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("direction", "Direção do lançamento", { optional: true, choices: [["", "Todas"], ...Object.entries(directions)] }),
    field("minAmountMinor", "Valor mínimo em unidades mínimas da moeda", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("maxAmountMinor", "Valor máximo em unidades mínimas da moeda", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("statementEntryId", "UUID da linha do extrato", { optional: true, maxLength: 36 }),
    field("reference", "Trecho da referência do extrato", { optional: true, maxLength: 120 }),
    field("orderId", "UUID do pedido", { optional: true, maxLength: 36 }),
    field("documentType", "Tipo de documento", { optional: true, choices: [["", "Todos"], ...Object.entries(documents)] }),
    field("documentId", "Referência completa do documento", { optional: true, maxLength: 120 }),
    field("action", "Ação", { optional: true, choices: [["", "Todas"], ...Object.entries(actions)] }),
    field("minimumUnmatches", "Mínimo de desconciliações por linha no intervalo", { optional: true, type: "number", min: 1, max: 1000 }),
    field("minimumFirstMatchMinutes", "Mínimo de minutos até a primeira conciliação", { optional: true, type: "number", min: 0, max: 5256000 }),
    submit);

  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando a trilha de conciliação…";
    try {
      const query = params.toString();
      const report = await api(`${path}?${query}`);
      output.replaceChildren();
      if (report.firstMatchTiming?.length) {
        output.append(element("h4", "Minutos da importação até a primeira conciliação"),
          makeTable(["Conta", "Moeda", "Direção", "Medições", "Datas inconsistentes", "Mínimo", "Média", "Máximo"],
            report.firstMatchTiming.map(row => [row.accountCode, row.currency, directions[row.direction], row.measuredCount,
              row.invalidChronologyCount, row.minimumMinutes ?? "—", row.averageMinutes ?? "—", row.maximumMinutes ?? "—"])));
      }
      if (report.activityByDirection.length) output.append(element("h4", "Atividade por moeda e direção"),
        makeTable(["Moeda", "Direção", "Linhas distintas", "Conciliações", "Valor das conciliações",
          "Desconciliações", "Valor das desconciliações"], report.activityByDirection.map(row => [
          row.currency, directions[row.direction], row.statementEntryCount, row.matchedEventCount,
          accountingMoney(row.matchedAmountMinor, row.currency), row.unmatchedEventCount,
          accountingMoney(row.unmatchedAmountMinor, row.currency),
        ])));
      if (report.summary.length) output.append(makeTable(["Ação", "Tipo de documento", "Moeda", "Ações no recorte", "Linhas distintas",
        "Soma dos valores por ação"], report.summary.map(row => [actions[row.action], documents[row.documentType], row.currency,
        row.eventCount, row.statementEntryCount, accountingMoney(row.amountMinor, row.currency)])));
      if (report.events.length) output.append(makeTable(["Data", "Ação", "Conta", "Referência", "Documento", "Direção", "Valor da linha",
        "Desconciliações da linha no intervalo", "Minutos até a primeira conciliação", "Responsável", "Linha do extrato"],
        report.events.map(row => {
          const controls = element("div", undefined, "filter");
          controls.append(bankEntryDossierLink(element, row.statementEntryId, row.reference));
          if (!report.filters.statementEntryId) controls.append(button("Filtrar por esta linha", () => {
            const next = new URLSearchParams(params);
            next.delete("cursor");
            next.set("statementEntryId", row.statementEntryId);
            const input = form.elements.namedItem("statementEntryId");
            input.value = row.statementEntryId;
            input.focus();
            void load(next);
          }));
          return [activityDate(row.occurredAt), actions[row.action], row.accountCode, row.reference,
            `${documents[row.documentType]} · ${row.documentId}`, directions[row.direction], accountingMoney(row.amountMinor, row.currency),
            row.entryUnmatchedEventCount, row.isFirstMatch ? row.firstMatchMinutes ?? "Data inconsistente" : "—", row.actorId, controls];
        })));
      else output.append(element("p", "Nenhuma ação registrada nesta página."));
      const download = element("a", "Baixar trilha em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      output.append(download);
      if (report.nextCursor) output.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", report.nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams({ firstMatchTiming: "1" });
    for (const [key, value] of new FormData(form)) {
      const term = value.trim();
      if (term) params.set(key, ["accountCode", "currency"].includes(key) ? term.toUpperCase() : term);
    }
    void load(params);
  });
  section.append(element("summary", "Trilha de conciliações e desconciliações"), form, output);
  return section;
}

function renderBankProjectedDocuments(entry, { actor, api, button, element, field, makeTable, accountingMoney, openOperationalForm, activityDate }) {
  const path = `/api/bank/statements/${encodeURIComponent(entry.id)}/projected-documents`;
  const labels = { payableMinor: "Pagamento previsto", blockedPayableMinor: "Pagamento bloqueado",
    collectibleMinor: "Recebimento previsto", refundableMinor: "Reembolso previsto" };
  const auditLabels = { AWAITING_MATCH: "Aguardando conciliação", CONFIRMED: "Vínculo confirmado com a fatura conferida",
    UNLINKED: "Vínculo desfeito após a conferência", UNVERIFIED: "Vínculo com evidência incompleta", DIVERGENT: "Vínculo divergente" };
  const auditFields = { documentType: "tipo", orderId: "pedido", invoiceId: "fatura", currency: "moeda", amountMinor: "valor",
    direction: "direção", statementEntryId: "linha do extrato", paymentStatus: "situação do pagamento", linkHistory: "trilha de conciliação" };
  const details = element("details");
  const form = element("form", undefined, "filter");
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  const submit = element("button", "Conferir valores projetados", "secondary");
  submit.type = "submit";
  form.append(field("dueFrom", "Vencimento a partir de", { type: "date", optional: true }),
    field("dueTo", "Vencimento até", { type: "date", optional: true }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const query = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    submit.disabled = true;
    status.textContent = "Consultando saldos em aberto…";
    output.replaceChildren();
    try {
      const report = await api(`${path}?${query}`);
      const count = Object.values(report.summary).reduce((total, value) => total + value, 0);
      status.textContent = report.entry.matched ? "Lançamento já conciliado." : count
        ? `Exibindo ${report.documents.length} de ${count} documentos de mesmo valor.`
        : "Nenhum documento projetado de mesmo valor neste recorte.";
      const register = actor?.role === "controller" && actor.id !== entry.importedBy && !report.entry.matched && !report.review;
      if (report.review) {
        const { document, reviewedBy, reviewedAt, reason } = report.review;
        output.append(element("h4", "Conferência registrada"),
          makeTable(["Tipo", "Pedido", "Documento", "Saldo conferido", "Responsável", "Data", "Justificativa"],
            [[labels[document.field], document.documentId, document.invoiceId, accountingMoney(document.amountMinor, document.currency),
              reviewedBy, activityDate(reviewedAt), reason]]));
        const { status: auditStatus, current, latestEvent, differences } = report.reconciliationAudit;
        output.append(element("p", auditLabels[auditStatus]));
        if (current) output.append(makeTable(["Pedido vinculado", "Fatura vinculada", "Referência efetiva"],
          [[current.orderId, current.invoiceId ?? "—", current.documentId]]));
        if (latestEvent) output.append(makeTable(["Último evento após a conferência", "Referência", "Responsável", "Data"], [[
          latestEvent.action === "MATCHED" ? "Conciliação" : "Desconciliação", latestEvent.documentId,
          latestEvent.actorId, activityDate(latestEvent.occurredAt),
        ]]));
        if (differences.length) output.append(element("p", `Divergências em ${differences.map(field => auditFields[field]).join(", ")}.`));
      }
      if (report.reconciliationCandidates?.documents.length) {
        const { kind, documents, truncated } = report.reconciliationCandidates;
        const canMatch = actor?.role === "controller";
        const reasonFields = kind === "SUPPLIER_PAYMENT" ? [] : [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }];
        output.append(element("h4", "Documentos registrados da fatura conferida"),
          makeTable(["Referência", "Data no ERP", ...(canMatch ? ["Ação"] : [])], documents.map(row => [
            row.reference, row.occurredAt ? activityDate(row.occurredAt) : "—",
            ...(canMatch ? [button("Conciliar documento registrado", () => openOperationalForm(
              `Conciliar ${row.reference}`, `${path}/reconcile`, reasonFields,
              "Confirme o vínculo da linha do extrato com este documento registrado.", { reference: row.reference }))] : []),
          ])));
        if (truncated) output.append(element("p", "Exibindo os 100 documentos registrados mais recentes."));
      } else if (report.review && !report.entry.matched) {
        output.append(element("p", "Aguardando um pagamento, recebimento ou reembolso registrado compatível."));
      }
      if (report.documents.length) output.append(makeTable(["Tipo", "Contraparte", "Pedido", "Nota ou fatura", "Vencimento", "Saldo",
        ...(register ? ["Ações"] : [])], report.documents.map(row => [
        labels[row.field], row.counterparty ?? "—", row.documentId, row.invoiceId, row.dueDate ?? "—",
        accountingMoney(row.amountMinor, row.currency),
        ...(register ? [button("Registrar conferência", () => openOperationalForm(`Conferir documento ${row.invoiceId}`, `${path}/review`,
          [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }],
          "A linha continua disponível para conciliação com um pagamento, recebimento ou reembolso efetivo.",
          { documentId: row.documentId, invoiceId: row.invoiceId, field: row.field }))] : []),
      ])));
      const download = element("a", "Baixar conferência em JSON", "secondary");
      query.set("download", "1");
      download.href = `${path}?${query}`;
      output.append(download);
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element("summary", "Conferência de documentos projetados"),
    element("p", "A consulta compara os saldos atuais em aberto. Para conciliar, use um pagamento, recebimento ou reembolso registrado."),
    form, status, output);
  return details;
}

function renderBankMatchCandidates(entry, context, targetDocument,
  { through, maxDays, datePosition } = {}) {
  const { api, button, element, field, makeTable, accountingMoney, openBankMatch } = context;
  const kinds = [
    ["SUPPLIER_PAYMENT", "Conciliar pagamento", "DEBIT", "purchaseId", "paymentId"],
    ["CUSTOMER_RECEIPT", "Conciliar recebimento", "CREDIT", "saleId", "receiptId"],
    ["CUSTOMER_REFUND", "Conciliar reembolso", "REFUND", "saleId", "refundId"],
  ];
  const actions = element("details");
  const form = element("form", undefined, "filter");
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  const search = element("button", "Consultar candidatos");
  search.type = "submit";
  form.append(field("reference", "Referência do pagamento, recebimento ou reembolso", { optional: true, maxLength: 120 }),
    field("documentId", "ID completo do pedido", { optional: true, maxLength: 36 }),
    field("minDays", "Distância mínima em dias da data do extrato", { optional: true, type: "number", min: 0, max: 366 }),
    field("maxDays", "Distância máxima em dias da data do extrato",
      { optional: true, type: "number", min: 0, max: 366, value: maxDays ?? "" }),
    field("datePosition", "Data do documento em relação ao extrato",
      { optional: true, choices: bankCandidateDateChoices, value: datePosition ?? "" }),
    field("competition", "Disputa por linhas do extrato", { optional: true, choices: [
      ["", "Todos os candidatos"], ["EXCLUSIVE", "Exclusivos deste lançamento"], ["SHARED", "Com linhas concorrentes"],
    ] }), search);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(query);
  });
  const targetSearch = targetDocument && button(`Buscar documento ${targetDocument.reference}`, () => {
    const query = new URLSearchParams({ ...targetDocument, referenceMode: "EXACT" });
    const filters = new FormData(form);
    for (const key of ["minDays", "maxDays", "datePosition", "competition"]) {
      if (filters.get(key)) query.set(key, filters.get(key));
    }
    return load(query);
  });
  async function load(query) {
    if (search.disabled) return;
    query.set("dateEvidence", "1");
    query.set("competingLines", "1");
    if (through) query.set("through", through);
    search.disabled = true;
    if (targetSearch) targetSearch.disabled = true;
    status.textContent = "Consultando documentos…";
    results.replaceChildren();
    try {
      const endpoint = `/api/bank/statements/${encodeURIComponent(entry.id)}/match-candidates?${query}`;
      const { matched, candidates, truncated, dateEvidence } = await api(endpoint);
      if (matched) {
        status.textContent = "Lançamento já conciliado.";
        return;
      }
      const rows = [];
      for (const [source, label, direction, documentKey, referenceKey] of kinds) {
        for (const row of candidates.filter(candidate => candidate.source === source)) {
          const document = JSON.stringify({ [documentKey]: row.documentId, [referenceKey]: row.reference });
          const shortId = row.documentId.slice(0, 8).toUpperCase();
          const choice = [row.reference, row.counterparty, shortId].filter(Boolean).join(" · ");
          const select = button(label,
            () => openBankMatch(`${label} no lançamento ${entry.reference}`, entry.id, [[document, choice]], direction));
          select.setAttribute("aria-label", `${label} ${row.reference} do pedido ${shortId}`);
          let competition = "—";
          if (row.competingLines.length) {
            competition = element("details");
            competition.append(element("summary", `${row.competingLineCount} linha(s) concorrente(s)`),
              makeTable(["Data", "Conta", "Referência", "Dossiê"], row.competingLines.map(line =>
                [line.postedOn, line.accountCode, line.reference, bankEntryDossierLink(element, line.id, line.reference)])));
            if (Number(row.competingLineCount) > row.competingLines.length) {
              competition.append(element("p", `Exibindo as primeiras ${row.competingLines.length} linhas.`));
            }
          }
          rows.push([row.reference, row.counterparty ?? "—", row.documentId, row.documentOn ?? "—",
            row.daysFromStatement ?? "—", competition, select]);
        }
      }
      if (rows.length) results.append(makeTable(["Referência", "Contraparte", "Pedido", `Data no ERP (${dateEvidence.timeZone})`,
        "Dias em relação ao extrato", "Linhas concorrentes", "Ação"], rows));
      const download = element("a", "Baixar candidatos em JSON", "secondary");
      download.href = `${endpoint}&download=1`;
      results.append(download);
      status.textContent = candidates.length
        ? `${candidates.length} de ${dateEvidence.candidateCount} candidato(s) por moeda e valor exatos.${truncated ? " O limite é de 100 por tipo." : ""}`
        : "Nenhum documento pendente no recorte consultado.";
    } catch (error) { status.textContent = error.message; }
    finally {
      search.disabled = false;
      if (targetSearch) targetSearch.disabled = false;
    }
  }
  actions.append(element("summary", "Buscar documentos pendentes"));
  actions.append(element("p", `Extrato de ${entry.postedOn} · ${entry.reference} · ${accountingMoney(entry.amountMinor, entry.currency)}`));
  if (through) actions.append(element("p", `Documentos registrados até ${through}.`));
  if (targetSearch) {
    actions.open = true;
    actions.append(targetSearch);
  }
  actions.append(form, status, results, renderBankProjectedDocuments(entry, context));
  return actions;
}

function renderBankImportReceipts(base, { api, element, field, button, makeTable, accountingMoney, openReceiptWorklist }) {
  const path = `${base}/import-receipts`;
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const notice = element("p");
  notice.setAttribute("role", "status");
  const output = element("div");
  const submit = element("button", "Consultar recibos", "secondary");
  submit.type = "submit";
  const importDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" });
  const states = { MATCHED: "Conciliado", UNMATCHED: "Com linhas a conciliar", UNAVAILABLE: "Conciliação indisponível" };
  form.append(field("accountCode", "Código da conta", { optional: true, maxLength: 32 }),
    field("reference", "Trecho da referência no lote", { optional: true, maxLength: 120 }),
    field("from", "Importados a partir de (UTC)", { type: "date", optional: true }),
    field("to", "Importados até (UTC)", { type: "date", optional: true }),
    field("reconciliationStatus", "Conciliação atual", { choices: [["", "Todas"], ...Object.entries(states)], optional: true }), submit);
  let current = new URLSearchParams();
  let cursor;
  let loaded = false;
  const next = button("Próxima página", () => {
    const params = new URLSearchParams(current);
    params.set("cursor", cursor);
    void load(params);
  });
  next.hidden = true;
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    notice.textContent = "Consultando recibos…";
    try {
      params.set("summarize", "1");
      const report = await api(`${path}?${params}`);
      const searchedReference = params.get("reference");
      const rows = report.receipts.map(receipt => {
        const totals = element("details");
        totals.append(element("summary", "Totais por moeda e direção"),
          makeTable(["Moeda", "Direção", "Situação", "Linhas", "Valor"], receipt.summary.map(row => [row.currency,
            row.direction === "DEBIT" ? "Saída" : "Entrada", row.status === "NEW" ? "Nova" : "Repetida",
            row.count, accountingMoney(row.amountMinor, row.currency)])));
        totals.append(renderBankImportReceiptDossier(`${path}/${encodeURIComponent(receipt.id)}`, {
          api, element, field, button, makeTable, accountingMoney,
          initialReference: searchedReference ?? "",
          openPending: reference => openReceiptWorklist(receipt.id, reference),
        }));
        const pending = receipt.unmatchedLineCount > 0
          ? button(`${receipt.unmatchedLineCount} pendência(s) do lote`, () => openReceiptWorklist(receipt.id))
          : receipt.unmatchedLineCount ?? "—";
        return [receipt.id, receipt.accountCode, importDate.format(new Date(receipt.importedAt)), receipt.importedBy, receipt.inserted, receipt.repeated,
          states[receipt.reconciliationStatus], pending, ...(searchedReference ? [receipt.referenceMatchLineCount] : []), totals];
      });
      const download = element("a", "Baixar recibos desta página em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      output.replaceChildren(rows.length ? makeTable(["Recibo", "Conta", "Importado em (UTC)", "Responsável", "Inseridas", "Repetidas",
        "Conciliação atual", "Linhas a conciliar no lote", ...(searchedReference ? ["Linhas com a referência"] : []), "Totais do lote"], rows)
        : element("p", "Nenhum recibo registrado no recorte."), download);
      const { totals } = report;
      notice.textContent = `${totals.receiptCount} recibos no recorte. ${rows.length} nesta página.`;
      output.prepend(makeTable(["Linhas inseridas", "Linhas repetidas", "Recibos conciliados", "Recibos com pendências", "Conciliação indisponível"],
        [[totals.insertedLineCount, totals.repeatedLineCount, totals.matchedReceiptCount, totals.unmatchedReceiptCount, totals.unavailableReceiptCount]]));
      current = params;
      cursor = report.nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = next.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const data = new FormData(form);
    const params = new URLSearchParams([...data].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (params.has("accountCode")) params.set("accountCode", params.get("accountCode").toUpperCase());
    void load(params);
  });
  details.addEventListener("toggle", () => { if (details.open && !loaded) void load(current); });
  details.append(element("summary", "Recibos de importação de extratos"), form, notice, output, next);
  return details;
}

function renderBankImportReceiptDossier(path, { api, element, field, button, makeTable, accountingMoney, initialReference, openPending }) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const statuses = { MATCHED: "Conciliada", UNMATCHED: "A conciliar", UNAVAILABLE: "Indisponível" };
  const integrityLabels = { CONSISTENT: "Confere", DIVERGENT: "Divergente", MISSING: "Lançamento ausente" };
  const integrityFields = { currency: "Moeda", direction: "Direção", amountMinor: "Valor em unidades mínimas" };
  const submit = element("button", "Consultar linhas", "secondary");
  submit.type = "submit";
  form.append(field("reconciliationStatus", "Conciliação atual", { choices: [["", "Todas"], ...Object.entries(statuses)], optional: true }),
    field("reference", "Trecho da referência do extrato", { optional: true, maxLength: 120, value: initialReference }),
    field("lineNumber", "Posição no arquivo", { optional: true, type: "number", min: 1, max: 100 }),
    field("statementEntryId", "UUID do lançamento", { optional: true, maxLength: 36 }),
    field("integrity", "Conferência com o extrato", { choices: [["ALL", "Todas"], ...Object.entries(integrityLabels)] }),
    field("currency", "Moeda importada", { optional: true, maxLength: 3, placeholder: "BRL" }),
    field("direction", "Direção importada", { optional: true, choices: [["", "Todas"], ["CREDIT", "Entrada"], ["DEBIT", "Saída"]] }),
    field("minAmountMinor", "Valor importado mínimo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("maxAmountMinor", "Valor importado máximo em unidades mínimas", { optional: true, inputMode: "numeric", maxLength: 19 }),
    field("importStatus", "Situação na importação", { optional: true, choices: [["", "Todas"], ["NEW", "Inserida"], ["REPEATED", "Repetida"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const download = element("a", "Baixar dossiê em JSON", "secondary");
  const initialQuery = new URLSearchParams({ integrity: "ALL" });
  if (initialReference) initialQuery.set("reference", initialReference);
  download.href = `${path}/export?${initialQuery}`;
  let loaded = false;
  details.append(element("summary", "Linhas do recibo"), form, output, download);
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando linhas do recibo…";
    try {
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      if (params.has("currency")) params.set("currency", params.get("currency").toUpperCase());
      const query = params.size ? `?${params}` : "";
      const dossier = await api(path + query);
      output.replaceChildren();
      if (dossier.integritySummary) {
        const { consistent, divergent, missing } = dossier.integritySummary;
        output.append(makeTable(["Conferem", "Divergentes", "Ausentes"], [[consistent, divergent, missing]]));
      }
      if (dossier.reconciliationSummary.length) output.append(makeTable(["Moeda", "Direção", "Conciliação atual", "Linhas", "Valor"],
        dossier.reconciliationSummary.map(row => [row.currency, row.direction === "DEBIT" ? "Saída" : "Entrada",
          statuses[row.reconciliationStatus], row.count, accountingMoney(row.amountMinor, row.currency)])));
      if (dossier.lineEvidenceStatus === "RECORDED") output.append(dossier.lines.length
        ? makeTable(["Posição no arquivo", "ID da linha", "Referência", "Direção", "Situação na importação", "Conciliação atual", "Valor", "Conferência"], dossier.lines.map(line => {
          const link = line.integrity.status === "MISSING" ? element("span")
            : bankEntryDossierLink(element, line.statementEntryId, line.reference ?? line.statementEntryId);
          link.textContent = line.statementEntryId;
          const audit = element("div", integrityLabels[line.integrity.status]);
          for (const change of line.integrity.differences) {
            audit.append(element("p", `${integrityFields[change.field]} no recibo ${change.expected}, no extrato ${change.current}.`));
          }
          return [line.lineNumber, link, line.reference ?? "—", line.direction === "DEBIT" ? "Saída" : "Entrada",
            line.status === "NEW" ? "Inserida" : "Repetida", statuses[line.reconciliationStatus], accountingMoney(line.amountMinor, line.currency), audit];
        })) : element("p", "Nenhuma linha neste recorte."));
      else output.append(element("p", "Este recibo foi registrado antes da trilha por linha."));
      if (dossier.lines.some(line => line.reconciliationStatus === "UNMATCHED")) {
        const hasLineFilters = params.get("integrity") !== "ALL"
          || ["lineNumber", "statementEntryId", "importStatus", "currency", "direction", "minAmountMinor", "maxAmountMinor"].some(key => params.has(key));
        output.append(button(hasLineFilters ? "Abrir pendências do recibo" : "Abrir pendências deste recorte",
          () => openPending(dossier.filters?.reference ?? params.get("reference") ?? "")));
      }
      download.href = `${path}/export${query}`;
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  details.addEventListener("toggle", () => { if (details.open && !loaded) void load(); });
  return details;
}

function renderBankImportPreview(base, { api, element, field, button, makeTable, accountingMoney, openOperationalForm }) {
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Conferir arquivo antes de importar", "secondary");
  submit.type = "submit";
  const fileField = field("statement", "Arquivo JSON do extrato", { type: "file" });
  const fileInput = fileField.querySelector("input");
  fileInput.accept = ".json,application/json";
  form.append(fileField, submit);
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  details.append(element("summary", "Importar extrato normalizado"), form, result);
  let revision = 0;
  fileInput.addEventListener("change", () => {
    revision++;
    result.replaceChildren();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    const currentRevision = revision;
    result.textContent = "Conferindo extrato…";
    try {
      const file = new FormData(form).get("statement");
      if (!file?.size || file.size > 48 * 1024) throw new Error("Selecione um arquivo JSON de até 48 KiB.");
      let payload;
      try { payload = JSON.parse(await file.text()); } catch { throw new Error("O arquivo não contém JSON válido."); }
      if (!payload || Array.isArray(payload) || typeof payload !== "object") throw new Error("O arquivo deve conter um objeto JSON.");
      const report = await api(`${base}/import-preview`, payload);
      if (revision !== currentRevision) return;
      const states = { NEW: "Nova", REPEATED: "Repetida", CONFLICT: "Com conflito" };
      const origins = { FILE: "Arquivo", REGISTRY: "Cadastro" };
      const blockers = { BANK_STATEMENT_ACCOUNT_CONFLICT: "A identificação da conta diverge do cadastro.",
        BANK_STATEMENT_ENTRY_CONFLICT: "Há linhas conflitantes no arquivo ou no cadastro." };
      result.replaceChildren(element("p", `Conta ${report.scope.accountCode} · ${report.counts.new} nova(s), ${report.counts.repeated} repetida(s), ${report.counts.conflict} com conflito.`),
        makeTable(["Moeda", "Direção", "Situação", "Linhas", "Valor"], report.summary.map(row => [row.currency,
          row.direction === "DEBIT" ? "Saída" : "Entrada", states[row.status], row.count, accountingMoney(row.amountMinor, row.currency)])),
        makeTable(["Linha", "Referência", "Situação", "Origem da conferência"], report.lines.map(row => [
          row.lineNumber, row.reference, states[row.status], row.sources.map(source => origins[source] ?? source).join(" · ") || "—",
        ])));
      for (const code of report.blockers) result.append(element("p", blockers[code] ?? code));
      if (report.ready) result.append(button("Confirmar importação do arquivo", () => openOperationalForm("Importar extrato conferido", base,
        [], `Conta ${report.scope.accountCode}. O sistema reconfere o conteúdo antes de registrar.`, payload)));
    } catch (error) { if (revision === currentRevision) result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

function renderBankWorklist(context) {
  const { actor, api, element, field, button, makeTable, accountingMoney, openMatchingStatements } = context;
  const path = "/api/bank/reconciliation-worklist";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const ageLabels = { DAYS_0_7: "0 a 7 dias", DAYS_8_30: "8 a 30 dias", DAYS_31_60: "31 a 60 dias", DAYS_61_PLUS: "61 dias ou mais" };
  const labels = { STATEMENT: "Linha de extrato", CUSTOMER_RECEIPT: "Recebimento de cliente",
    SUPPLIER_PAYMENT: "Pagamento a fornecedor", CUSTOMER_REFUND: "Reembolso a cliente" };
  const candidateLabels = { NONE: "Sem candidatos", UNIQUE: "Um candidato", MULTIPLE: "Vários candidatos" };
  const candidateOverlapLabels = { NONE: "Sem candidatos", SHARED: "Candidatos compartilhados", EXCLUSIVE: "Candidatos exclusivos" };
  const candidateGapLabels = { OUTSIDE_WINDOW: "Documento fora da janela", NO_COMPATIBLE_DOCUMENT: "Sem documento compatível" };
  const submit = element("button", "Consultar pendências", "secondary");
  submit.type = "submit";
  const receiptField = field("receiptId", "ID do recibo de importação", { optional: true, maxLength: 36 });
  form.append(field("from", "Data inicial dos lançamentos", { type: "date", optional: true }),
    field("to", "Data final dos lançamentos", { type: "date", optional: true }),
    field("asOf", "Data de referência", { type: "date", value: today }), field("currency", "Moeda", { optional: true, maxLength: 3 }),
    field("direction", "Direção", { optional: true, choices: [["", "Todas"], ["CREDIT", "Entrada"], ["DEBIT", "Saída"]] }),
    field("source", "Origem", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("accountCode", "Código da conta do extrato", { optional: true, maxLength: 32 }),
    field("reference", "Trecho da referência do extrato", { optional: true, maxLength: 120 }), receiptField,
    field("documentId", "ID do pedido de compra ou venda", { optional: true, maxLength: 36 }),
    field("invoiceId", "Identificador exato da nota ou fatura", { optional: true, maxLength: 120 }),
    field("minAmountMinor", "Valor mínimo em unidades monetárias mínimas", { optional: true, maxLength: 19, inputMode: "numeric" }),
    field("maxAmountMinor", "Valor máximo em unidades monetárias mínimas", { optional: true, maxLength: 19, inputMode: "numeric" }),
    field("sort", "Ordenação", { optional: true, choices: [["", "Mais antigas primeiro"], ["HIGHEST_AMOUNT", "Maior valor (selecione uma moeda)"]] }),
    field("candidatePerspective", "Em quais registros conferir candidatos", { optional: true,
      choices: [["", "Documentos do ERP"], ["STATEMENT", "Linhas de extrato"]] }),
    field("candidateState", "Disponibilidade de candidatos", { optional: true,
      choices: [["", "—"], ["ALL", "Conferir todos"], ...Object.entries(candidateLabels)] }),
    field("candidateMaxDays", "Distância máxima entre as datas dos candidatos",
      { optional: true, type: "number", min: 0, max: 366 }),
    field("candidateDatePosition", "Data do documento em relação ao extrato", { optional: true, choices: bankCandidateDateChoices }),
    field("candidateOverlap", "Candidatos compartilhados entre linhas de extrato", { optional: true,
      choices: [["", "—"], ["ALL", "Conferir compartilhamento"], ["SHARED", "Com candidatos compartilhados"],
        ["EXCLUSIVE", "Com candidatos exclusivos"]] }),
    field("candidateAmounts", "Valores por situação dos candidatos", { optional: true,
      choices: [["", "—"], ["1", "Calcular valores por moeda e direção"]] }),
    field("candidateGap", "Motivo da ausência de candidatos na janela", { optional: true,
      choices: [["", "—"], ["ALL", "Todos os motivos"], ...Object.entries(candidateGapLabels)] }),
    field("ageBucket", "Faixa de idade", { optional: true, choices: [["", "Todas"], ...Object.entries(ageLabels)] }),
    field("minAgeDays", "Idade mínima em dias", { optional: true, type: "number", min: 0, max: 3652058 }),
    field("maxAgeDays", "Idade máxima em dias", { optional: true, type: "number", min: 0, max: 3652058 }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const direction = value => value === "CREDIT" ? "Entrada" : "Saída";
  const canMatch = actor.role === "controller";
  const columns = ["Origem", "Conta do extrato", "Referência", "Pedido", "Nota ou fatura", "Data", "Dias", "Direção", "Valor", "Dossiê do lançamento"];
  if (canMatch) columns.push("Conciliação");
  function worklistRow(row, candidateCutoff, statementPerspective, candidateDates) {
    const dossier = row.statementEntryId ? bankEntryDossierLink(element, row.statementEntryId, row.reference) : "—";
    const cells = [labels[row.source], row.accountCode ?? "—", row.reference, row.documentId ?? "—", row.invoiceId ?? "—", row.recordedOn, row.ageDays,
      direction(row.direction), accountingMoney(row.amountMinor, row.currency), dossier];
    if (candidateCutoff) cells.splice(9, 0, row.candidateCount ?? "—");
    if (row.sharedCandidateCount !== undefined) cells.splice(10, 0, row.sharedCandidateCount);
    if (row.candidateGap !== undefined) cells.splice(row.sharedCandidateCount === undefined ? 10 : 11, 0, candidateGapLabels[row.candidateGap]);
    if (!canMatch) return cells;
    if (!row.statementEntryId) return [...cells, button("Localizar no extrato",
      () => openMatchingStatements(row, candidateDates))];
    return [...cells, renderBankMatchCandidates({
      id: row.statementEntryId, reference: row.reference, postedOn: row.recordedOn, amountMinor: row.amountMinor, currency: row.currency,
    }, context, undefined, statementPerspective ? candidateDates : undefined)];
  }
  let queryVersion = 0;
  function worklistParams() {
    const fields = new FormData(form);
    const params = new URLSearchParams({ asOf: fields.get("asOf"), currencyTotals: "1" });
    if (fields.get("from")) params.set("from", fields.get("from"));
    if (fields.get("to")) params.set("to", fields.get("to"));
    const currency = fields.get("currency").trim().toUpperCase();
    const accountCode = fields.get("accountCode").trim().toUpperCase();
    const reference = fields.get("reference").trim();
    const receiptId = fields.get("receiptId").trim();
    const documentId = fields.get("documentId").trim();
    const invoiceId = fields.get("invoiceId").trim();
    if (currency) params.set("currency", currency);
    if (accountCode) params.set("accountCode", accountCode);
    if (reference) params.set("reference", reference);
    if (receiptId) params.set("receiptId", receiptId);
    if (documentId) params.set("documentId", documentId);
    if (invoiceId) params.set("invoiceId", invoiceId);
    if (fields.get("direction")) params.set("direction", fields.get("direction"));
    if (fields.get("source")) params.set("source", fields.get("source"));
    if (fields.get("ageBucket")) params.set("ageBucket", fields.get("ageBucket"));
    if (fields.get("sort")) params.set("sort", fields.get("sort"));
    const candidateState = fields.get("candidateState");
    if (fields.get("candidatePerspective")) params.set("candidatePerspective", fields.get("candidatePerspective"));
    if (fields.get("candidateMaxDays")) params.set("candidateMaxDays", fields.get("candidateMaxDays"));
    if (fields.get("candidateDatePosition")) params.set("candidateDatePosition", fields.get("candidateDatePosition"));
    if (fields.get("candidateOverlap")) {
      params.set("candidatePerspective", "STATEMENT");
      params.set("candidateOverlap", fields.get("candidateOverlap"));
    }
    if (candidateState === "ALL") params.set("candidateCoverage", "1");
    else if (candidateState) params.set("candidateState", candidateState);
    if (fields.get("candidateAmounts")) params.set("candidateAmounts", fields.get("candidateAmounts"));
    if (fields.get("candidateGap")) {
      params.set("candidatePerspective", "STATEMENT");
      params.set("candidateGap", fields.get("candidateGap"));
    }
    for (const bound of ["minAmountMinor", "maxAmountMinor"]) {
      const value = fields.get(bound).trim();
      if (value) params.set(bound, value);
    }
    return params;
  }
  async function load(params = worklistParams()) {
    const version = ++queryVersion;
    submit.disabled = true;
    output.textContent = "Consultando pendências…";
    try {
      const data = await api(`${path}?${params}`);
      if (version !== queryVersion) return;
      const download = element("a", "Baixar página das pendências em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      download.download = "fila-conciliacao-bancaria.json";
      const pagination = element("div", undefined, "filter");
      pagination.append(download);
      if (params.has("cursor")) pagination.append(button("Primeira página", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }, "secondary"));
      if (data.nextCursor) pagination.append(button("Próximas pendências", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", data.nextCursor);
        void load(next);
      }, "secondary"));
      output.replaceChildren(pagination);
      const statementPerspective = params.get("candidatePerspective") === "STATEMENT";
      if (data.candidateSummary) output.append(element("h4", statementPerspective
        ? "Candidatos do ERP por linha de extrato" : "Candidatos no extrato por documento"),
        makeTable(Object.values(candidateLabels), [[data.candidateSummary.none, data.candidateSummary.unique, data.candidateSummary.multiple]]));
      if (data.candidateOverlapSummary) {
        const { none, shared, exclusive } = data.candidateOverlapSummary;
        output.append(makeTable(["Linhas sem candidatos", "Linhas com candidatos compartilhados", "Linhas com candidatos exclusivos"],
          [[none, shared, exclusive]]));
      }
      if (data.candidateGapSummary) {
        const { outsideWindow, noCompatibleDocument } = data.candidateGapSummary;
        output.append(makeTable(Object.values(candidateGapLabels), [[outsideWindow, noCompatibleDocument]]));
      }
      for (const [kind, title, categories] of [
        ["AVAILABILITY", "Valores pendentes por disponibilidade de candidatos", candidateLabels],
        ["OVERLAP", "Valores pendentes por compartilhamento de candidatos", candidateOverlapLabels],
      ]) {
        const rows = data.candidateAmounts?.filter(row => row.kind === kind) ?? [];
        if (rows.length) output.append(element("h4", title),
          makeTable(["Situação", "Moeda", "Direção", "Pendências", "Valor"],
            rows.map(row => [categories[row.category], row.currency, direction(row.direction), row.count,
              accountingMoney(row.amountMinor, row.currency)])));
      }
      if (data.currencyTotals.length) {
        output.append(element("h4", "Resumo das pendências por moeda"), makeTable(
          ["Moeda", "Entradas", "Valor das entradas", "Saídas", "Valor das saídas", "Diferença"],
          data.currencyTotals.map(row => [row.currency, row.creditCount, accountingMoney(row.creditMinor, row.currency),
            row.debitCount, accountingMoney(row.debitMinor, row.currency), accountingMoney(row.netMinor, row.currency)])));
      }
      if (data.agingBuckets.length) {
        output.append(element("h4", "Pendências em todas as faixas de idade"),
          makeTable(["Origem", "Direção", "Moeda", "Faixa de idade", "Quantidade", "Valor"],
            data.agingBuckets.map(row => [labels[row.source], direction(row.direction), row.currency, ageLabels[row.bucket], row.count,
              accountingMoney(row.amountMinor, row.currency)])));
      }
      if (data.summary.length) {
        output.append(element("h4", "Totais no recorte"), makeTable(["Origem", "Direção", "Moeda", "Quantidade", "Valor"],
          data.summary.map(row => [labels[row.source], direction(row.direction), row.currency, row.count, accountingMoney(row.amountMinor, row.currency)])));
      }
      if (data.lines.length) {
        const shownColumns = [...columns];
        if (data.candidateSummary) shownColumns.splice(9, 0, statementPerspective ? "Candidatos do ERP" : "Candidatos no extrato");
        if (data.candidateOverlapSummary) shownColumns.splice(10, 0, "Candidatos compartilhados");
        if (data.candidateGapSummary) shownColumns.splice(data.candidateOverlapSummary ? 11 : 10, 0, "Motivo da ausência");
        const candidateCutoff = data.candidateSummary ? data.asOf : null;
        output.append(element("h4", "Pendências da página"),
          makeTable(shownColumns, data.lines.map(row =>
            worklistRow(row, candidateCutoff, statementPerspective, {
              through: candidateCutoff, maxDays: params.get("candidateMaxDays"), datePosition: params.get("candidateDatePosition"),
            }))));
      } else {
        output.append(element("p", "Nenhuma pendência nesta página."));
      }
    } catch (error) {
      if (version === queryVersion) output.textContent = error.message;
    } finally {
      if (version === queryVersion) submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  section.append(element("h3", "Pendências de conciliação"),
    element("p", "A idade considera a data de referência. Conta, referência e recibo filtram linhas de extrato. Pedido e nota ou fatura filtram pagamentos, recebimentos e reembolsos."),
    form, output);
  return {
    section,
    openInvoice(selection) {
      form.reset();
      for (const [name, value] of Object.entries(selection)) form.elements.namedItem(name).value = value;
      form.elements.namedItem("invoiceId").focus();
      void load();
    },
    openReceipt(id, reference = "") {
      form.reset();
      form.elements.namedItem("asOf").value = today;
      form.elements.namedItem("receiptId").value = id;
      const input = form.elements.namedItem("reference");
      input.value = reference;
      (reference ? input : form.elements.namedItem("receiptId")).focus();
      void load();
    },
  };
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
  const approvalUses = { CURRENT: "Utilizada por padrão", HISTORICAL: "Histórica" };
  function versionComparison(quote, asOf) {
    const details = element("details");
    const content = element("div");
    content.setAttribute("role", "status");
    const path = `${base}/${encodeURIComponent(quote.id)}/comparison`;
    details.append(element("summary", asOf ? "Comparar com aprovação anterior" : "Comparar e conferir revisão"), content);
    details.addEventListener("toggle", async () => {
      if (!details.open || details.dataset.loaded || details.dataset.loading) return;
      details.dataset.loading = "true";
      content.textContent = "Consultando versões…";
      try {
        const query = new URLSearchParams({ reviewAction: "1", ...(asOf ? { asOf } : {}) });
        const { previousApproval, difference, reviewAction } = await api(`${path}?${query}`);
        const download = element("a", "Baixar comparação em JSON", "secondary");
        query.set("download", "1");
        download.href = `${path}?${query}`;
        content.replaceChildren(previousApproval
          ? element("p", `Aprovação v${previousApproval.version} · taxa ${previousApproval.rate} · diferença para v${quote.version} de ${difference}.`)
          : element("p", "Nenhuma aprovação anterior para este par, data e fonte."), download);
        if (!asOf && reviewAction.allowed) {
          for (const [decision, title] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
            content.append(button(title, () => openOperationalForm(`${title} cotação`, `${base}/${encodeURIComponent(quote.id)}/review`,
              [{ name: "reason", label: "Justificativa" }], "", { decision })));
          }
        } else if (!asOf && reviewAction.blocker === "FX_SEGREGATION_REQUIRED") {
          content.append(element("p", "A revisão exige uma pessoa diferente de quem registrou a cotação."));
        }
        details.dataset.loaded = "true";
      } catch (error) { content.textContent = error.message; }
      finally { delete details.dataset.loading; }
    });
    return details;
  }
  const quoteRow = (quote, asOf) => {
    const historical = Boolean(asOf);
    const actions = element("div", undefined, "filter");
    const dossier = element("a", historical ? "Baixar dossiê no corte em JSON" : "Baixar dossiê da cotação em JSON", "secondary");
    dossier.href = `${base}/${encodeURIComponent(quote.id)}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ""}`;
    actions.append(dossier, versionComparison(quote, asOf));
    const status = states[quote.status] ?? quote.status;
    const statusWithAge = quote.pendingDays === undefined ? status : `${status} · ${quote.pendingDays} dias (UTC)`;
    return [quote.baseCurrency, quote.quoteCurrency, quote.rateDate, quote.source, quote.rate, quote.version, statusWithAge,
      (historical && quote.approvalUse === "CURRENT" ? "Utilizável no corte" : approvalUses[quote.approvalUse]) ?? "—", actions];
  };
  const filters = element("form", undefined, "filter");
  const search = element("button", "Consultar cotações", "secondary");
  search.type = "submit";
  filters.append(...keyFields.map(({ name, label, options }) => field(name, label, { ...options, optional: true })),
    field("rateFrom", "Data inicial da cotação", { optional: true, type: "date" }),
    field("rateTo", "Data final da cotação", { optional: true, type: "date" }),
    field("createdFrom", "Data inicial do registro (UTC)", { optional: true, type: "date" }),
    field("createdTo", "Data final do registro (UTC)", { optional: true, type: "date" }),
    field("reviewedFrom", "Data inicial da revisão (UTC)", { optional: true, type: "date" }),
    field("reviewedTo", "Data final da revisão (UTC)", { optional: true, type: "date" }),
    field("asOf", "Situação ao fim de (UTC)", { optional: true, type: "date" }),
    field("minPendingDays", "Pendência mínima em dias corridos (UTC)", { optional: true, type: "number", min: 0, max: 36500, step: 1 }),
    field("status", "Situação da revisão", { optional: true, choices: [
      ["", "Todas"], ...["PENDING", "APPROVED", "REJECTED"].map(status => [status, states[status]]),
    ] }),
    field("approvalUse", "Uso da versão aprovada", { optional: true, choices: [["", "Todos"], ...Object.entries(approvalUses)] }), search);
  const history = element("div");
  history.setAttribute("aria-live", "polite");
  function display({ quotes, nextCursor, total }, query) {
    const asOf = query.get("asOf");
    const download = element("a", "Baixar página em JSON", "secondary");
    download.href = `${base}/export?${query}`;
    download.download = "historico-cotacoes-cambiais.json";
    history.replaceChildren(quotes.length ? makeTable(["Origem", "Destino", "Data", "Fonte", "Taxa", "Versão", "Situação", "Uso", "Ações"],
      quotes.map(quote => quoteRow(quote, asOf))) : element("p", "Nenhuma cotação no recorte."), download);
    if (asOf) history.prepend(element("p", `Versões e pareceres registrados até o fim de ${asOf} (UTC).`));
    if (total !== undefined) history.prepend(element("p", `${total} cotações no recorte.`));
    if (query.has("cursor")) history.append(button("Primeira página", () => {
      const firstQuery = new URLSearchParams(query);
      firstQuery.delete("cursor");
      void loadPage(firstQuery);
    }));
    if (nextCursor) history.append(button("Próxima página", () => {
      const nextQuery = new URLSearchParams(query);
      nextQuery.set("cursor", nextCursor);
      void loadPage(nextQuery);
    }));
  }
  async function loadPage(query) {
    if (search.disabled) return;
    search.disabled = true;
    history.textContent = "Consultando cotações…";
    try { display(await api(`${base}?${query}`), query); }
    catch (error) { history.textContent = error.message; }
    finally { search.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const query = new URLSearchParams({ limit: "50" });
    for (const [key, input] of new FormData(filters)) {
      const value = input.trim();
      if (value) query.set(key, ["baseCurrency", "quoteCurrency"].includes(key) ? value.toUpperCase() : value);
    }
    void loadPage(query);
  });
  display(data, new URLSearchParams({ limit: "50" }));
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
  const coverage = element("details");
  const coverageForm = element("form", undefined, "filter");
  const coverageSubmit = element("button", "Consultar cobertura", "secondary");
  coverageSubmit.type = "submit";
  const coverageResult = element("div");
  coverageResult.setAttribute("aria-live", "polite");
  const coverageStates = { AVAILABLE: "Aprovação utilizável", PENDING: "Em revisão", REJECTED: "Rejeitada sem aprovação anterior",
    MISSING: "Sem cotação" };
  coverageForm.append(field("baseCurrency", "Moeda de origem", { maxLength: 3 }),
    field("quoteCurrency", "Moeda de destino", { maxLength: 3 }), field("source", "Fonte de referência", { maxLength: 120 }),
    field("compareSource", "Segunda fonte para comparação", { maxLength: 120, optional: true }),
    field("rateFrom", "Data inicial da cobertura", { type: "date" }), field("rateTo", "Data final da cobertura", { type: "date" }),
    field("asOf", "Situação até (UTC)", { type: "date", optional: true }),
    field("gapsOnly", "Dias exibidos", { optional: true, choices: [["", "Todos"], ["1", "Sem aprovação em pelo menos uma fonte"]] }),
    field("minAbsoluteDifference", "Diferença mínima entre fontes", { optional: true, maxLength: 25, inputMode: "decimal" }),
    coverageSubmit);
  function coverageQuote(quote, caption) {
    if (!quote) return "—";
    const dossier = element("a", caption, "secondary");
    dossier.href = `${base}/${encodeURIComponent(quote.id)}/export`;
    dossier.setAttribute("aria-label", `Baixar dossiê em JSON · ${caption}`);
    return dossier;
  }
  coverageForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (coverageSubmit.disabled) return;
    const query = new URLSearchParams();
    for (const [key, raw] of new FormData(coverageForm)) {
      const value = raw.trim();
      if (value) query.set(key, ["baseCurrency", "quoteCurrency"].includes(key) ? value.toUpperCase() : value);
    }
    coverageSubmit.disabled = true;
    coverageResult.textContent = "Consultando cobertura de cotações…";
    try {
      const compare = Boolean(query.get("compareSource"));
      if (!compare) query.delete("compareSource");
      const path = compare ? "/api/fx/coverage/comparison" : "/api/fx/coverage";
      const { days, summary, filters } = await api(`${path}?${query}`);
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      download.href = `${path}?${query}&download=1`;
      const cutoffNote = filters.asOf ? [element("p", `Cobertura até ${filters.asOf} (UTC). Os links abrem os dossiês atuais.`)] : [];
      const empty = () => element("p", "Todas as datas do intervalo têm aprovação nas fontes consultadas.");
      if (compare) {
        const counts = [["Taxas iguais", summary.equalRates], ["Taxas diferentes", summary.differentRates],
          [`Aprovação só em ${filters.source}`, summary.primaryOnly], [`Aprovação só em ${filters.compareSource}`, summary.secondaryOnly],
          ["Nenhuma aprovação disponível", summary.neither]];
        if (filters.minAbsoluteDifference) counts.push([`Diferença absoluta de pelo menos ${filters.minAbsoluteDifference}`, summary.atOrAboveMinimum]);
        const quoteCell = row => row.approvedQuote ? coverageQuote(row.approvedQuote, row.approvedQuote.rate) : coverageStates[row.status];
        coverageResult.replaceChildren(...cutoffNote, makeTable(["Situação", "Dias"], counts),
          days.length ? makeTable(["Data", filters.source, filters.compareSource, "Segunda taxa menos a primeira"], days.map(row => [
            row.rateDate, quoteCell(row.primary), quoteCell(row.secondary), row.difference ?? "—",
          ])) : filters.minAbsoluteDifference ? element("p", "Nenhuma data atingiu a diferença mínima.") : empty(), download);
        return;
      }
      const counts = Object.entries(coverageStates).map(([status, label]) => [label, summary.counts[status]]);
      counts.push(["Com aprovação e nova versão em revisão", summary.pendingReplacements]);
      coverageResult.replaceChildren(...cutoffNote, makeTable(["Situação", "Dias"], counts),
        days.length ? makeTable(["Data", "Cobertura", "Aprovação utilizável", "Última versão"], days.map(({ rateDate, status, approvedQuote, latestVersion }) => [
          rateDate, coverageStates[status], coverageQuote(approvedQuote, approvedQuote ? `v${approvedQuote.version} · ${approvedQuote.rate}` : ""),
          coverageQuote(latestVersion, latestVersion ? `v${latestVersion.version} · ${states[latestVersion.status]}` : ""),
        ])) : empty(), download);
    } catch (error) { coverageResult.textContent = error.message; }
    finally { coverageSubmit.disabled = false; }
  });
  coverage.append(element("summary", "Cobertura diária por par e fonte"), coverageForm, coverageResult);
  container.replaceChildren(header, filters, history, coverage, element("h3", "Conversão sem lançamento"), form, result);
}

export function renderRegulatory(container, { data, actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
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
  const reviewNames = { NO_DECISION: "Sem parecer", APPROVED: "Aprovação", CHANGES_REQUESTED: "Devolução para ajustes" };
  const actions = { prepare: "Registrar preparação", simulate: "Registrar simulação", submit: "Enviar para revisão", revise: "Revisar rascunho",
    request_changes: "Solicitar ajustes", approve: "Aprovar", record_activation: "Registrar evidência de ativação" };
  function changeReviewComparison(path, asOf) {
    const panel = element("details");
    const result = element("div");
    result.setAttribute("aria-live", "polite");
    panel.append(element("summary", asOf ? "Conferir ciclos de revisão no corte" : "Conferir ciclos de revisão"), result);
    const query = new URLSearchParams({ includeTiming: "1", ...(asOf ? { asOf } : {}) });
    const fields = { title: "Título", jurisdiction: "Jurisdição", effectiveDate: "Vigência", sourceUrl: "Fonte", impact: "Impacto" };
    const stages = { preparation: "Preparação", simulation: "Simulação", submission: "Envio", approval: "Aprovação", activation: "Ativação registrada" };
    const format = event => event ? [activityDate(event.occurredAt), event.actorId, event.evidenceReference, event.reason].filter(Boolean).join(" · ") : "—";
    let loading = false;
    panel.addEventListener("toggle", async () => {
      if (!panel.open || loading) return;
      loading = true;
      result.textContent = "Consultando ciclos de revisão…";
      try {
        const { currentCycle, returnedCycle, changes, timing } = await api(`${path}?${query}`);
        const columns = returnedCycle ? ["Etapa", `Ciclo devolvido ${returnedCycle.number}`, `Ciclo atual ${currentCycle.number}`]
          : ["Etapa", `Ciclo atual ${currentCycle.number}`];
        const rows = Object.entries(stages).map(([key, label]) =>
          returnedCycle ? [label, format(returnedCycle[key]), format(currentCycle[key])] : [label, format(currentCycle[key])]);
        result.replaceChildren(makeTable(columns, rows));
        if (returnedCycle) {
          result.append(element("p", `Devolução · ${format(returnedCycle.decision)}`),
            changes.length ? makeTable(["Campo alterado", "Registro devolvido", "Registro atual"],
              changes.map(({ field, before, after }) => [fields[field] ?? field, before, after]))
              : element("p", "Os campos do registro coincidem com os do ciclo devolvido."));
        }
        const intervals = {
          openingToPreparationMinutes: "Da abertura à preparação", preparationToSimulationMinutes: "Da preparação à simulação",
          simulationToSubmissionMinutes: "Da simulação ao envio", submissionToDecisionMinutes: "Do envio à decisão",
          approvalToActivationMinutes: "Da aprovação à ativação registrada",
        };
        result.append(element("h4", "Tempos registrados em minutos completos"), makeTable(columns,
          Object.entries(intervals).map(([key, label]) => timing.returned
            ? [label, timing.returned[key] ?? "—", timing.current[key] ?? "—"]
            : [label, timing.current[key] ?? "—"])));
        const download = element("a", "Baixar ciclos de revisão em JSON", "secondary");
        download.href = `${path}?${query}&download=1`;
        result.append(download);
      } catch (error) { result.textContent = error.message; }
      finally { loading = false; }
    });
    return panel;
  }
  function changeRow(change) {
    const path = `${base}/${encodeURIComponent(change.id)}`;
    const tools = element("div", undefined, "filter");
    const history = element("details");
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar histórico", "secondary");
    submit.type = "submit";
    form.append(field("asOf", "Situação até (UTC)", { type: "date", optional: true }), submit);
    const result = element("div");
    result.setAttribute("aria-live", "polite");
    const dossier = element("a", "Baixar dossiê da mudança em JSON", "secondary");
    dossier.href = `${path}/export?actions=1`;
    history.append(element("summary", "Histórico e ações"), form, result);
    async function loadHistory() {
      const date = new FormData(form).get("asOf");
      const query = `?${new URLSearchParams({ actions: "1", ...(date ? { asOf: date } : {}) })}`;
      submit.disabled = true;
      result.textContent = "Carregando…";
      try {
        const { change: detail } = await api(path + query);
        const timing = detail.activationTiming;
        const historyTable = makeTable(["Etapa", "Data", "Responsável", "Justificativa", "Evidência"], detail.history.map(event => [
          actions[event.action] ?? "Registro", activityDate(event.occurredAt), event.actorId, event.reason ?? "—", event.evidenceReference ?? "—",
        ]));
        result.replaceChildren();
        if (!detail.asOf) {
          for (const [action, option] of Object.entries(detail.actions)) {
            if (option.blocker === "REGULATORY_SEGREGATION_REQUIRED") {
              result.append(element("p", `${actions[action]} · A etapa exige uma identidade independente das etapas anteriores.`));
            }
            if (!option.allowed) continue;
            const fields = [{ name: "reason", label: "Justificativa" }];
            if (action === "revise") fields.unshift(...changeFields(detail));
            if (["prepare", "simulate", "record_activation"].includes(action)) fields.push({ name: "evidenceReference", label: "Referência da evidência" });
            result.append(button(actions[action], () => openOperationalForm(actions[action], `${path}/actions/${action}`, fields)));
          }
        }
        if (detail.asOf) result.append(element("p", `${detail.title} · ${detail.jurisdiction} · ${names[detail.status]} · Vigência ${detail.effectiveDate}`));
        if (timing) {
          const days = Math.abs(timing.daysFromEffective);
          const interval = timing.daysFromEffective === 0 ? "no dia da vigência"
            : `${days} ${days === 1 ? "dia" : "dias"} ${timing.daysFromEffective < 0 ? "antes" : "depois"} da vigência`;
          result.append(element("p", `Registro de ativação em ${timing.localDate} (${timing.timeZone}), ${interval}.`));
        }
        result.append(historyTable);
        if (detail.asOf) result.append(changeReviewComparison(`${path}/review-comparison`, detail.asOf));
        dossier.href = `${path}/export${query}`;
        history.dataset.loaded = "true";
      } catch (error) { result.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    history.addEventListener("toggle", () => {
      if (history.open && !history.dataset.loaded && !submit.disabled) void loadHistory();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!submit.disabled) void loadHistory();
    });
    tools.append(history, changeReviewComparison(`${path}/review-comparison`), dossier);
    return [change.title, change.jurisdiction, change.effectiveDate, change.impact, change.sourceUrl, names[change.status],
      change.latestReview ? `${reviewNames[change.latestReview.outcome]} · ${activityDate(change.latestReview.occurredAt)}` : reviewNames.NO_DECISION, tools];
  }
  const columns = ["Mudança", "Jurisdição", "Vigência", "Impacto", "Fonte", "Etapa", "Último parecer", "Ações"];
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar mudanças", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da mudança", { optional: true, choices: [["", "Todas"], ...Object.entries(names)] }),
    field("jurisdiction", "Código da jurisdição", { optional: true, maxLength: 40, placeholder: "BR ou BR-SP" }),
    field("title", "Trecho do título da mudança", { optional: true, maxLength: 160 }),
    field("evidenceReference", "Referência da evidência", { optional: true, maxLength: 400 }),
    field("effectiveFrom", "Vigência a partir de", { optional: true, type: "date" }),
    field("effectiveTo", "Vigência até", { optional: true, type: "date" }),
    field("reviewOutcome", "Resultado do último parecer", { choices: [["ALL", "Todos"], ...Object.entries(reviewNames)] }),
    field("decidedFrom", "Último parecer a partir de (UTC)", { optional: true, type: "date" }),
    field("decidedTo", "Último parecer até (UTC)", { optional: true, type: "date" }), submit);
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const results = element("div");
  function show({ changes, filteredCount, nextCursor, summary }, params) {
    const download = element("a", "Baixar este recorte de mudanças em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    const navigation = element("div", undefined, "filter");
    navigation.append(download);
    if (params.has("cursor")) navigation.append(button("Primeira página", async () => {
      const first = new URLSearchParams(params);
      first.delete("cursor");
      await consult(first);
    }));
    if (nextCursor) navigation.append(button("Próxima página", async () => {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      await consult(next);
    }));
    results.replaceChildren(changes.length ? makeTable(columns, changes.map(changeRow))
      : element("p", "Nenhuma mudança nesta página da filial."), navigation);
    if (summary?.groups.length) {
      results.prepend(element("h4", "Mudanças por jurisdição e etapa"),
        makeTable(["Jurisdição", "Etapa", "Mudanças no recorte"], summary.groups.map(row => [
          row.jurisdiction, names[row.status], row.total,
        ])));
    }
    feedback.textContent = `${changes.length} nesta página de ${filteredCount} mudanças no recorte.`;
  }
  async function consult(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    feedback.textContent = "Consultando mudanças…";
    try { show(await api(`${base}?${params}`), params); }
    catch (error) { feedback.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", async event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "100");
    params.set("summary", "1");
    await consult(params);
  });
  show(data, new URLSearchParams({ limit: "100", summary: "1", reviewOutcome: "ALL" }));
  const deadlines = element("details", undefined, "accounting-section");
  const deadlineForm = element("form", undefined, "filter");
  const deadlineSubmit = element("button", "Consultar prazos", "secondary");
  deadlineSubmit.type = "submit";
  const deadlineOutput = element("div");
  deadlineOutput.setAttribute("aria-live", "polite");
  const jurisdictionField = field("jurisdiction", "Código da jurisdição", { optional: true, maxLength: 40, placeholder: "BR ou BR-SP" });
  const jurisdictionInput = jurisdictionField.querySelector("input");
  const suggestions = element("datalist");
  suggestions.id = `${jurisdictionInput.id}-options`;
  jurisdictionInput.setAttribute("list", suggestions.id);
  for (const code of [...new Set(data.changes.map(change => change.jurisdiction))].sort()) {
    const option = element("option");
    option.value = code;
    suggestions.append(option);
  }
  jurisdictionField.append(suggestions);
  const deadlineLabels = { OVERDUE: "Em atraso", DUE_TODAY: "Vigência hoje", UPCOMING: "Próxima" };
  const evidenceLabels = { PREPARATION_MISSING: "Preparação pendente", SIMULATION_MISSING: "Simulação pendente", COMPLETE: "Preparação e simulação registradas" };
  const stageField = field("status", "Etapa do processo", { optional: true,
    choices: [["", "Todas"], ...Object.entries(names).filter(([code]) => code !== "ACTIVATION_RECORDED")] });
  deadlineForm.append(field("days", "Dias no horizonte", { type: "number", min: 1, max: 180, value: 30 }), jurisdictionField,
    stageField,
    field("title", "Trecho do título", { optional: true, maxLength: 160 }),
    field("effectiveFrom", "Vigência inicial", { optional: true, type: "date" }),
    field("effectiveTo", "Vigência final", { optional: true, type: "date" }),
    field("deadlineStatus", "Situação do prazo", { optional: true, choices: [["", "Todas"], ...Object.entries(deadlineLabels)] }),
    field("evidenceStatus", "Evidências do ciclo atual", { optional: true, choices: [["", "Todas"], ...Object.entries(evidenceLabels)] }),
    field("overdueFrom", "Mínimo de dias em atraso", { type: "number", min: 1, max: 3652058, optional: true }),
    field("overdueTo", "Máximo de dias em atraso", { type: "number", min: 1, max: 3652058, optional: true }), deadlineSubmit);
  if (actor.role === "regulatory_reviewer") deadlineForm.append(button("Aguardando revisão", () => {
    stageField.querySelector("select").value = "IN_REVIEW";
    deadlineForm.requestSubmit();
  }));
  deadlines.append(element("summary", "Prazos de mudanças em aberto"), deadlineForm, deadlineOutput);
  function deadlineFilters() {
    return new URLSearchParams([...new FormData(deadlineForm)]
      .map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  }
  async function loadDeadlines(params = deadlineFilters()) {
    if (deadlineSubmit.disabled) return;
    deadlineSubmit.disabled = true;
    deadlineOutput.textContent = "Consultando prazos…";
    try {
      const { asOf, through, timeZone, changes, nextCursor, summary } = await api(`${base}/deadlines?${params}`);
      const rows = changes.map(change => [deadlineLabels[change.deadlineStatus], change.daysUntilEffective, change.evidence.preparation ?? "—",
        change.evidence.simulation ?? "—", ...changeRow(change)]);
      deadlineOutput.replaceChildren(element("p", `Data de referência ${asOf} · Horizonte até ${through} · ${timeZone}`),
        element("p", `${summary.total} mudanças no recorte completo.`),
        rows.length ? makeTable(["Prazo", "Dias até a vigência", "Evidência de preparação", "Evidência de simulação", ...columns], rows)
          : element("p", "Nenhuma mudança em aberto neste recorte."));
      if (summary.groups.length) {
        const breakdown = element("details");
        breakdown.append(element("summary", "Totais por etapa e prazo"),
          makeTable(["Etapa", "Prazo", "Mudanças"], summary.groups.map(group =>
            [names[group.status], deadlineLabels[group.deadlineStatus], group.total])));
        deadlineOutput.append(breakdown);
      }
      if (params.has("cursor")) deadlineOutput.append(button("Primeira página", () => {
        const firstParams = new URLSearchParams(params);
        firstParams.delete("cursor");
        void loadDeadlines(firstParams);
      }));
      if (nextCursor) deadlineOutput.append(button("Próxima página", () => {
        const nextParams = new URLSearchParams(params);
        nextParams.set("cursor", nextCursor);
        void loadDeadlines(nextParams);
      }));
      const download = element("a", "Baixar página de prazos em JSON", "secondary");
      download.href = `${base}/deadlines/export?${params}`;
      download.download = "fila-prazos-regulatorios.json";
      deadlineOutput.append(download);
      deadlines.dataset.loaded = "true";
    } catch (error) { deadlineOutput.textContent = error.message; }
    finally { deadlineSubmit.disabled = false; }
  }
  deadlineForm.addEventListener("submit", event => { event.preventDefault(); void loadDeadlines(); });
  deadlines.addEventListener("toggle", () => { if (deadlines.open && !deadlines.dataset.loaded) void loadDeadlines(); });
  container.replaceChildren(header, element("p", "A evidência registrada aqui documenta a decisão. A aplicação das regras nos módulos segue um fluxo próprio."),
    deadlines, filters, feedback, results);
}
