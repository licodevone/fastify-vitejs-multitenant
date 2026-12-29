export function renderTaxRules(container, { data, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = "/api/tax-rules";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Regras tributárias sintéticas"));
  if (actor.role === "tax_rule_maker") header.append(button("Criar versão", () => openOperationalForm("Criar versão sintética", base, [
    { name: "ruleKey", label: "Chave da regra" }, { name: "country", label: "País do cenário" }, { name: "jurisdiction", label: "Jurisdição do cenário" },
    { name: "operation", label: "Operação" }, { name: "regime", label: "Regime" }, { name: "effectiveFrom", label: "Início da vigência", options: { type: "date" } },
    { name: "effectiveUntil", label: "Fim exclusivo da vigência", options: { type: "date", optional: true } },
    { name: "sourceReference", label: "Referência do cenário sintético" },
    { name: "rateBasisPoints", label: "Taxa em pontos-base (100 equivale a 1%)", options: { type: "number", min: 0, max: 10000 } },
  ], "Use cenários e taxas fictícios.", { capability: "taxDetermination" })));
  const detail = element("section", undefined, "accounting-section");
  let detailVersion = 0;
  function simulate(rule) {
    detailVersion++;
    const form = element("form", undefined, "filter");
    const run = element("button", "Calcular cenário", "secondary");
    run.type = "submit";
    const result = element("p");
    result.setAttribute("aria-live", "polite");
    form.append(field("taxDate", "Data da operação", { type: "date", value: rule.effectiveFrom }),
      field("baseMinor", "Base em unidades mínimas"), run);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      run.disabled = true;
      try {
        const fields = Object.fromEntries(new FormData(form));
        const { trace } = await api(`${base}/${encodeURIComponent(rule.id)}/simulate`, {
          ...fields, country: rule.country, jurisdiction: rule.jurisdiction, capability: rule.capability, operation: rule.operation, regime: rule.regime,
        });
        result.textContent = `Resultado fictício de ${trace.output.taxMinor} em unidades mínimas. Taxa ${trace.output.rateBasisPoints} pontos-base. Fonte ${trace.rule.source.reference}.`;
      } catch (error) { result.textContent = error.message; }
      finally { run.disabled = false; }
    });
    detail.replaceChildren(element("h3", `${rule.ruleKey} · versão ${rule.version}`), form, result);
  }
  async function showPublications(rule) {
    const version = ++detailVersion;
    const path = `${base}/publications`;
    const filters = new URLSearchParams({ ruleVersionId: rule.id, reviewAction: "1", summary: "1" });
    detail.textContent = "Consultando publicações no ambiente de teste…";
    try {
      const registry = await api(`${path}?${filters}`);
      if (detailVersion !== version) return;
      detail.replaceChildren(element("h3", `${rule.ruleKey} · versão ${rule.version} · Publicação de teste`));
      const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
      if (actor.role === "tax_rule_maker" && registry.summary.pending === "0" && registry.summary.confirmed === "0") {
        detail.append(button("Solicitar revisão da publicação de teste", () => openOperationalForm("Registrar publicação de teste", path, [
          { name: "reference", label: "Identificação da publicação", options: { maxLength: 120 } },
          { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } },
          { name: "regulatoryChangeId", label: "Identificador do registro regulatório, se houver", options: { maxLength: 36, optional: true } }, reason,
        ], "Registre a evidência da versão sintética no ambiente de teste.", { ruleVersionId: rule.id })));
      }
      const labels = { PENDING: "Em revisão", CONFIRMED: "Confirmada", REJECTED: "Rejeitada" };
      const publicationRow = (row, asOf) => {
        const tools = element("div", undefined, "filter");
        const dossier = element("a", asOf ? "Baixar dossiê da publicação na data de corte em JSON" : "Baixar dossiê atual da publicação em JSON", "secondary");
        const query = `?${new URLSearchParams({ reviewAction: "1", ...(asOf ? { asOf } : {}) })}`;
        dossier.href = `${path}/${encodeURIComponent(row.id)}/export${query}`;
        tools.append(dossier);
        if (row.reviewAction?.allowed) {
          for (const [decision, label] of [["confirm", "Confirmar"], ["reject", "Rejeitar"]]) tools.append(button(label, () => openOperationalForm(
            `${label} publicação de teste`, `${path}/${encodeURIComponent(row.id)}/review`, [reason], "", { decision },
          )));
        } else if (row.reviewAction?.blocker === "TAX_CATALOG_PUBLICATION_SEGREGATION") {
          tools.append(element("p", "A publicação exige revisão independente."));
        }
        const review = row.reviewedAt ? `${row.reviewedAt.slice(0, 10)} (UTC) · ${row.reviewReason}` : "—";
        return [row.reference, row.evidenceReference, row.regulatoryChangeId ?? "—", labels[row.status], row.reason, review, tools];
      };
      const form = element("form", undefined, "filter");
      const submit = element("button", "Consultar publicações", "secondary");
      submit.type = "submit";
      form.append(field("status", "Situação da publicação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
        field("asOf", "Data de corte (UTC)", { type: "date", optional: true }),
        field("reviewedFrom", "Parecer a partir de (UTC)", { type: "date", optional: true }),
        field("reviewedTo", "Parecer até (UTC)", { type: "date", optional: true }),
        field("reference", "Trecho da referência da publicação", { optional: true, maxLength: 120 }),
        field("regulatoryChangeId", "UUID do registro regulatório", { optional: true, maxLength: 36 }), submit);
      const feedback = element("p");
      feedback.setAttribute("role", "status");
      const results = element("div");
      function show({ publications, nextCursor, summary }, params) {
        const asOf = params.get("asOf");
        results.replaceChildren(publications.length
          ? makeTable(["Publicação", "Evidência", "Registro regulatório", "Situação", "Justificativa", "Parecer", "Ações"],
            publications.map(row => publicationRow(row, asOf)))
          : element("p", "Nenhuma publicação de teste neste recorte."));
        if (asOf) results.prepend(element("p", `Situação ao fim de ${asOf} (UTC).`));
        results.prepend(element("p", `${summary.total} no recorte · ${summary.pending} em revisão · ${summary.confirmed} confirmadas · ${summary.rejected} rejeitadas.`));
        const navigation = element("div", undefined, "filter");
        if (params.has("cursor")) {
          const first = new URLSearchParams(params);
          first.delete("cursor");
          navigation.append(button("Primeira página de publicações", () => load(first), "secondary"));
        }
        if (nextCursor) {
          const next = new URLSearchParams(params);
          next.set("cursor", nextCursor);
          navigation.append(button("Próxima página de publicações", () => load(next), "secondary"));
        }
        const download = element("a", "Baixar página de publicações em JSON", "secondary");
        download.href = `${path}/export?${params}`;
        navigation.append(download);
        results.append(navigation);
      }
      async function load(params) {
        if (submit.disabled) return;
        submit.disabled = true;
        feedback.textContent = "Consultando publicações…";
        try {
          const page = await api(`${path}?${params}`);
          if (detailVersion !== version) return;
          show(page, params);
          feedback.textContent = `${page.publications.length} publicações na página.`;
        } catch (error) { if (detailVersion === version) feedback.textContent = error.message; }
        finally { submit.disabled = false; }
      }
      form.addEventListener("submit", event => {
        event.preventDefault();
        const params = new URLSearchParams(filters);
        for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
        void load(params);
      });
      show(registry, filters);
      detail.append(form, feedback, results);
    } catch (error) { if (detailVersion === version) detail.textContent = error.message; }
  }
  const states = { PENDING: "Em revisão", APPROVED: "Aprovada para simulação", REJECTED: "Rejeitada" };
  function compareVersion(rule) {
    const view = ++detailVersion;
    const path = `${base}/${encodeURIComponent(rule.id)}/comparison`;
    const form = element("form", undefined, "filter");
    const submit = element("button", "Comparar versões", "secondary");
    submit.type = "submit";
    if (rule.version > 1) form.append(field("baselineVersion", "Número da versão aprovada de referência", {
      optional: true, maxLength: 10, inputMode: "numeric",
    }));
    form.append(field("baseMinor", "Base hipotética em unidades mínimas", { optional: true, maxLength: 30, inputMode: "numeric" }), submit);
    const result = element("div");
    result.setAttribute("aria-live", "polite");
    detail.replaceChildren(element("h3", `${rule.ruleKey} · Comparação da versão ${rule.version}`));
    if (rule.version > 1) detail.append(element("p", "Deixe a versão de referência em branco para usar a última versão anterior aprovada."));
    detail.append(form, result);
    async function load() {
      const selection = new URLSearchParams();
      for (const [name, value] of new FormData(form)) if (value.trim()) selection.set(name, value.trim());
      submit.disabled = true;
      result.textContent = "Consultando versões do catálogo sintético…";
      try {
        const { version, baseline, changes, validityRelation, impact } = await api(`${path}?${selection}`);
        if (detailVersion !== view) return;
        const relations = { OVERLAP: "Vigências sobrepostas", CONTIGUOUS_AFTER: "Vigências consecutivas",
          CONTIGUOUS_BEFORE: "A versão consultada termina quando começa a versão de referência",
          GAP_AFTER: "Lacuna entre as vigências", GAP_BEFORE: "A vigência consultada termina antes da versão de referência, com lacuna" };
        const fields = [["rateBasisPoints", "Taxa em pontos-base"], ["effectiveFrom", "Início da vigência"],
          ["effectiveUntil", "Fim exclusivo da vigência"], ["sourceReference", "Fonte sintética"]];
        const heading = baseline ? `Versão ${baseline.version} · ${states[baseline.status]}` : "Versão anterior aprovada";
        result.replaceChildren(element("p", relations[validityRelation] ?? "Versão anterior aprovada indisponível."),
          makeTable(["Campo", heading, `Versão ${version.version} · ${states[version.status]}`, "Alteração"],
            fields.map(([key, label]) => [label, baseline?.[key] ?? "—", version[key] ?? "—", changes.includes(key) ? "Alterado" : "—"])));
        if (impact) result.append(makeTable(["Cenário", "Base", "Resultado de referência", "Resultado consultado", "Diferença"],
          [["Unidades mínimas", impact.baseMinor, impact.previousTaxMinor ?? "—", impact.currentTaxMinor, impact.differenceMinor ?? "—"]]));
        const download = element("a", "Baixar comparação em JSON", "secondary");
        selection.set("download", "1");
        download.href = `${path}?${selection}`;
        result.append(download);
      } catch (error) { if (detailVersion === view) result.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener("submit", event => { event.preventDefault(); if (!submit.disabled) void load(); });
    void load();
  }
  const ruleRow = rule => {
    const actions = element("div", undefined, "filter");
    actions.append(button("Comparar versões", () => compareVersion(rule)));
    if (rule.status === "APPROVED") actions.append(button("Simular", () => simulate(rule)), button("Publicações de teste", () => showPublications(rule)));
    if (actor.role === "tax_rule_checker" && rule.status === "PENDING") {
      for (const [decision, title] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) actions.append(button(title,
        () => openOperationalForm(`${title} regra`, `${base}/${encodeURIComponent(rule.id)}/review`, [{ name: "reason", label: "Justificativa" }], "", { decision })));
    }
    return [rule.ruleKey, rule.version, `${rule.country} · ${rule.jurisdiction}`, `${rule.operation} · ${rule.regime}`,
      rule.effectiveFrom, rule.rateBasisPoints, states[rule.status] ?? rule.status, actions];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar regras", "secondary");
  submit.type = "submit";
  form.append(field("ruleKey", "Chave da regra", { optional: true }),
    field("status", "Situação da revisão", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }), submit);
  const output = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  const next = button("Próxima página de regras", () => load(true));
  let pageCursor = data.nextCursor;
  let query = new URLSearchParams();
  function show(page, params) {
    const download = element("a", "Baixar esta página de regras em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    output.replaceChildren(page.rules.length
      ? makeTable(["Regra", "Versão", "Jurisdição", "Escopo", "Vigência", "Pontos-base", "Situação", "Ações"], page.rules.map(ruleRow))
      : element("p", "Nenhuma regra sintética nesta consulta."), download);
    pageCursor = page.nextCursor;
    next.hidden = !pageCursor;
  }
  async function load(more) {
    if (submit.disabled || (more && !pageCursor)) return;
    const params = new URLSearchParams(more ? query : []);
    if (more) params.set("cursor", pageCursor);
    else {
      const values = new FormData(form);
      const ruleKey = values.get("ruleKey").trim();
      const selectedStatus = values.get("status");
      if (ruleKey) params.set("ruleKey", ruleKey);
      if (selectedStatus) params.set("status", selectedStatus);
    }
    submit.disabled = next.disabled = true;
    status.textContent = "Consultando regras…";
    try {
      const page = await api(`${base}?${params}`);
      query = params;
      detailVersion++;
      detail.replaceChildren();
      show(page, params);
      status.textContent = `${page.rules.length} regra(s) nesta página.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = next.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(false);
  });
  show(data, query);
  container.replaceChildren(header, form, status, output, next, detail);
}

export function renderFiscalOutbound(container, { data, actor, api, element, field, button, makeTable, accountingMoney, openOperationalForm }) {
  const base = "/api/fiscal/outbound/drafts";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Preparação fiscal de saída"));
  if (actor.role === "billing" && data.invoices.length) header.append(button("Preparar a partir de uma fatura", () => openOperationalForm("Preparar documento de saída", base, [
    { name: "invoice", label: "Fatura comercial elegível", unpack: true, options: { choices: data.invoices.map(invoice => [
      JSON.stringify({ saleId: invoice.saleId, invoiceId: invoice.invoiceId }), `${invoice.invoiceId} · ${invoice.customer}`,
    ]) } },
  ], "O registro fica em simulação e não é transmitido à SEFAZ.")));
  const states = { DRAFT: "Em preparação", READY: "Revisado para simulação", CANCELLED: "Cancelado" };
  const originIssues = {
    FISCAL_OUT_SALE_NOT_FOUND: "Venda indisponível na filial",
    FISCAL_OUT_INVOICE_NOT_FOUND: "Fatura indisponível na venda",
    FISCAL_OUT_INVOICE_UNAVAILABLE: "Fatura com devolução registrada ou moeda diferente da usada no piloto",
    FISCAL_OUT_CUSTOMER_REQUIRED: "Venda sem cliente vinculado ao cadastro",
    FISCAL_OUT_CUSTOMER_STALE: "Cadastro do cliente indisponível ou divergente da venda",
    FISCAL_OUT_INVOICE_TOTAL_MISMATCH: "Linhas e valores da origem inconsistentes",
  };
  const sections = { CUSTOMER: "Cliente", TOTAL: "Valores", LINES: "Itens" };
  const lineStatuses = { MATCHED: "Correspondente", CHANGED: "Alterada", ADDED: "Incluída na origem", REMOVED: "Removida da origem" };
  const lineFields = { line: "posição", quantity: "quantidade", unitPriceMinor: "preço unitário", totalMinor: "total" };
  function renderComparison(path) {
    const details = element("details");
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar linhas", "secondary");
    submit.type = "submit";
    form.append(field("lineStatus", "Situação da linha", { optional: true, choices: [["", "Todas"], ...Object.entries(lineStatuses)] }),
      field("shipmentId", "Identificador completo da expedição", { optional: true, maxLength: 120 }), submit);
    const status = element("p");
    status.setAttribute("role", "status");
    const lines = element("div");
    const download = element("a", "Baixar pré-conferência em JSON", "secondary");
    download.hidden = true;
    details.append(element("summary", "Comparar com a origem atual"), form, status, lines, download);
    async function load() {
      if (submit.disabled) return;
      submit.disabled = true;
      download.hidden = true;
      status.textContent = "Comparando a origem…";
      lines.replaceChildren();
      const query = new URLSearchParams([["shipmentTotals", "1"], ...[...new FormData(form)]
        .map(([key, value]) => [key, value.trim()]).filter(([, value]) => value)]);
      try {
        const report = await api(`${path}/comparison?${query}`);
        status.textContent = {
          MATCHED: "A origem corresponde ao registro da preparação.",
          CHANGED: `Dados alterados na origem. ${report.changedSections.map(section => sections[section]).join(", ")}.`,
          UNAVAILABLE: originIssues[report.originIssue],
        }[report.comparisonStatus];
        if (report.shipmentComparison) {
          const { currency, rows } = report.shipmentComparison;
          lines.append(makeTable(["Expedição", "Linhas da preparação", "Linhas na origem", "Total preparado", "Total na origem", "Variação"],
            rows.map(row => [row.shipmentId, row.recordedLineCount, row.currentLineCount,
              ...[row.recordedMinor, row.currentMinor, row.changeMinor].map(value => accountingMoney(value, currency))])));
        }
        if (report.lineComparison) {
          const { rows, summary, filteredCount } = report.lineComparison;
          const side = line => line ? `Linha ${line.line} · ${line.quantity} un. × ${accountingMoney(line.unitPriceMinor, "BRL")} · ${accountingMoney(line.totalMinor, "BRL")}` : "—";
          lines.append(element("p", `Comparação completa · ${summary.matched} correspondentes, ${summary.changed} alteradas, ${summary.added} incluídas e ${summary.removed} removidas.`));
          if (filteredCount !== undefined) lines.append(element("p", `${filteredCount} linha(s) no recorte.`));
          if (rows.length) lines.append(makeTable(["Expedição", "SKU", "Conferência", "Preparação", "Origem atual", "Campos alterados"], rows.map(row => [
              row.shipmentId, row.sku, lineStatuses[row.status], side(row.recorded), side(row.current),
              row.changedFields.map(field => lineFields[field]).join(", ") || "—",
          ])));
          else lines.append(element("p", "Nenhuma linha neste recorte."));
        }
        download.href = `${path}/comparison?${query}&download=1`;
        download.hidden = false;
      } catch (error) { status.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      void load();
    });
    details.addEventListener("toggle", () => { if (details.open) void load(); });
    return details;
  }
  const renderRow = (draft, asOf) => {
    const actions = element("div", undefined, "filter");
    const path = `${base}/${encodeURIComponent(draft.id)}`;
    const dossier = element("a", "Baixar dossiê da preparação em JSON", "secondary");
    dossier.href = asOf ? `${path}/export?${new URLSearchParams({ asOf })}` : `${path}/export`;
    actions.append(dossier, renderComparison(path));
    if (!asOf && actor.role === "fiscal_reviewer" && draft.status !== "CANCELLED") {
      for (const [action, title] of [["ready", "Revisar prontidão"], ["cancel", "Cancelar preparação"]]) {
        if (action === "ready" && draft.status !== "DRAFT") continue;
        actions.append(button(title, () => openOperationalForm(title, `${path}/actions/${action}`, [{ name: "reason", label: "Justificativa" }])));
      }
    }
    return [draft.invoiceId, draft.customer.name, accountingMoney(draft.invoiceTotalMinor, draft.currency), states[draft.status] ?? draft.status, actions];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar preparações", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da preparação", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("saleId", "UUID da venda", { optional: true, maxLength: 36 }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }), submit);
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const output = element("div");
  const firstPage = () => new URLSearchParams({ limit: "50" });
  function show({ drafts, filteredCount, nextCursor, asOf }, query) {
    const download = element("a", "Baixar metadados da página em JSON", "secondary");
    download.href = `${base}/export?${query}`;
    output.replaceChildren(drafts.length
      ? makeTable(["Fatura", "Cliente", "Valor", "Situação", "Ações"], drafts.map(draft => renderRow(draft, asOf)))
      : element("p", "Nenhuma preparação neste recorte da filial."), download);
    feedback.textContent = `${filteredCount} preparações no recorte.${asOf ? ` Situação até ${asOf} (UTC).` : ""}`;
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
  }
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    feedback.textContent = "Consultando preparações…";
    try {
      show(await api(`${base}?${query}`), query);
    } catch (error) { feedback.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const query = firstPage();
    for (const [key, value] of new FormData(filters)) {
      if (value.trim()) query.set(key, value.trim());
    }
    void load(query);
  });
  show(data, firstPage());
  container.replaceChildren(header, element("p", "Dados da fatura comercial para conferência interna. Nenhum XML fiscal, protocolo ou autorização é gerado."),
    filters, feedback, output);
}

export function renderPrivacy(container, { data, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = "/api/privacy/requests";
  const header = element("div", undefined, "panel-head");
  const types = { ACCESS: "Acesso", RECTIFICATION: "Correção", ERASURE: "Eliminação", RESTRICTION: "Restrição", PORTABILITY: "Portabilidade",
    OBJECTION: "Oposição", CONSENT_WITHDRAWAL: "Revogação do consentimento", OTHER: "Outro tipo" };
  header.append(element("h2", "Solicitações de privacidade"));
  if (actor.role === "privacy_intake") header.append(button("Registrar solicitação", () => openOperationalForm("Registrar solicitação", base, [
    { name: "externalReference", label: "Referência externa opaca (UUID)" }, { name: "requestType", label: "Tipo", options: { choices: Object.entries(types) } },
    { name: "receivedDate", label: "Data de recebimento", options: { type: "date" } }, { name: "targetDate", label: "Prazo atribuído", options: { type: "date", optional: true } },
  ], "Use a referência do processo externo, sem incluir nome, contato ou documento de identidade.")));
  const statuses = { RECEIVED: "Recebida", VERIFIED: "Verificação registrada", VERIFICATION_FAILED: "Falha na verificação", DECIDED: "Decisão registrada", CLOSED: "Encerrada" };
  const targetStatuses = { OVERDUE: "Em atraso", DUE_TODAY: "Vence hoje", UPCOMING: "Prazo futuro", NO_TARGET: "Sem prazo atribuído",
    CLOSED_ON_TARGET: "Encerrada até a data-alvo", CLOSED_AFTER_TARGET: "Encerrada após a data-alvo" };
  const decisions = { APPROVED: "Aprovada", PARTIALLY_APPROVED: "Aprovada em parte", DENIED: "Indeferida" };
  const names = { verify: "Registrar verificação", decide: "Registrar decisão", close: "Encerrar solicitação" };
  const renderRow = (request, showResolution) => {
    const path = `${base}/${encodeURIComponent(request.id)}`;
    const tools = element("div", undefined, "filter");
    const history = element("details");
    history.append(element("summary", "Histórico"));
    history.addEventListener("toggle", async () => {
      if (!history.open || history.dataset.loaded) return;
      const result = element("p", "Carregando…");
      history.replaceChildren(history.firstChild, result);
      try {
        const detail = (await api(path)).request;
        result.replaceWith(element("p", `UUID interno: ${detail.id}`), makeTable(["Etapa", "Data efetiva", "Situação", "Referência"], detail.history.map(event => [
          names[event.action] ?? "Recebimento", event.effectiveDate, statuses[event.nextStatus] ?? event.nextStatus, event.evidenceReference ?? "—",
        ])));
        history.dataset.loaded = "true";
      } catch (error) { result.textContent = error.message; }
    });
    const download = element("a", "Baixar trilha em JSON", "secondary");
    download.href = `${path}/export`;
    download.setAttribute("aria-label", `Baixar trilha da solicitação ${request.id} em JSON`);
    tools.append(history, download);
    const action = actor.role === "privacy_officer" && request.status === "RECEIVED" ? "verify" :
      actor.role === "privacy_decider" && ["VERIFIED", "VERIFICATION_FAILED"].includes(request.status) ? "decide" :
        actor.role === "privacy_closer" && request.status === "DECIDED" ? "close" : null;
    if (action) {
      const fields = [{ name: "effectiveDate", label: "Data efetiva", options: { type: "date" } },
        { name: "evidenceReference", label: "Referência opaca da evidência (UUID)" }];
      if (action === "verify") fields.push({ name: "verificationOutcome", label: "Resultado", options: { choices: [["VERIFIED", "Verificada"], ["VERIFICATION_FAILED", "Falha na verificação"]] } });
      if (action === "decide") fields.push({ name: "decision", label: "Decisão", options: { choices: request.status === "VERIFICATION_FAILED" ?
        [["DENIED", "Indeferida"]] : Object.entries(decisions) } });
      tools.append(button(names[action], () => openOperationalForm(names[action], `${path}/actions/${action}`, fields)));
    }
    return [request.externalReference, types[request.requestType], request.receivedDate, request.targetDate ?? "—",
      targetStatuses[request.targetStatus], statuses[request.status], request.stageAgeDays ?? "—",
      ...(showResolution ? [request.resolutionDays ?? "—"] : []), decisions[request.decision] ?? "—", tools];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar solicitações", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da solicitação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("requestType", "Tipo de solicitação", { optional: true, choices: [["", "Todos"], ...Object.entries(types)] }),
    field("requestId", "UUID interno da solicitação", { optional: true, maxLength: 36 }),
    field("targetFrom", "Prazo atribuído a partir de", { type: "date", optional: true }),
    field("targetTo", "Prazo atribuído até", { type: "date", optional: true }),
    field("receivedFrom", "Recebidas a partir de", { type: "date", optional: true }),
    field("receivedTo", "Recebidas até", { type: "date", optional: true }),
    field("closedFrom", "Encerradas a partir de", { type: "date", optional: true }),
    field("closedTo", "Encerradas até", { type: "date", optional: true }),
    field("targetStatus", "Situação do prazo atribuído", { optional: true, choices: [["", "Todas"], ...Object.entries(targetStatuses)] }),
    field("minStageDays", "Mínimo de dias na etapa", { type: "number", min: 0, max: 3652058, optional: true }),
    field("stageSummary", "Resumo das etapas abertas", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar"]] }),
    field("resolution", "Tempo de encerramento", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar"]] }),
    field("minResolutionDays", "Mínimo de dias até o encerramento", { type: "number", min: 0, max: 3652058, optional: true }), submit);
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const output = element("div");
  function show({ requests, total, nextCursor, summary, resolutionSummary, stageSummary }, params) {
    const download = element("a", "Baixar resumo desta página em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    output.replaceChildren(requests.length
      ? makeTable(["Referência", "Tipo", "Recebida em", "Prazo atribuído", "Situação do prazo", "Situação", "Dias na etapa",
        ...(resolutionSummary ? ["Dias até o encerramento"] : []), "Decisão", "Ações"], requests.map(row => renderRow(row, Boolean(resolutionSummary))))
      : element("p", "Nenhuma solicitação neste recorte da filial."), download);
    if (summary?.length) output.prepend(makeTable(["Situação da solicitação", "Situação do prazo", "Solicitações no recorte"],
      summary.map(row => [statuses[row.status], targetStatuses[row.targetStatus], row.count])));
    if (stageSummary) output.prepend(stageSummary.length
      ? makeTable(["Etapa atual", "Abertas", "Com idade calculada", "Em atraso", "Mínimo de dias", "Média de dias completos", "Máximo de dias"],
        stageSummary.map(row => [statuses[row.status], row.count, row.measuredCount, row.overdueCount,
          row.minimumDays ?? "—", row.averageDays ?? "—", row.maximumDays ?? "—"]))
      : element("p", "Nenhuma solicitação aberta neste recorte."));
    if (resolutionSummary) output.prepend(resolutionSummary.length
      ? makeTable(["Tipo", "Encerradas", "Mínimo de dias", "Média de dias completos", "Máximo de dias", "Até a data-alvo",
        "Após a data-alvo", "Sem data-alvo"], resolutionSummary.map(row => [types[row.requestType], row.count, row.minimumDays,
        row.averageDays, row.maximumDays, row.withinTarget, row.afterTarget, row.withoutTarget]))
      : element("p", "Nenhuma solicitação encerrada no recorte."));
    feedback.textContent = `${total} solicitações no recorte.`;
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
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    feedback.textContent = "Consultando solicitações…";
    try {
      show(await api(`${base}?${params}`), params);
    } catch (error) { feedback.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    params.set("stageAge", "1");
    params.set("summary", "1");
    void load(params);
  });
  show(data, new URLSearchParams({ limit: "50", stageAge: "1", summary: "1" }));
  container.replaceChildren(header, element("p", "A trilha interna registra decisões. A resposta e eventuais ações sobre dados ocorrem pelo processo autorizado."),
    filters, feedback, output);
}
