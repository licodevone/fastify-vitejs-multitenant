export function renderBudgets(container, { data, actor, element, button, makeTable, accountingMoney, openOperationalForm }) {
  const base = "/api/budget";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Orçamentos da filial"));
  const { centers, budgets } = data;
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
  const rows = budgets.map(budget => {
    const center = centers.find(row => row.id === budget.costCenterId);
    const action = actor.role === "budget_approver" && budget.status !== "APPROVED" ?
      button("Aprovar", () => openOperationalForm("Aprovar orçamento", `${base}/allocations/${encodeURIComponent(budget.id)}/actions/approve`, [
        { name: "reason", label: "Justificativa" },
      ])) : "—";
    return [center?.name ?? "—", budget.period, budget.status === "APPROVED" ? "Aprovado" : "Em aprovação",
      ...[budget.amountMinor, budget.reservedMinor, budget.committedMinor, budget.availableMinor].map(value => accountingMoney(value, budget.currency)), action];
  });
  container.replaceChildren(heading, rows.length ? makeTable(["Centro de custo", "Período", "Situação", "Limite", "Reservado", "Comprometido", "Disponível", "Ações"], rows)
    : element("p", "Nenhum orçamento nesta filial.", "empty"));
  if (centers.length) {
    const section = element("section", undefined, "accounting-section");
    section.append(element("h3", "Centros de custo"), makeTable(["Código", "Nome"], centers.map(center => [center.code, center.name])));
    container.append(section);
  }
}

export function renderFixedAssets(container, { data, actor, api, element, button, makeTable, accountingMoney, openOperationalForm }) {
  const base = "/api/assets";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Ativos patrimoniais"));
  if (actor.role === "asset_registrar") heading.append(button("Cadastrar ativo", () => openOperationalForm("Cadastrar ativo patrimonial", base, [
    { name: "assetTag", label: "Identificação patrimonial" }, { name: "name", label: "Nome do ativo" },
    { name: "acquisitionDate", label: "Data de aquisição", options: { type: "date" } },
    { name: "acquisitionAmountMinor", label: "Valor de aquisição (R$)", minor: true, options: { inputMode: "decimal" } },
    { name: "residualAmountMinor", label: "Valor residual (R$)", minor: true, options: { inputMode: "decimal", optional: true } },
    { name: "usefulLifeMonths", label: "Vida útil em meses", options: { type: "number", min: 1 } },
  ])));
  const detail = element("section", undefined, "accounting-section");
  detail.setAttribute("aria-live", "polite");
  const states = { DRAFT: "Rascunho", ACTIVE: "Ativo", DISPOSED: "Baixado" };
  const rows = data.assets.map(asset => {
    const path = `${base}/${encodeURIComponent(asset.id)}`;
    const controls = element("div", undefined, "filter");
    if (asset.status !== "DRAFT") controls.append(button("Ver projeção", async () => {
      detail.textContent = "Carregando projeção…";
      try {
        const { schedule } = await api(`${path}/schedule`);
        detail.replaceChildren(element("h3", `Projeção para ${asset.assetTag}`), element("p", "Depreciação mensal linear sem lançamento contábil."),
          makeTable(["Período", "Depreciação", "Acumulada", "Valor projetado"], schedule.periods.map(period => [period.period,
            ...[period.depreciationMinor, period.accumulatedDepreciationMinor, period.projectedBookValueMinor].map(value => accountingMoney(value, schedule.currency)),
          ])));
      } catch (error) { detail.textContent = error.message; }
    }));
    if (actor.role === "asset_manager" && asset.status !== "DISPOSED") {
      const action = asset.status === "DRAFT" ? "activate" : "dispose";
      const title = action === "activate" ? "Ativar ativo" : "Registrar baixa";
      controls.append(button(title, () => openOperationalForm(title, `${path}/actions/${action}`, [
        { name: "effectiveDate", label: "Data efetiva", options: { type: "date", min: asset.activationDate ?? asset.acquisitionDate } },
        { name: "reason", label: "Justificativa" },
      ])));
    }
    return [asset.assetTag, asset.name, asset.acquisitionDate, accountingMoney(asset.acquisitionAmountMinor, asset.currency), states[asset.status], controls];
  });
  container.replaceChildren(heading, rows.length ? makeTable(["Identificação", "Ativo", "Aquisição", "Valor", "Situação", "Ações"], rows)
    : element("p", "Nenhum ativo cadastrado nesta filial.", "empty"), detail);
}

export function renderConsolidation(container, options) {
  const { data, api, element, field, makeTable, accountingMoney, initialMonth } = options;
  const heading = element("h2", "Visão contábil do grupo");
  if (!data.groups.length) { container.replaceChildren(heading, element("p", "Nenhum grupo autorizado para este perfil.")); return; }
  const form = element("form", undefined, "filter");
  const search = element("button", "Consultar", "secondary");
  search.type = "submit";
  form.append(field("groupId", "Grupo", { choices: data.groups.map(group => [group.id, group.name]) }),
    field("period", "Período", { type: "month", value: initialMonth }), search);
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
      const { report } = await api(`${base}/trial-balance?period=${encodeURIComponent(period)}`);
      const columns = ["Conta", "Moeda", "Débito", "Crédito", "Movimento líquido"];
      const balances = rows => rows.map(row => [row.groupAccount ?? row.account ?? "—", row.currency,
        ...[row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, row.currency)),
      ]);
      result.replaceChildren(element("h3", `${report.group.name} · ${report.period}`),
        element("p", "Os totais incluem contas mapeadas por moeda. O relatório não aplica câmbio ou eliminações entre empresas."),
        report.totals.length ? makeTable(columns, balances(report.totals)) : element("p", "Nenhum movimento mapeado neste período."));
      if (report.unmappedBalanceRows) result.append(element("p", `${report.unmappedBalanceRows} linha(s) sem mapeamento aparecem apenas nas entidades.`));
      for (const entity of report.entities) {
        const section = element("section", undefined, "accounting-section");
        section.append(element("h4", entity.name), entity.balances.length ? makeTable(["Conta local", ...columns.slice(1)],
          balances(entity.balances.map(row => ({ ...row, groupAccount: row.account })))) : element("p", "Nenhum movimento nesta empresa."));
        result.append(section);
      }
      const reconciliations = renderReconciliations(base, period, options);
      result.append(renderEliminationPreview(base, period, options, reconciliations.refresh), reconciliations.details);
    } catch (error) { result.textContent = error.message; }
    finally { search.disabled = false; }
  });
}

function renderEliminationPreview(base, period, { actor, api, element, field, makeTable, accountingMoney }, refreshReconciliations) {
  const path = `${base}/elimination-preview`;
  const details = element("details", undefined, "accounting-section");
  const body = element("div");
  details.append(element("summary", "Prévia de eliminação entre empresas"), body);
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loading || details.dataset.loaded) return;
    details.dataset.loading = "true";
    body.textContent = "Consultando lançamentos do grupo…";
    try {
      const { lines, truncated } = await api(`${path}?period=${encodeURIComponent(period)}`);
      const identifier = line => JSON.stringify({ entryId: line.entryId, lineNumber: line.lineNumber });
      const label = line => {
        const debit = BigInt(line.debitMinor) > 0n;
        return `${line.companyName} · ${line.groupAccount} · ${debit ? "Débito" : "Crédito"} ${accountingMoney(debit ? line.debitMinor : line.creditMinor, line.currency)} · ${line.sourceReference ?? line.entryId}`;
      };
      const debits = lines.filter(line => BigInt(line.debitMinor) > 0n);
      const credits = lines.filter(line => BigInt(line.creditMinor) > 0n);
      if (!debits.length || !credits.length) {
        body.textContent = "O recorte não tem débitos e créditos mapeados para esta conferência.";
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
      body.replaceChildren(element("p", "Selecione lançamentos de empresas diferentes referentes à mesma operação. A consulta calcula as contrapartidas para revisão."),
        form, output);
      if (truncated) body.append(element("p", "A lista de lançamentos está limitada às primeiras linhas do recorte."));
      details.dataset.loaded = "true";
    } catch (error) { body.textContent = error.message; }
    finally { delete details.dataset.loading; }
  });
  return details;
}

function renderReconciliations(base, period, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${base}/reconciliations`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Conciliações entre empresas"), output);
  const labels = { DRAFT: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  async function refresh() {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    details.open = true;
    output.textContent = "Consultando conciliações…";
    try {
      const { records, truncated } = await api(`${path}?period=${encodeURIComponent(period)}`);
      const rows = records.map(record => {
        const controls = element("div", undefined, "filter");
        const documents = element("ul");
        for (const proof of record.evidence) {
          const line = record.snapshot.lines.find(item => item.entryId === proof.entryId && item.lineNumber === proof.lineNumber);
          documents.append(element("li", `${line?.companyName ?? proof.companyId} · ${proof.reference}`));
        }
        if (record.status === "DRAFT" && actor.role === "group_reviewer" && record.createdBy !== actor.id) {
          for (const [decision, action] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(action,
            () => openOperationalForm(`${action} conciliação`, `${path}/${encodeURIComponent(record.id)}/review`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
        }
        return [activityDate(record.createdAt), labels[record.status], documents, record.reason, record.decision?.reason ?? "—", controls];
      });
      output.replaceChildren(rows.length ? makeTable(["Registro", "Situação", "Documentos", "Justificativa", "Parecer", "Ações"], rows)
        : element("p", "Nenhuma conciliação neste período."));
      if (truncated) output.append(element("p", "Exibindo as conciliações mais recentes."));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  }
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
  return { details, refresh };
}
export function renderAccountingCorrections({ actor, month, api, element, button, makeTable, accountingMoney, openOperationalForm }) {
  const path = "/api/accounting/corrections";
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Retificações de saldos de abertura"), output);
  const statuses = { PENDING: "Em revisão", APPROVED: "Contabilizada", REJECTED: "Rejeitada" };
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loaded || details.dataset.loading) return;
    details.dataset.loading = "true";
    output.textContent = "Consultando retificações…";
    try {
      const maker = actor.role === "controller";
      const openingPath = "/api/accounting/opening-balances";
      const [{ corrections, truncated }, sourceData, corrected] = await Promise.all([
        api(path), maker ? api(`${path}/sources`) : null, maker ? api(`${openingPath}/corrected-sources`) : null,
      ]);
      const rows = corrections.map(record => {
        const lines = element("details");
        lines.append(element("summary", "Ver contrapartidas"), makeTable(["Conta", "Débito", "Crédito"], record.lines.map(line => [
          line.account, accountingMoney(line.debitMinor, record.currency), accountingMoney(line.creditMinor, record.currency),
        ])));
        const controls = element("div", undefined, "filter");
        if (actor.role === "accounting_manager" && record.status === "PENDING" && record.createdBy !== actor.id) {
          for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
            () => openOperationalForm(`${label} retificação`, `${path}/${encodeURIComponent(record.id)}/review`,
              [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
        }
        return [record.sourceReference, record.sourcePeriod, record.period, statuses[record.status], lines,
          record.reason, record.reviewReason ?? "—", record.postedEntryId ?? "—", controls];
      });
      output.replaceChildren();
      if (maker && sourceData.sources.length) output.append(button("Solicitar estorno de abertura", () => openOperationalForm(
        "Solicitar estorno de abertura", path, [
          { name: "entryId", label: "Lançamento de abertura", options: { choices: sourceData.sources.map(row => [row.entryId,
            `${row.reference} · ${row.period} · ${row.currency}`]) } },
          { name: "period", label: "Competência do estorno", options: { type: "month", value: month } },
          { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
        ], "A aprovação registra o estorno integral em uma competência aberta.")));
      else if (maker) output.append(element("p", "Nenhum lançamento de abertura elegível para estorno."));
      if (corrected?.sources.length) output.append(button("Registrar abertura corrigida", () => openOperationalForm(
        "Registrar abertura corrigida", openingPath, [
          { name: "openingBatch", label: "Arquivo JSON com o saldo corrigido", jsonFile: true, options: { type: "file" } },
          { name: "correctionId", label: "Estorno aprovado", options: { choices: corrected.sources.map(row => [row.id,
            `${row.sourceReference} · ${row.period} · ${row.currency}`]) } },
        ], "Use reference, period, currency e lines no arquivo. Cada linha usa account, debitMinor e creditMinor. A competência deve ser igual ou posterior à do estorno.")));
      output.append(rows.length ? makeTable(["Abertura", "Competência original", "Competência do estorno", "Situação", "Contas", "Motivo",
        "Parecer", "Lançamento do estorno", "Ações"], rows) : element("p", "Nenhuma retificação registrada."));
      if (truncated || sourceData?.truncated || corrected?.truncated) output.append(element("p", "Exibindo os registros mais recentes."));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  });
  return details;
}
