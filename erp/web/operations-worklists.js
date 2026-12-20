export function renderReplenishmentProposals({ proposals, truncated }, { actor, element, button, makeTable, openOperationalForm }) {
  const base = "/api/planning/proposals";
  const section = element("section", undefined, "accounting-section");
  section.append(element("h3", "Propostas de reposição"));
  const status = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const rows = proposals.map(proposal => {
    const evidence = element("details");
    evidence.append(element("summary", "Ver cenário e sugestões"), element("p", proposal.reason), element("h4", "Demanda informada"),
      makeTable(["SKU", "Quantidade", "Necessário em"], proposal.scenario.demands.map(row => [row.sku, row.quantity, row.dueDate])),
      element("h4", "Sugestões para revisão"),
      makeTable(["SKU", "Sugestão", "Quantidade", "Necessário em", "Liberar em"], proposal.plan.suggestions.map(row => [
        row.sku, row.action === "PURCHASE" ? "Comprar" : "Fabricar", row.quantity, row.dueDate, row.releaseDate,
      ])));
    const controls = element("div", undefined, "filter");
    if (actor.role === "manufacturing_manager" && proposal.status === "PENDING") {
      for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
        () => openOperationalForm(`${label} proposta ${proposal.reference}`, `${base}/${encodeURIComponent(proposal.id)}/review`,
          [{ name: "reason", label: "Justificativa" }], "", { decision })));
    }
    return [proposal.reference, proposal.plan.asOf, status[proposal.status], evidence, proposal.reviewReason ?? "—", controls];
  });
  section.append(rows.length ? makeTable(["Referência", "Data de referência", "Situação", "Sugestões", "Parecer", "Ações"], rows)
    : element("p", "Nenhuma proposta registrada nesta filial."));
  if (truncated) section.append(element("p", "Exibindo até 100 propostas, com prioridade para as pendentes de revisão."));
  return section;
}

export function renderMaintenancePlans(registry, assets, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const base = "/api/maintenance/plans";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  const planner = actor.role === "maintenance_planner";
  header.append(element("h3", "Planos preventivos recorrentes"));
  if (planner && assets.length) header.append(button("Cadastrar plano", () => openOperationalForm("Cadastrar plano preventivo", base, [
    { name: "assetCode", label: "Ativo da filial", options: { choices: assets.map(asset => [asset.code, `${asset.code} · ${asset.name}`]) } },
    { name: "summary", label: "Serviço previsto" },
    { name: "firstDueOn", label: "Primeiro vencimento", options: { type: "date" } },
    { name: "intervalDays", label: "Intervalo em dias", options: { type: "number", min: 1 } },
  ])));
  const output = element("div");
  const history = element("div");
  history.setAttribute("aria-live", "polite");
  function historyButton(plan) {
    return button("Histórico", async () => {
      history.textContent = "Carregando histórico…";
      try {
        const { plan: detail } = await api(`${base}/${encodeURIComponent(plan.id)}`);
        const labels = { create: "Cadastro", generate: "Geração de ordem", pause: "Pausa", resume: "Retomada" };
        history.replaceChildren(element("h4", `Histórico de ${detail.assetCode} · ${detail.summary}`),
          makeTable(["Ação", "Data", "Vencimento", "Responsável", "Registro"], detail.history.map(event => [
            labels[event.action] ?? event.action, activityDate(event.occurredAt), event.dueOn ?? "—", event.actorId, event.reason ?? "—",
          ])));
        if (detail.historyTruncated) history.append(element("p", "Exibindo os 100 eventos mais recentes."));
      } catch (error) { history.textContent = error.message; }
    });
  }
  function render(plans) {
    const rows = plans.map(plan => {
      const controls = element("div", undefined, "filter");
      controls.append(historyButton(plan));
      if (planner) {
        const actions = plan.status === "ACTIVE" ? [["pause", "Pausar"]] : [["resume", "Retomar"]];
        if (plan.due) actions.unshift(["generate", "Gerar ordem"]);
        for (const [action, label] of actions) controls.append(button(label, () => openOperationalForm(label,
          `${base}/${encodeURIComponent(plan.id)}/actions/${action}`, [{ name: "reason", label: "Justificativa" }],
          action === "generate" ? "A geração exige que a próxima ocorrência já tenha vencido." : "", { version: plan.version })));
      }
      return [plan.assetCode, plan.summary, plan.intervalDays, plan.nextDueOn, plan.status === "ACTIVE" ? "Ativo" : "Pausado", controls];
    });
    return rows.length ? makeTable(["Ativo", "Serviço", "Intervalo em dias", "Próximo vencimento", "Situação", "Ações"], rows)
      : element("p", "Nenhum plano cadastrado nesta filial.");
  }
  let cursor = registry.nextCursor;
  const more = button("Carregar mais planos", async () => {
    more.disabled = true;
    try {
      const page = await api(`${base}?cursor=${encodeURIComponent(cursor)}`);
      output.append(render(page.plans));
      cursor = page.nextCursor;
      more.hidden = !cursor;
    } catch (error) { history.textContent = error.message; }
    finally { more.disabled = false; }
  });
  more.hidden = !cursor;
  output.append(render(registry.plans));
  section.append(header, output, more, history);
  return section;
}
