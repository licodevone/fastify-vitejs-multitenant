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

export function renderConsolidation(container, { data, api, element, field, makeTable, accountingMoney, initialMonth }) {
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
      result.append(renderEliminationPreview(base, period, { api, element, field, makeTable, accountingMoney }));
    } catch (error) { result.textContent = error.message; }
    finally { search.disabled = false; }
  });
}

function renderEliminationPreview(base, period, { api, element, field, makeTable, accountingMoney }) {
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
