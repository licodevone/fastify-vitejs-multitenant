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

export function renderMaintenanceParts(order, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `/api/maintenance/orders/${encodeURIComponent(order.id)}/parts`;
  const details = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const planner = actor.role === "maintenance_planner";
  const open = ["REQUESTED", "IN_PROGRESS"].includes(order.status);
  details.append(element("summary", "Peças da ordem"));
  if (planner && open) details.append(button("Reservar peça", () => openOperationalForm("Reservar peça da manutenção", path, [
    { name: "sku", label: "SKU cadastrado" },
    { name: "quantity", label: "Quantidade", options: { type: "number", min: 1 } },
    { name: "reason", label: "Justificativa" },
  ])));
  details.append(output);
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loaded) return;
    output.textContent = "Carregando peças…";
    try {
      const { parts, truncated } = await api(path);
      const labels = { RESERVED: "Reservada", CONSUMED: "Consumida", RELEASED: "Liberada" };
      const rows = parts.map(part => {
        const action = part.status !== "RESERVED" || !open ? null : planner ? "release" : order.status === "IN_PROGRESS" ? "consume" : null;
        const label = action === "release" ? "Liberar" : "Consumir";
        const controls = action ? button(label, () => openOperationalForm(`${label} peça ${part.sku}`,
          `${path}/${encodeURIComponent(part.id)}/actions/${action}`, [{ name: "reason", label: "Justificativa" }])) : "—";
        return [part.sku, part.quantity, labels[part.status], activityDate(part.reservedAt), part.reserveReason, part.decisionReason ?? "—", controls];
      });
      output.replaceChildren(rows.length ? makeTable(["SKU", "Quantidade", "Situação", "Reserva", "Justificativa", "Decisão", "Ações"], rows)
        : element("p", "Nenhuma peça registrada nesta ordem."));
      if (truncated) output.append(element("p", "Exibindo as reservas mais recentes."));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
  });
  return details;
}

export function renderQualitySpecifications(registry, { actor, element, button, makeTable, openOperationalForm }) {
  const base = "/api/quality/specifications";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Especificações de qualidade"));
  if (actor.role === "quality_inspector") header.append(button("Criar revisão", () => openOperationalForm("Criar especificação", base, [
    { name: "sku", label: "SKU cadastrado" },
    { name: "minSampleQuantity", label: "Amostra mínima", options: { type: "number", min: 1 } },
    { name: "maxDefectiveQuantity", label: "Máximo de unidades com defeito", options: { type: "number", min: 0 } },
    { name: "reason", label: "Justificativa" },
  ])));
  const labels = { DRAFT: "Rascunho", ACTIVE: "Ativa", RETIRED: "Retirada" };
  const rows = registry.specifications.map(specification => {
    const controls = element("div", undefined, "filter");
    if (actor.role === "quality_manager" && ["DRAFT", "ACTIVE"].includes(specification.status)) {
      const [action, label] = specification.status === "DRAFT" ? ["activate", "Ativar revisão"] : ["retire", "Retirar revisão"];
      controls.append(button(label, () => openOperationalForm(label, `${base}/${encodeURIComponent(specification.id)}/actions/${action}`,
        [{ name: "reason", label: "Justificativa" }])));
    }
    return [specification.sku, specification.revision, labels[specification.status], specification.minSampleQuantity,
      specification.maxDefectiveQuantity, controls];
  });
  section.append(header, rows.length ? makeTable(["Produto", "Revisão", "Situação", "Amostra mínima", "Limite de defeituosas", "Ações"], rows)
    : element("p", "Nenhuma especificação registrada nesta filial."));
  if (registry.truncated) section.append(element("p", "Exibindo as revisões mais recentes."));
  return section;
}
