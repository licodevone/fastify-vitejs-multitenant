import { downloadJson } from './migration-pilot.js';

const replenishmentDiffLabels = { ADDED: "Incluída", REMOVED: "Removida", CHANGED: "Alterada" };

function renderReplenishmentDiff(diff, { element, makeTable }) {
  const fields = { quantity: "Quantidade", releaseDate: "Liberação", late: "Atraso", grossDemand: "Demanda bruta",
    availableBeforeDemand: "Disponível antes da demanda", safetyStock: "Estoque de segurança", sources: "Origens da demanda" };
  const section = element("div");
  section.append(element("p", `${diff.summary.added} incluída(s) · ${diff.summary.removed} removida(s) · ${diff.summary.changed} alterada(s) na comparação completa`),
    diff.rows.length ? makeTable(["SKU", "Ação", "Necessário em", "Mudança", "Quantidade anterior", "Quantidade nova",
      "Liberação anterior", "Liberação nova", "Campos alterados"], diff.rows.map(row => [
      row.sku, row.action === "PURCHASE" ? "Comprar" : "Fabricar", row.dueDate, replenishmentDiffLabels[row.status],
      row.before?.quantity ?? "—", row.after?.quantity ?? "—", row.before?.releaseDate ?? "—", row.after?.releaseDate ?? "—",
      row.changedFields.map(key => fields[key] ?? key).join(" · ") || "—",
    ])) : element("p", "Nenhuma diferença neste recorte."));
  if (diff.truncated) section.append(element("p", `Exibindo ${diff.rows.length} de ${diff.filteredCount} diferenças no recorte.`));
  return section;
}

function renderProductionConversion(path, sku, lineNumber, { api, element, field, button, makeTable, openOperationalForm }) {
  const actions = element("div");
  const preview = element("details");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir rascunho", "secondary");
  submit.type = "submit";
  const create = reason => openOperationalForm(`Criar ordem para ${sku}`, path,
    [{ name: "reason", label: "Justificativa", options: { value: reason } }],
    "A estrutura ativa será conferida novamente na criação. A liberação da ordem é uma etapa própria.", { lineNumber });
  form.append(field("reason", "Justificativa da conversão"), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const reason = new FormData(form).get("reason").trim();
    submit.disabled = true;
    output.textContent = "Conferindo estrutura, roteiro e estoque…";
    try {
      const report = await api(`${path}/preview`, { lineNumber, reason });
      const download = button("Baixar prévia em JSON", () => downloadJson(element, report, "previa-ordem-producao.json"));
      const checked = report.checkedAt && element("p", `Filial ${report.branchId} · Conferida em ${report.checkedAt.slice(0, 19).replace("T", " ")} UTC`);
      if (!report.ready) {
        output.replaceChildren(...(checked ? [checked] : []), element("p", report.blocker.message), download);
        return;
      }
      const { draft, stock } = report;
      const positions = new Map((stock?.components ?? []).map(row => [row.sku, row]));
      const columns = stock ? ["Componente", "Unidade do insumo", "Por unidade produzida", "Quantidade necessária",
        "Saldo físico", "Reservado", "Saldo sem reserva", "Falta estimada", "Posição na filial"] : ["Componente", "Quantidade necessária"];
      const componentTable = element("div");
      const reviewRows = stock ? draft.components.filter(row => {
        const position = positions.get(row.sku);
        return position && (position.positionRecorded === false || position.shortfall !== "0");
      }) : [];
      const showComponents = rows => componentTable.replaceChildren(makeTable(columns, rows.map(row => {
        const position = positions.get(row.sku);
        return stock ? [row.sku, position?.unit ?? "—", position?.quantityPerUnit ?? "—", row.quantity, position?.onHand ?? "—", position?.reserved ?? "—",
          position?.unreserved ?? "—", position?.shortfall ?? "—",
          position?.positionRecorded === undefined ? "—" : position.positionRecorded ? "Cadastrada" : "Sem posição cadastrada"]
          : [row.sku, row.quantity];
      })));
      output.replaceChildren(element("p", `${draft.quantity} × ${draft.sku} · Revisão da estrutura ${draft.billRevision}`),
        element("p", draft.routing ? `Roteiro revisão ${draft.routing.revision} · ${draft.routing.stepCount} etapa(s)` : "Sem roteiro ativo"));
      if (checked) output.append(checked);
      if (report.schedule?.dueDate) {
        const { dueDate, releaseDate } = report.schedule;
        output.append(element("p", `Proposta ${report.proposalReference} · Necessidade em ${dueDate} · Liberação planejada em ${releaseDate ?? "—"}`));
      }
      if (stock?.summary) {
        const { covered, shortWithPosition, withoutPosition } = stock.summary;
        output.append(element("p", `Insumos na filial · ${covered} com quantidade suficiente · ${shortWithPosition} com saldo insuficiente · ${withoutPosition} sem posição cadastrada`));
      }
      if (reviewRows.length > 0 && reviewRows.length < draft.components.length) {
        const focus = field("reviewComponents", "Mostrar só insumos com falta ou sem posição", { type: "checkbox", optional: true });
        const input = focus.querySelector("input");
        input.addEventListener("change", () => showComponents(input.checked ? reviewRows : draft.components));
        output.append(focus);
      }
      showComponents(draft.components);
      output.append(componentTable);
      if (stock) output.append(element("p", "Saldo agregado da filial. A disponibilidade por lote é conferida no consumo."));
      output.append(download, button("Criar rascunho conferido", () => create(reason)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  preview.append(element("summary", "Prévia da ordem"), form, output);
  actions.append(preview, button("Criar rascunho", () => create()));
  return actions;
}

export function renderReplenishmentProposals(registry, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = "/api/planning/proposals";
  const section = element("section", undefined, "accounting-section");
  section.append(element("h3", "Propostas de reposição"));
  const status = { PENDING: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const suggestionActions = { PURCHASE: "Comprar", MANUFACTURE: "Fabricar" };
  const suggestionSchedules = { LATE: "Liberação em atraso", ON_TIME: "Liberação no prazo", UNKNOWN: "Prazo indeterminado" };
  const selectedForReview = new Set();
  const batchResult = element("div");
  batchResult.setAttribute("aria-live", "polite");
  const checkBatch = button("Conferir até cinco propostas selecionadas", async () => {
    checkBatch.disabled = true;
    submit.disabled = true;
    batchResult.textContent = "Recalculando a seleção das propostas…";
    try {
      const report = await api(`${base}/selection-review`, { proposalIds: [...selectedForReview] });
      const { proposals, summary, checkedAt } = report;
      const labels = { MATCH: "Sem alterações", CHANGED: "Seleção ou sugestões alteradas", UNAVAILABLE: "Recálculo indisponível" };
      const reasons = { PROPOSAL_REPLACED: "Proposta substituída", PROPOSAL_REJECTED: "Proposta rejeitada",
        NOT_SELECTED_PROPOSAL: "Proposta manual", ORIGINAL_INPUTS_UNAVAILABLE: "Premissas originais indisponíveis",
        RECALCULATION_REJECTED: "Cenário rejeitado no recálculo" };
      batchResult.replaceChildren(element("p", `${activityDate(checkedAt)} · ${summary.total} conferidas · ${summary.match} sem alterações · ${summary.changed} alteradas · ${summary.unavailable} indisponíveis`),
        makeTable(["Proposta", "Conferência", "Vencedor registrado", "Vencedor atual", "Motivo"], proposals.map(row => [
          row.reference, labels[row.selectionStatus], row.recordedSelectedId ?? "—",
          row.recalculatedSelectedId ?? (row.recalculatedStatus === "TIE" ? "Empate" : row.recalculatedStatus === "INFEASIBLE" ? "Sem vencedor viável" : "—"),
          reasons[row.reason] ?? "—",
        ])), button("Baixar conferência em JSON", () => downloadJson(element, report, "conferencia-reposicao-lote.json")));
    } catch (error) { batchResult.textContent = error.message; }
    finally {
      checkBatch.disabled = !selectedForReview.size;
      submit.disabled = false;
    }
  });
  const proposalRow = proposal => {
    const evidence = element("details");
    evidence.append(element("summary", "Ver cenário e sugestões"), element("p", proposal.reason), element("h4", "Demanda informada"),
      makeTable(["SKU", "Quantidade", "Necessário em"], proposal.scenario.demands.map(row => [row.sku, row.quantity, row.dueDate])),
      element("h4", "Sugestões para revisão"),
      makeTable(["SKU", "Sugestão", "Quantidade", "Necessário em", "Liberar em", "Prazo na data-base", "Ordem"], proposal.plan.suggestions.map((row, index) => {
        const lineNumber = index + 1;
        const conversion = proposal.productionConversions?.find(item => item.lineNumber === lineNumber);
        let control = conversion ? `Ordem ${conversion.productionOrderId.slice(0, 8).toUpperCase()}` : "—";
        if (!conversion && !proposal.replacementProposalId && actor.role === "manufacturing_planner"
          && proposal.status === "APPROVED" && row.action === "MANUFACTURE") {
          control = renderProductionConversion(`${base}/${encodeURIComponent(proposal.id)}/production-orders`, row.sku, lineNumber,
            { api, element, field, button, makeTable, openOperationalForm });
        }
        const schedule = row.late === true ? "LATE" : row.late === false ? "ON_TIME" : "UNKNOWN";
        return [row.sku, suggestionActions[row.action] ?? row.action ?? "—", row.quantity, row.dueDate, row.releaseDate,
          suggestionSchedules[schedule], control];
      })));
    if (proposal.replacementProposalId) evidence.append(element("p", `Proposta substituta: ${proposal.replacementProposalId}`));
    if (proposal.replacementProposalId) evidence.append(renderReplacementComparison(`${base}/${encodeURIComponent(proposal.id)}/replacement-comparison`,
      { api, element, field, makeTable, activityDate }));
    if (proposal.plan.selection?.replacesProposalId) evidence.append(element("p", `Proposta de origem: ${proposal.plan.selection.replacesProposalId}`));
    if (proposal.replacementProposalId || proposal.plan.selection?.replacesProposalId) {
      const path = `${base}/${encodeURIComponent(proposal.id)}/replacement-chain`;
      const result = element("div");
      result.setAttribute("aria-live", "polite");
      const consult = button("Consultar histórico de reapresentações", async () => {
        consult.disabled = true;
        result.textContent = "Consultando histórico…";
        try {
          const report = await api(path);
          result.replaceChildren(makeTable(["Proposta", "Situação", "Autoria", "Revisão"], report.proposals.map(row => [
            row.reference, status[row.status], `${row.createdBy} · ${activityDate(row.createdAt)} · ${row.reason}`,
            row.reviewedAt ? `${row.reviewedBy} · ${activityDate(row.reviewedAt)} · ${row.reviewReason}` : "—",
          ])));
          if (report.truncated) result.append(element("p", "O histórico atingiu o limite de elos exibidos."));
          if (report.cycleDetected) result.append(element("p", "O histórico contém um vínculo circular."));
        } catch (error) { result.textContent = error.message; }
        finally { consult.disabled = false; }
      });
      const exportChain = element("a", "Baixar histórico em JSON", "secondary");
      exportChain.href = `${path}/export`;
      evidence.append(consult, exportChain, result);
    }
    if (proposal.plan.selection) {
      const diagnostic = element("div");
      diagnostic.setAttribute("aria-live", "polite");
      const filter = field("differenceStatus", "Tipo de diferença", { choices: [["", "Todas"], ...Object.entries(replenishmentDiffLabels)], optional: true });
      const differenceStatus = filter.querySelector("select");
      const check = button("Conferir seleção com dados atuais", async () => {
        check.disabled = true;
        differenceStatus.disabled = true;
        diagnostic.textContent = "Recalculando seleção…";
        try {
          const query = differenceStatus.value ? `?${new URLSearchParams({ differenceStatus: differenceStatus.value })}` : "";
          const report = await api(`${base}/${encodeURIComponent(proposal.id)}/selection-review${query}`);
          const labels = { MATCH: "O vencedor e as sugestões continuam iguais.", CHANGED: "A seleção ou as sugestões mudaram.",
            UNAVAILABLE: "Não foi possível recalcular a seleção." };
          const reasons = { NOT_SELECTED_PROPOSAL: "A proposta não veio de uma seleção.",
            ORIGINAL_INPUTS_UNAVAILABLE: "As premissas originais não estão disponíveis.",
            RECALCULATION_REJECTED: "O cenário foi rejeitado no recálculo." };
          diagnostic.replaceChildren(element("p", `${activityDate(report.checkedAt)} · ${labels[report.status]}`));
          if (report.reason) diagnostic.append(element("p", report.recalculationError?.message ?? reasons[report.reason]));
          if (report.recalculated) {
            const outcome = report.recalculated.selectedId ?? (report.recalculated.bestIds.length
              ? `Empate entre ${report.recalculated.bestIds.join(", ")}` : "Nenhum cenário viável");
            diagnostic.append(element("p", `Vencedor registrado: ${report.recorded.selectedId}. Resultado atual: ${outcome}.`));
            const suggestions = report.recalculated.suggestions;
            const diff = report.suggestionDiff;
            if (diff) diagnostic.append(renderReplenishmentDiff(diff, { element, makeTable }));
            if (!proposal.replacementProposalId && proposal.status !== "REJECTED" && actor.role === "manufacturing_planner"
              && report.status === "CHANGED" && report.recalculated.selectedId && suggestions?.length) {
              diagnostic.append(button("Preparar proposta substituta", () => openOperationalForm("Preparar proposta substituta",
                `${base}/${encodeURIComponent(proposal.id)}/replacement`, [
                  { name: "reference", label: "Referência da nova proposta", options: { maxLength: 100 } },
                  { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
                ], "O cenário será recalculado. A nova proposta seguirá para revisão e a proposta de origem ficará no histórico.")));
            }
          }
          diagnostic.append(button("Baixar conferência em JSON", () => downloadJson(element, report, "conferencia-individual-reposicao.json")));
        } catch (error) { diagnostic.textContent = error.message; }
        finally { check.disabled = differenceStatus.disabled = false; }
      });
      evidence.append(filter, check, diagnostic);
    }
    const controls = element("div", undefined, "filter");
    if (!proposal.replacementProposalId && proposal.plan.selection?.replay && proposal.status !== "REJECTED") {
      const choice = field("proposalSelection", `Conferir ${proposal.reference} em lote`, { type: "checkbox", optional: true });
      const input = choice.querySelector("input");
      input.addEventListener("change", () => {
        if (input.checked && selectedForReview.size === 5) {
          input.checked = false;
          batchResult.textContent = "Selecione até cinco propostas.";
          return;
        }
        if (input.checked) selectedForReview.add(proposal.id);
        else selectedForReview.delete(proposal.id);
        if (!submit.disabled) checkBatch.disabled = !selectedForReview.size;
      });
      controls.append(choice);
    }
    if (actor.role === "manufacturing_manager" && proposal.status === "PENDING") {
      for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) {
        if (decision === "approve" && proposal.replacementProposalId) continue;
        controls.append(button(label,
          () => openOperationalForm(`${label} proposta ${proposal.reference}`, `${base}/${encodeURIComponent(proposal.id)}/review`,
            [{ name: "reason", label: "Justificativa" }],
            decision === "approve" && proposal.plan.selection?.replay ? "A aprovação exige que o vencedor e as sugestões permaneçam iguais no recálculo." : "",
            { decision })));
      }
    }
    const situation = proposal.replacementProposalId ? `Substituída · ${status[proposal.status]}` : status[proposal.status];
    return [proposal.reference, proposal.plan.asOf, situation, evidence, proposal.reviewReason ?? "—", controls];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar propostas", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação da proposta", { optional: true, choices: [["", "Todas"], ...Object.entries(status)] }),
    field("replacement", "Reapresentação", { optional: true, choices: [["", "Todas"], ["CURRENT", "Sem substituta"],
      ["REPLACED", "Substituídas"]] }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 100 }),
    field("sku", "SKU sugerido", { optional: true, maxLength: 120 }),
    field("suggestionAction", "Ação da sugestão", { choices: [["ALL", "Todas"], ...Object.entries(suggestionActions)] }),
    field("suggestionSchedule", "Prazo na data-base", { optional: true, choices: [["", "Todos"], ...Object.entries(suggestionSchedules)] }),
    field("createdFrom", "Data inicial do registro (UTC)", { optional: true, type: "date" }),
    field("createdTo", "Data final do registro (UTC)", { optional: true, type: "date" }),
    field("reviewedFrom", "Data inicial do parecer (UTC)", { optional: true, type: "date" }),
    field("reviewedTo", "Data final do parecer (UTC)", { optional: true, type: "date" }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const output = element("div");
  const pageSize = "50";
  function show({ proposals, nextCursor, total, suggestionSummary }, params = new URLSearchParams({ limit: pageSize })) {
    selectedForReview.clear();
    checkBatch.disabled = true;
    batchResult.replaceChildren();
    output.replaceChildren(proposals.length
      ? makeTable(["Referência", "Data de referência", "Situação", "Sugestões", "Parecer", "Ações"], proposals.map(proposalRow))
      : element("p", "Nenhuma proposta neste recorte da filial."));
    notice.textContent = `${proposals.length} de ${total} proposta(s) no recorte.`;
    if (suggestionSummary?.length) output.prepend(makeTable(["Ação", "Prazo na data-base", "Sugestões no recorte", "Propostas no recorte"],
      suggestionSummary.map(row => [suggestionActions[row.action] ?? row.action ?? "—", suggestionSchedules[row.schedule], row.suggestionCount, row.proposalCount])));
    const navigation = element("div", undefined, "filter");
    const download = element("a", "Baixar página de propostas em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    navigation.append(download);
    if (params.has("cursor")) navigation.append(button("Primeira página", () => {
      const selection = new URLSearchParams(params);
      selection.delete("cursor");
      void loadPage(selection);
    }));
    if (nextCursor) navigation.append(button("Próxima página", () => {
      const selection = new URLSearchParams(params);
      selection.set("cursor", nextCursor);
      void loadPage(selection);
    }));
    if (proposals.some(row => !row.replacementProposalId && row.plan.selection?.replay && row.status !== "REJECTED")) {
      output.prepend(checkBatch, batchResult);
    }
    output.append(navigation);
  }
  async function loadPage(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = "Consultando propostas…";
    try {
      const result = await api(`${base}?${params}`);
      show(result, params);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", pageSize);
    void loadPage(params);
  });
  show(registry);
  section.append(filters, notice, output);
  return section;
}

function renderReplacementComparison(path, { api, element, field, makeTable, activityDate }) {
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar propostas registradas", "secondary");
  submit.type = "submit";
  form.append(field("differenceStatus", "Tipo de diferença", { choices: [["", "Todas"], ...Object.entries(replenishmentDiffLabels)], optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Comparar original e substituta"), form, output);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Comparando propostas…";
    const differenceStatus = new FormData(form).get("differenceStatus");
    const query = differenceStatus ? `?${new URLSearchParams({ differenceStatus })}` : "";
    try {
      const report = await api(path + query);
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.replaceChildren(element("p", `${activityDate(report.comparedAt)} · ${report.original.reference} → ${report.replacement.reference}`),
        renderReplenishmentDiff(report.suggestionDiff, { element, makeTable }), download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

export function renderReplenishmentPurchaseProposals(container, registry, context) {
  const { api, element, field, button, makeTable, purchaseNumber } = context;
  const path = "/api/planning/proposals/purchases";
  const details = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar sugestões", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU sugerido", { optional: true, maxLength: 120 }),
    field("conversionStatus", "Situação da sugestão", { optional: true,
      choices: [["", "Todas"], ["PENDING", "Aguardando conversão"], ["CONVERTED", "Convertida"]] }),
    field("dueFrom", "Necessidade a partir de", { type: "date", optional: true }),
    field("dueTo", "Necessidade até", { type: "date", optional: true }),
    field("convertedFrom", "Conversão a partir de (UTC)", { type: "date", optional: true }),
    field("convertedTo", "Conversão até (UTC)", { type: "date", optional: true }),
    field("asOf", "Data de corte (UTC)", { type: "date", optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  function show({ proposals, total, nextCursor, filters }) {
    const rows = proposals.flatMap(proposal => proposal.lines.map(line => {
      const conversion = proposal.purchaseConversions.find(item => item.lineNumber === line.lineNumber);
      const control = conversion ? `Compra ${purchaseNumber({ id: conversion.purchaseId })}` :
        filters?.asOf ? "Pendente no corte" : renderReplenishmentPurchasePreview(proposal.id, line, context);
      const convertedDate = conversion ? new Date(conversion.createdAt).toISOString().slice(0, 10) : "—";
      return [proposal.reference, line.sku, line.quantity, line.dueDate, line.releaseDate, convertedDate, control];
    }));
    output.replaceChildren(rows.length ? makeTable(["Proposta", "SKU", "Quantidade", "Necessário em", "Liberar em", "Conversão (UTC)", "Compra"], rows)
      : element("p", "Nenhuma sugestão de compra neste recorte."));
    if (total !== undefined) output.prepend(element("p", `${total} proposta(s) com sugestões de compra neste recorte.`));
    if (filters?.asOf) output.prepend(element("p", `Situação ao fim de ${filters.asOf} em UTC.`));
    const download = element("a", "Baixar sugestões de compra em JSON", "secondary");
    const params = new URLSearchParams(filters);
    download.href = `${path}/export${params.size ? `?${params}` : ""}`;
    output.append(download);
    if (params.has("cursor")) output.append(button("Primeira página de sugestões", () => {
      params.delete("cursor");
      void load(params);
    }));
    if (nextCursor) output.append(button("Próximas propostas", () => {
      params.set("cursor", nextCursor);
      void load(params);
    }));
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando sugestões…";
    try { show(await api(`${path}?${params}`)); }
    catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    void load(params);
  });
  show(registry);
  details.append(element("summary", "Sugestões de compra aprovadas"), form, output);
  container.replaceChildren(details);
}

function renderReplenishmentPurchasePreview(proposalId, line, context) {
  const { api, element, field, button, makeTable, openOperationalForm, partnerPicker, asMinor, accountingMoney } = context;
  const path = `/api/planning/proposals/${encodeURIComponent(proposalId)}/purchases`;
  const details = element("details");
  const form = element("form", undefined, "filter");
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir requisição", "secondary");
  submit.type = "submit";
  details.append(element("summary", "Preparar requisição"), form, result);
  details.addEventListener("toggle", () => {
    if (!details.open || form.children.length) return;
    form.append(partnerPicker("supplierId", false, null, "supplier"),
      field("unitPrice", "Preço unitário (R$)", { inputMode: "decimal" }),
      field("reason", "Justificativa", { maxLength: 400 }), submit);
  });
  let revision = 0;
  form.addEventListener("input", () => {
    revision++;
    result.replaceChildren();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = "Conferindo requisição…";
    const currentRevision = revision;
    try {
      const values = new FormData(form);
      const payload = { lineNumber: line.lineNumber, supplierId: values.get("supplierId"),
        unitPriceMinor: asMinor(values.get("unitPrice")), reason: values.get("reason").trim() };
      const report = await api(`${path}/preview`, payload);
      if (currentRevision !== revision) return;
      if (report.blocker) result.replaceChildren(element("p", report.blocker.message));
      if (report.draft) {
        const { draft } = report;
        result.replaceChildren(element("p", `${draft.supplier} · Total ${accountingMoney(draft.totalMinor, draft.currency)}`),
          makeTable(["SKU", "Quantidade", "Preço unitário", "Subtotal"], draft.items.map(item => [
            item.sku, item.quantity, accountingMoney(item.unitPriceMinor, draft.currency), accountingMoney(item.totalMinor, draft.currency),
          ])));
        if (report.ready) result.append(button("Criar rascunho", () => {
          if (new FormData(form).get("supplierId") !== payload.supplierId) {
            result.textContent = "Confira a requisição novamente com o fornecedor selecionado.";
            return;
          }
          openOperationalForm(`Criar rascunho para ${line.sku}`, path, [],
            "A requisição será conferida novamente e seguirá para aprovação.", payload);
        }));
      }
    } catch (error) { if (currentRevision === revision) result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return details;
}

export function renderStockMovements({ api, element, field, button, makeTable, activityDate }) {
  const path = "/api/stock/movements";
  const sourceLabels = { purchase: "Compra", sales: "Venda", production_order: "Conclusão de produção", production_report: "Apontamento de produção",
    production_loss: "Perda de produção", production_loss_reversal: "Estorno de perda", production_lot_issue: "Baixa por lote",
    production_output_reversal: "Estorno da produção do lote",
    opening_stock: "Saldo inicial", inventory_count: "Contagem", transfer: "Transferência entre filiais", custody_lot_issue: "Baixa de lote transferido",
    custody_lot_issue_reversal: "Estorno de baixa de lote transferido",
    stock_serial_issue: "Saída por número de série", stock_serial_return: "Retorno por número de série",
    maintenance_part_reserve: "Reserva de peça", maintenance_part_consume: "Consumo de peça", maintenance_part_release: "Liberação de peça",
    maintenance_part_reversal: "Estorno de consumo de peça",
    maintenance_order_close: "Encerramento da manutenção" };
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const submit = element("button", "Consultar movimentos", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU"), field("from", "Data inicial", { type: "date", value: `${today.slice(0, 7)}-01` }),
    field("to", "Data final", { type: "date", value: today }),
    field("sourceType", "Origem", { optional: true, choices: [["", "Todas"], ...Object.entries(sourceLabels)] }),
    field("effect", "Efeito do movimento", { optional: true, choices: [["", "Todos"], ["ON_HAND_ONLY", "Só altera o físico"],
      ["RESERVED_ONLY", "Só altera a reserva"], ["BOTH", "Altera físico e reserva"], ["NONE", "Sem alteração"]] }),
    field("availableDirection", "Variação do disponível", { optional: true, choices: [["", "Todas"], ["INCREASE", "Aumenta"],
      ["DECREASE", "Reduz"], ["UNCHANGED", "Sem variação"]] }),
    field("sourceId", "UUID da referência", { optional: true, maxLength: 36 }), submit);
  const summary = element("div");
  const output = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  let filters;
  let cursor;
  const more = button("Carregar mais movimentos", () => load(true));
  more.hidden = true;
  async function load(append) {
    submit.disabled = more.disabled = true;
    try {
      const params = new URLSearchParams(filters);
      params.set("checkPosition", "1");
      params.set("checkPeriod", "1");
      params.set("grossFlows", "1");
      if (append) params.set("cursor", cursor);
      const registry = await api(`${path}?${params}`);
      const totals = registry.summary;
      summary.replaceChildren();
      const position = registry.positionCheck;
      if (position.status === "NO_POSITION") {
        summary.append(element("p", "Nenhuma posição de estoque registrada para este SKU na filial."));
      } else {
        const labels = { MATCHED: "Saldo atual confere com os movimentos", DIVERGENT: "Saldo atual diverge dos movimentos" };
        summary.append(element("h4", labels[position.status]), makeTable(["Base", "Físico", "Reservado", "Físico menos reservado"], [
          ["Posição atual", position.recorded], ["Movimentos da filial", position.ledger], ["Diferença", position.difference],
        ].map(([label, row]) => [label, row.onHand, row.reserved, row.available])));
      }
      const period = registry.periodBalances;
      summary.append(element("h4", "Saldos pelos movimentos do período inteiro"),
        makeTable(["Momento", "Físico", "Reservado", "Físico menos reservado"], [
          ["Abertura", period.opening], ["Variação do período", period.movement], ["Fechamento", period.closing],
        ].map(([label, row]) => [label, row.onHand, row.reserved, row.available])));
      if (totals.bySource.length) {
        const gross = registry.grossFlows;
        summary.append(element("h4", "Aumentos e reduções do recorte"),
          makeTable(["Saldo", "Aumentos", "Reduções"], [
            ["Físico", gross.onHand], ["Reservado", gross.reserved], ["Físico menos reservado", gross.available],
          ].map(([label, row]) => [label, row.increase, row.decrease])));
        const values = row => [row.count, row.onHandDelta, row.reservedDelta, row.availableDelta];
        const grouped = totals.bySource.map(row => [sourceLabels[row.sourceType] ?? row.sourceType, ...values(row)]);
        summary.append(element("h4", "Variações do recorte por origem"),
          makeTable(["Origem", "Movimentos", "Variação física", "Variação reservada", "Variação do disponível"],
            [...grouped, ["Total", ...values(totals)]]));
      }
      const rows = registry.movements.map(movement => [
        activityDate(movement.occurredAt), sourceLabels[movement.sourceType] ?? movement.sourceType, movement.sourceId,
        movement.onHandDelta, movement.reservedDelta, movement.onHandAfter, movement.reservedAfter, movement.availableAfter,
      ]);
      const table = rows.length ? makeTable(["Data", "Origem", "Referência", "Variação física", "Variação reservada", "Saldo físico", "Reservado", "Físico menos reservado"], rows)
        : element("p", "Nenhum movimento neste recorte.");
      const download = element("a", "Baixar página em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      download.download = "historico-movimentos-estoque.json";
      const page = element("div");
      page.append(table, download);
      if (append) output.append(page);
      else output.replaceChildren(page);
      status.textContent = `Filtro de datas no fuso ${registry.timeZone}.`;
      cursor = registry.nextCursor;
      more.hidden = !cursor;
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = more.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    filters = new URLSearchParams();
    for (const [key, value] of new FormData(form)) {
      if (value.trim()) filters.set(key, value.trim());
    }
    more.hidden = true;
    void load(false);
  });
  section.append(element("h3", "Histórico de movimentos"), form, status, summary, output, more);
  return section;
}

export function renderMaintenanceAssetLinks(registry, operationalAssets, eligible, { actor, api, element, field, button, makeTable, openOperationalForm }) {
  const path = "/api/maintenance/asset-links";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  const download = element("a", "Baixar vínculos e solicitações em JSON", "secondary");
  download.href = `${path}/export`;
  download.download = "vinculos-patrimoniais-manutencao.json";
  header.append(element("h3", "Vínculos com patrimônio"), download);
  const planner = actor.role === "maintenance_planner";
  const manager = actor.role === "asset_manager";
  const reason = { name: "reason", label: "Justificativa" };
  const pending = new Set(registry.requests.filter(request => request.status === "PENDING").map(request => request.assetCode));
  const available = operationalAssets.filter(asset => !pending.has(asset.code) && !registry.links.some(link => link.assetCode === asset.code));
  if (planner && available.length && eligible.assets.length) header.append(button("Solicitar vínculo",
    () => openOperationalForm("Vincular ativo operacional ao patrimônio", path, [
      { name: "assetCode", label: "Ativo operacional", options: { choices: available.map(asset => [asset.code, `${asset.code} · ${asset.name}`]) } },
      { name: "fixedAssetId", label: "Bem patrimonial", options: { choices: eligible.assets.map(asset => [asset.id, `${asset.assetTag} · ${asset.name}`]) } },
      reason,
    ], "", { action: "link" })));
  const patrimonyStatus = { ACTIVE: "Ativo", DRAFT: "Em preparação", DISPOSED: "Baixado" };
  const linkRow = link => [
    link.assetCode, link.assetTag, link.assetName, patrimonyStatus[link.fixedAssetStatus] ?? link.fixedAssetStatus,
    planner && !pending.has(link.assetCode) ? button("Solicitar desvínculo", () => openOperationalForm("Desvincular ativo operacional", path,
      [reason], "", { action: "detach", assetCode: link.assetCode, fixedAssetId: link.fixedAssetId })) : "—",
  ];
  const statuses = { PENDING: "Pendente", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const requestRow = request => {
    const controls = element("div", undefined, "filter");
    if (manager && request.status === "PENDING") {
      for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) controls.append(button(label,
        () => openOperationalForm(`${label} solicitação de vínculo`, `${path}/${encodeURIComponent(request.id)}/review`, [reason], "", { decision })));
    }
    return [request.assetCode, request.assetTag, request.action === "link" ? "Vincular" : "Desvincular", statuses[request.status],
      request.reason, request.reviewReason ?? "—", controls];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar vínculos", "secondary");
  submit.type = "submit";
  form.append(field("assetCode", "Código do ativo operacional", { optional: true, maxLength: 60 }),
    field("status", "Situação da solicitação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const result = element("div");
  function show({ links, requests, truncated }, query = "") {
    result.replaceChildren(links.length
      ? makeTable(["Ativo operacional", "Plaqueta", "Bem patrimonial", "Situação patrimonial", "Ações"], links.map(linkRow))
      : element("p", "Nenhum vínculo vigente neste recorte."),
    element("h4", "Solicitações de vínculo"), requests.length
      ? makeTable(["Ativo operacional", "Plaqueta", "Ação", "Situação", "Motivo", "Parecer", "Ações"], requests.map(requestRow))
      : element("p", "Nenhuma solicitação de vínculo neste recorte."));
    if (truncated) result.append(element("p", "Exibindo até 100 registros por lista."));
    download.href = `${path}/export${query}`;
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const status = data.get("status");
    const assetCode = data.get("assetCode").trim().toUpperCase();
    const params = new URLSearchParams();
    if (assetCode) params.set("assetCode", assetCode);
    if (status) params.set("status", status);
    const query = params.size ? `?${params}` : "";
    submit.disabled = true;
    notice.textContent = "Consultando vínculos…";
    try {
      show(await api(`${path}${query}`), query);
      notice.textContent = "";
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  show(registry);
  section.append(header, form, notice, result);
  if (eligible.truncated) section.append(element("p", "Exibindo um recorte dos bens elegíveis para vínculo."));
  return section;
}

export function renderMaintenancePlans(registry, assets, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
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
          makeTable(["Ação", "Data", "Vencimento", "Responsável", "Ordem gerada", "Registro"], detail.history.map(event => [
            labels[event.action] ?? event.action, activityDate(event.occurredAt), event.dueOn ?? "—", event.actorId, event.orderId ?? "—", event.reason ?? "—",
          ])));
        if (detail.historyTruncated) history.append(element("p", "Exibindo os 100 eventos mais recentes."));
      } catch (error) { history.textContent = error.message; }
    });
  }
  function render(plans) {
    const rows = plans.map(plan => {
      const controls = element("div", undefined, "filter");
      const dossier = element("a", "Baixar dossiê do plano em JSON", "secondary");
      dossier.href = `${base}/${encodeURIComponent(plan.id)}/export`;
      controls.append(historyButton(plan), dossier);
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
      : element("p", "Nenhum plano neste recorte da filial.");
  }
  function appendPage(plans, query = "") {
    const download = element("a", "Baixar esta página de planos em JSON", "secondary");
    download.href = `${base}/export${query}`;
    output.append(render(plans), download);
  }
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar planos", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação do plano", { optional: true, choices: [["", "Todas"], ["ACTIVE", "Ativo"], ["PAUSED", "Pausado"]] }),
    field("assetCode", "Código exato do ativo", { optional: true, maxLength: 60 }),
    field("dueFrom", "Vencimento a partir de", { optional: true, type: "date" }),
    field("dueTo", "Vencimento até", { optional: true, type: "date" }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  let filters = new URLSearchParams();
  let cursor = registry.nextCursor;
  async function load(selection, nextCursor = null) {
    if (submit.disabled) return;
    submit.disabled = more.disabled = true;
    const params = new URLSearchParams(selection);
    if (nextCursor) params.set("cursor", nextCursor);
    const query = params.size ? `?${params}` : "";
    notice.textContent = "Consultando planos…";
    try {
      const page = await api(`${base}${query}`);
      if (!nextCursor) {
        output.replaceChildren();
        history.replaceChildren();
      }
      appendPage(page.plans, query);
      filters = selection;
      cursor = page.nextCursor;
      more.hidden = !cursor;
      notice.textContent = "";
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = more.disabled = false; }
  }
  const more = button("Carregar mais planos", () => load(filters, cursor));
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(params);
  });
  more.hidden = !cursor;
  appendPage(registry.plans);
  section.append(header, form, notice, output, more, history);
  return section;
}

export function renderMaintenanceParts(order, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = `/api/maintenance/orders/${encodeURIComponent(order.id)}/parts`;
  const reversalPath = `/api/maintenance/orders/${encodeURIComponent(order.id)}/part-reversals`;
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
  const labels = { RESERVED: "Reservada", CONSUMED: "Consumida", RELEASED: "Liberada" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar peças", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da peça", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }), submit);
  details.append(form, output);
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const status = new FormData(form).get("status");
    const query = status ? `?${new URLSearchParams({ status })}` : "";
    output.textContent = "Carregando peças…";
    try {
      const [{ parts, truncated }, reversalRegistry] = await Promise.all([api(path + query), api(reversalPath)]);
      const rows = parts.map(part => {
        const action = part.status !== "RESERVED" || !open ? null : planner ? "release" : order.status === "IN_PROGRESS" ? "consume" : null;
        const label = action === "release" ? "Liberar" : "Consumir";
        const controls = element("div", undefined, "filter");
        if (action) controls.append(button(label, () => openOperationalForm(`${label} peça ${part.sku}`,
          `${path}/${encodeURIComponent(part.id)}/actions/${action}`, [{ name: "reason", label: "Justificativa" }])));
        const requests = reversalRegistry.reversals.filter(row => row.partId === part.id);
        const available = Number(part.quantity) - requests.filter(row => row.status === "APPROVED").reduce((sum, row) => sum + Number(row.quantity), 0);
        if (planner && part.status === "CONSUMED" && available > 0 && !requests.some(row => row.status === "PENDING")) controls.append(button(
          "Solicitar estorno", () => openOperationalForm(`Solicitar estorno de ${part.sku}`, `${reversalPath}/${encodeURIComponent(part.id)}`, [
            { name: "quantity", label: "Quantidade devolvida", options: { type: "number", min: 1, max: available, value: available } },
            { name: "evidenceReference", label: "Referência da conferência física", options: { maxLength: 160 } },
            { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
          ], "A aprovação repõe a quantidade conferida no estoque da filial."),
        ));
        return [part.sku, part.quantity, labels[part.status], activityDate(part.reservedAt), part.reserveReason, part.decisionReason ?? "—", controls];
      });
      output.replaceChildren(rows.length ? makeTable(["SKU", "Quantidade", "Situação", "Reserva", "Justificativa", "Decisão", "Ações"], rows)
        : element("p", "Nenhuma peça neste recorte da ordem."));
      if (truncated) output.append(element("p", "Exibindo até 100 peças deste recorte."));
      if (reversalRegistry.reversals.length) output.append(element("h4", "Estornos de consumo"),
        maintenanceReversalTable(reversalRegistry.reversals, { actor, element, button, makeTable, openOperationalForm, activityDate }));
      if (reversalRegistry.truncated) output.append(element("p", "Exibindo as solicitações de estorno mais recentes."));
      const download = element("a", "Baixar histórico de peças em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.append(download);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  return details;
}

export function renderMaintenanceReversalQueue({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/maintenance/part-reversals";
  const details = element("details", undefined, "accounting-section");
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar estornos", "secondary");
  submit.type = "submit";
  filters.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(maintenanceReversalStates)] }),
    field("orderId", "UUID da ordem", { optional: true, maxLength: 36 }),
    field("sku", "SKU da peça", { optional: true, maxLength: 120 }),
    field("asOf", "Data de corte (UTC)", { type: "date", optional: true }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Revisão de estornos de manutenção"), filters, output);
  function selection() {
    const query = new URLSearchParams({ limit: "50" });
    for (const [key, value] of new FormData(filters)) {
      if (value.trim()) query.set(key, value.trim());
    }
    return query;
  }
  async function load(selected = selection(), cursor) {
    if (submit.disabled) return;
    const query = new URLSearchParams(selected);
    if (cursor) query.set("cursor", cursor);
    submit.disabled = true;
    output.textContent = "Consultando estornos…";
    try {
      const { reversals, total, nextCursor } = await api(`${path}?${query}`);
      const asOf = query.get("asOf");
      output.replaceChildren(reversals.length ? maintenanceReversalTable(reversals, { actor, element, button, makeTable, openOperationalForm, activityDate,
        readOnly: Boolean(asOf) })
        : element("p", "Nenhuma solicitação de estorno nesta consulta."));
      if (asOf) output.prepend(element("p", `Situação ao fim de ${asOf} em UTC.`));
      output.append(element("p", `${total} solicitações de estorno no recorte.`));
      const download = element("a", "Baixar estornos de peças em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      output.append(download);
      if (cursor) output.append(button("Primeira página", () => void load(selected)));
      if (nextCursor) output.append(button("Próxima página", () => void load(selected, nextCursor)));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  filters.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  return details;
}

const maintenanceReversalStates = { PENDING: "Em revisão", APPROVED: "Estornado", REJECTED: "Rejeitado" };

function maintenanceReversalTable(reversals, { actor, element, button, makeTable, openOperationalForm, activityDate, readOnly }) {
  return makeTable(["Ordem", "SKU", "Quantidade", "Evidência", "Solicitada em", "Situação", "Parecer", "Ações"], reversals.map(row => {
    const actions = element("div", undefined, "filter");
    if (!readOnly && actor.role === "controller" && row.status === "PENDING" && row.createdBy !== actor.id) {
      const path = `/api/maintenance/orders/${encodeURIComponent(row.orderId)}/part-reversals/${encodeURIComponent(row.id)}/review`;
      for (const [decision, title] of [["approve", "Aprovar estorno"], ["reject", "Rejeitar estorno"]]) actions.append(button(title,
        () => openOperationalForm(title, path, [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }], "", { decision })));
    }
    return [row.orderId.slice(0, 8).toUpperCase(), row.sku, row.quantity, row.evidenceReference, activityDate(row.createdAt), maintenanceReversalStates[row.status],
      row.reviewReason ?? row.reason, actions];
  }));
}

export function renderQualitySpecifications(registry, { actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = "/api/quality/specifications";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Especificações de qualidade"));
  const create = button("Criar revisão", () => openOperationalForm("Criar especificação", base, [
    { name: "sku", label: "SKU cadastrado" },
    { name: "minSampleQuantity", label: "Amostra mínima", options: { type: "number", min: 1 } },
    { name: "maxDefectiveQuantity", label: "Máximo de unidades com defeito", options: { type: "number", min: 0 } },
    { name: "reason", label: "Justificativa" },
  ]));
  if (actor.role === "quality_inspector") header.append(create);
  const labels = { DRAFT: "Rascunho", ACTIVE: "Ativa", RETIRED: "Retirada" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar revisões", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU completo", { optional: true, maxLength: 80 }),
    field("status", "Situação da revisão", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("revision", "Número exato da revisão", { optional: true, type: "number", min: 1, max: 2147483647, step: 1 }),
    field("asOf", "Data de corte (UTC)", { optional: true, type: "date" }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const result = element("div");
  const eventRows = revision => [
    ["Criação", revision.createdBy, revision.createdAt, revision.creationReason],
    ...(revision.activatedAt ? [["Ativação", revision.activatedBy, revision.activatedAt, revision.activationReason]] : []),
    ...(revision.retiredAt ? [["Retirada", revision.retiredBy, revision.retiredAt, revision.retirementReason]] : []),
  ];
  const eventsTable = revision => makeTable(["Evento", "Responsável", "Data", "Justificativa"], eventRows(revision));
  const renderRow = specification => {
    const controls = element("div", undefined, "filter");
    const dossierPath = `${base}/${encodeURIComponent(specification.id)}/dossier`;
    const dossier = element("details");
    const evidence = element("div");
    evidence.setAttribute("aria-live", "polite");
    dossier.append(element("summary", "Ver dossiê da revisão"), evidence);
    dossier.addEventListener("toggle", async () => {
      if (!dossier.open || dossier.dataset.loaded || dossier.dataset.loading) return;
      dossier.dataset.loading = "true";
      evidence.textContent = "Consultando revisão…";
      try {
        const { specification: current, previousRevision, variation, usage } = await api(dossierPath);
        const download = element("a", "Baixar dossiê da revisão em JSON", "secondary");
        download.href = `${dossierPath}?download=1`;
        evidence.replaceChildren(eventsTable(current),
          previousRevision ? makeTable(["Critério", `Revisão ${previousRevision.revision}`, `Revisão ${current.revision}`, "Diferença"], [
            ["Amostra mínima", previousRevision.minSampleQuantity, current.minSampleQuantity, variation.minSampleQuantity],
            ["Limite de defeituosas", previousRevision.maxDefectiveQuantity, current.maxDefectiveQuantity, variation.maxDefectiveQuantity],
          ]) : element("p", "Primeira revisão registrada para o SKU."),
          element("p", `${usage.inspectionCount} inspeções e ${usage.failureCount} reprovações. ${usage.inspectedQuantity} unidades inspecionadas e ${usage.defectiveQuantity} com defeito.`), download);
        dossier.dataset.loaded = "true";
      } catch (error) { evidence.textContent = error.message; }
      finally { delete dossier.dataset.loading; }
    });
    controls.append(dossier);
    if (actor.role === "quality_manager" && ["DRAFT", "ACTIVE"].includes(specification.status)) {
      const [action, label] = specification.status === "DRAFT" ? ["activate", "Ativar revisão"] : ["retire", "Retirar revisão"];
      controls.append(button(label, () => openOperationalForm(label, `${base}/${encodeURIComponent(specification.id)}/actions/${action}`,
        [{ name: "reason", label: "Justificativa" }])));
    }
    return [specification.sku, specification.revision, labels[specification.status], specification.minSampleQuantity,
      specification.maxDefectiveQuantity, controls];
  };
  function show(page, filters = new URLSearchParams({ summary: "1" })) {
    const asOf = filters.get("asOf");
    create.hidden = Boolean(asOf);
    const navigation = element("div", undefined, "filter");
    const download = element("a", "Baixar página de especificações em JSON", "secondary");
    download.href = `${base}/export?${filters}`;
    navigation.append(download);
    if (filters.has("cursor")) {
      const first = new URLSearchParams(filters);
      first.delete("cursor");
      navigation.append(button("Primeira página", () => load(first)));
    }
    if (page.nextCursor) {
      const next = new URLSearchParams(filters);
      next.set("cursor", page.nextCursor);
      navigation.append(button("Próximas revisões", () => load(next)));
    }
    const rows = asOf ? page.specifications.map(specification => {
      const events = element("details");
      events.append(element("summary", "Ver eventos até o corte"), eventsTable(specification));
      return [specification.sku, specification.revision, labels[specification.status], specification.minSampleQuantity,
        specification.maxDefectiveQuantity, events];
    }) : page.specifications.map(renderRow);
    const { summary } = page;
    const counts = element("p", `${summary.total} revisões · ${summary.draft} em rascunho · ${summary.active} ativas · ${summary.retired} retiradas`);
    result.replaceChildren(...(asOf ? [element("p", `Situação ao fim de ${asOf} (UTC)`)] : []), counts, rows.length
      ? makeTable(["Produto", "Revisão", "Situação", "Amostra mínima", "Limite de defeituosas", asOf ? "Histórico" : "Ações"], rows)
      : element("p", "Nenhuma especificação neste recorte."), navigation);
  }
  async function load(filters) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = "Consultando revisões…";
    try {
      show(await api(`${base}?${filters}`), filters);
      notice.textContent = "";
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const filters = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (filters.has("sku")) filters.set("sku", filters.get("sku").toUpperCase());
    filters.set("summary", "1");
    void load(filters);
  });
  show(registry);
  section.append(header, form, notice, result);
  return section;
}

export function renderManufacturingRoutings(routings, { actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = "/api/manufacturing/routings";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Roteiros de fabricação"));
  const create = actor.role === "manufacturing_planner" ? button("Criar roteiro", () => openOperationalForm("Criar revisão de roteiro", base, [
    { name: "sku", label: "SKU cadastrado" },
    { name: "steps", label: "Etapas em JSON", jsonArray: true, options: { multiline: true, maxLength: 12000,
      placeholder: '[{"description":"Preparar a linha","durationMinutes":30}]' } },
  ], "Informe a descrição e a duração em minutos de cada etapa. A sequência segue a ordem da lista.")) : null;
  if (create) header.append(create);
  const statuses = { DRAFT: "Rascunho", ACTIVE: "Ativa", RETIRED: "Retirada" };
  const renderRow = (routing, historical) => {
    const details = element("details");
    details.append(element("summary", `${routing.steps.length} etapa(s)`), makeTable(["Sequência", "Descrição", "Minutos"],
      routing.steps.map(step => [step.sequence, step.description, step.durationMinutes])));
    let control = "—";
    if (!historical && actor.role === "manufacturing_manager" && ["DRAFT", "ACTIVE"].includes(routing.status)) {
      const [action, label] = routing.status === "DRAFT" ? ["activate", "Ativar roteiro"] : ["retire", "Retirar roteiro"];
      control = button(label, () => openOperationalForm(label, `${base}/${encodeURIComponent(routing.id)}/actions/${action}`,
        [{ name: "reason", label: "Justificativa" }]));
    }
    return [routing.sku, routing.revision, statuses[routing.status], details, ...(historical ? [] : [control])];
  };
  const filters = element("form", undefined, "filter");
  const submit = element("button", "Consultar roteiros", "secondary");
  submit.type = "submit";
  filters.append(field("sku", "SKU para consulta", { optional: true, maxLength: 80 }),
    field("status", "Situação do roteiro", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  function show(results, params = new URLSearchParams()) {
    const asOf = params.get("asOf");
    if (create) create.hidden = Boolean(asOf);
    const table = results.length
      ? makeTable(["Produto", "Revisão", "Situação", "Etapas", ...(asOf ? [] : ["Ação"])], results.map(row => renderRow(row, Boolean(asOf))))
      : element("p", "Nenhum roteiro neste recorte.");
    const download = element("a", "Baixar roteiros em JSON", "secondary");
    download.href = params.size ? `${base}/export?${params}` : `${base}/export`;
    output.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []), table, download);
    status.textContent = results.length === 100 ? "Exibindo até 100 revisões." : "";
  }
  filters.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    if (params.has("sku")) params.set("sku", params.get("sku").toUpperCase());
    submit.disabled = true;
    status.textContent = "Consultando roteiros…";
    try {
      const result = await api(params.size ? `${base}?${params}` : base);
      show(result.routings, params);
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  show(routings);
  section.append(header, filters, status, output);
  return section;
}

export function renderRouteExecution(order, { api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `/api/production/orders/${encodeURIComponent(order.id)}/route-execution`;
  const details = element("details");
  details.append(element("summary", `Revisão ${order.routing.revision}`));
  const stageLabels = { NOT_STARTED: "Sem início", IN_PROGRESS: "Em execução", FINISHED: "Encerrada" };
  const blockers = { ROUTE_EXECUTION_ACCESS_DENIED: "A ação exige o perfil de operador.",
    ROUTE_EXECUTION_ORDER_NOT_RELEASED: "A ordem precisa estar liberada.",
    PRODUCTION_SEGREGATION: "A ação exige um operador diferente de quem criou ou liberou a ordem.",
    ROUTE_STEP_PREDECESSOR_PENDING: "A etapa anterior precisa estar encerrada." };
  function controlsFor(step) {
    const controls = element("div");
    if (step.actions.recordTime.allowed) controls.append(button("Registrar tempo", () =>
      openOperationalForm(`Registrar tempo da etapa ${step.sequence}`, path, [
        { name: "actualMinutes", label: "Minutos realizados", options: { type: "number", min: 1, max: 10080 } },
        { name: "reference", label: "Referência do apontamento", options: { maxLength: 100 } },
        { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
      ], "", { stepSequence: step.sequence })));
    else controls.append(element("p", blockers[step.actions.recordTime.blocker]));
    if (step.lifecycleStatus === "FINISHED") return controls;
    const action = step.lifecycleStatus === "NOT_STARTED" ? "start" : "finish";
    const title = action === "start" ? "Iniciar etapa" : "Encerrar etapa";
    if (step.actions[action].allowed) controls.append(button(title, () => openOperationalForm(`${title} ${step.sequence}`,
      `${path}/steps/${step.sequence}/actions/${action}`, [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }])));
    else if (step.actions.recordTime.allowed) controls.append(element("p", blockers[step.actions[action].blocker]));
    return controls;
  }
  const totals = element("div");
  const history = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  let cursor;
  const more = button("Carregar mais apontamentos", () => load(true));
  more.hidden = true;
  async function load(append) {
    if (more.disabled) return;
    more.disabled = true;
    details.dataset.loading = "true";
    try {
      const query = `?${new URLSearchParams({ stepActions: "1", ...(append ? { cursor } : {}) })}`;
      const data = await api(path + query);
      if (!append) {
        totals.replaceChildren(makeTable(["Etapa", "Minutos previstos", "Minutos realizados", "Apontamentos", "Situação", "Ações"],
          data.steps.map(step => [step.description, step.durationMinutes, step.actualMinutes, step.entryCount,
            stageLabels[step.lifecycleStatus], controlsFor(step)])));
        const gate = data.completionGate;
        if (gate.required) totals.append(element("p", gate.ready ? "Todas as etapas do roteiro foram encerradas."
          : `Encerre as etapas ${gate.pendingStepSequences.join(", ")} antes de concluir a ordem.`));
      }
      const entries = data.entries.length ? makeTable(["Etapa", "Referência", "Minutos", "Data", "Justificativa"],
        data.entries.map(entry => [entry.stepSequence, entry.reference, entry.actualMinutes, activityDate(entry.recordedAt), entry.reason]))
        : element("p", "Nenhum tempo registrado.");
      const download = element("a", "Baixar página do roteiro em JSON", "secondary");
      download.href = `${path}/export${query}`;
      download.download = "historico-execucao-roteiro.json";
      const page = element("div");
      page.append(entries, download);
      if (append) history.append(page);
      else history.replaceChildren(page);
      cursor = data.nextCursor;
      more.hidden = !cursor;
      status.textContent = "";
      details.dataset.loaded = "true";
    } catch (error) { status.textContent = error.message; }
    finally {
      delete details.dataset.loading;
      more.disabled = false;
    }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded && !details.dataset.loading) void load(false);
  });
  details.append(totals, history, status, more);
  return details;
}

function renderProductionOutputReversal({ id, reversedAt, reversedBy, reason }, { element, makeTable, activityDate }) {
  const section = element("section");
  section.append(element("h4", "Estorno da produção"), makeTable(["Registro", "Data", "Responsável", "Justificativa"],
    [[id, activityDate(reversedAt), reversedBy, reason]]));
  return section;
}

export function renderProductionLots({ api, element, field, makeTable, activityDate }) {
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar lote", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU"), field("lotCode", "Código do lote"), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    result.textContent = "Consultando lote…";
    const query = new URLSearchParams(new FormData(form));
    try {
      const { lot } = await api(`/api/production/lots?${query}`);
      result.replaceChildren(makeTable(["Produto", "Lote", "Ordem", "Quantidade", "Produzido em", "Estrutura", "Roteiro"], [[
        lot.sku, lot.lotCode, lot.orderId.slice(0, 8).toUpperCase(), lot.quantity, activityDate(lot.reportedAt), lot.billRevision, lot.routingRevision ?? "—",
      ]]), element("h4", "Insumos do apontamento"), makeTable(["SKU", "Quantidade"], lot.components.map(line => [line.sku, line.quantity])));
      if (lot.outputReversal) result.append(renderProductionOutputReversal(lot.outputReversal, { element, makeTable, activityDate }));
      if (lot.inputLots?.length) result.append(element("h4", "Lotes de insumos identificados"),
        makeTable(["SKU", "Lote", "Quantidade", "Apontamento de origem"], lot.inputLots.map(line => [line.sku, line.lotCode, line.quantity, line.reportId])));
      if (lot.usedIn?.length) result.append(element("h4", "Fabricações que consumiram este lote"),
        makeTable(["Produto", "Lote fabricado", "Quantidade de insumo", "Apontamento de destino"], lot.usedIn.map(line => [line.sku, line.lotCode, line.quantity, line.reportId])));
      if (lot.usedInTruncated) result.append(element("p", "Exibindo os 100 usos mais recentes."));
      const download = element("a", "Baixar dossiê do lote em JSON");
      download.href = `/api/production/lots/export?${new URLSearchParams({ sku: lot.sku, lotCode: lot.lotCode })}`;
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element("summary", "Rastrear lote de fabricação"), form, result);
  return details;
}

export function renderProductionLotStock({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/stock/production-lots";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const result = element("div");
  result.setAttribute("aria-live", "polite");
  const submit = element("button", "Conferir saldo por lote", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU"), field("lotCode", "Código do lote"), submit);
  const labels = { initialize: "Registrar contagem inicial", issue: "Registrar baixa do lote", release: "Retirar quantidade do controle por lote",
    sale_reserve: "Reserva para venda", sale_ship: "Expedição de venda", sale_release: "Liberação de reserva de venda",
    sale_return: "Devolução de venda", transfer_out: "Transferência de lote", production_consume: "Consumo em produção",
    production_input_return: "Devolução de insumo por estorno de produção",
    production_output_reversal: "Estorno da produção do lote" };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    result.textContent = "Consultando saldo do lote…";
    try {
      const { lot } = await api(`${path}?${new URLSearchParams(new FormData(form))}`);
      const tracked = lot.status === "TRACKED";
      result.replaceChildren(element("h4", `${lot.sku} · ${lot.lotCode}`),
        makeTable(["Saldo identificado", "Reservado no lote", "Disponível no lote", "Físico do SKU", "Reservado do SKU", "Disponível sem lote"], [[
          tracked ? lot.quantity : "Aguardando contagem física", lot.lotReserved ?? "—", lot.lotAvailable ?? "—",
          lot.onHand, lot.reserved, lot.unassignedAvailable,
        ]]));
      if (lot.outputReversal) result.append(renderProductionOutputReversal(lot.outputReversal, { element, makeTable, activityDate }));
      if (lot.qualityHold) result.append(element("p", `Bloqueado pela qualidade · ${lot.qualityHold.reason}`));
      if (lot.expiresOn) result.append(element("p", [lot.expired ? "Lote vencido" : "Válido até", lot.expiresOn,
        lot.expiryEvidence?.reason].filter(Boolean).join(" · ")));
      const actions = [];
      if (actor.role === "controller" && !tracked) actions.push("initialize");
      if (tracked && !lot.qualityHold && BigInt(lot.quantity) > BigInt(lot.lotReserved ?? 0)) {
        if (actor.role === "warehouse") actions.push("issue");
        if (actor.role === "controller" && !lot.expired) actions.push("release");
      }
      const controls = element("div", undefined, "filter");
      const reversalEvidence = element("div");
      reversalEvidence.setAttribute("aria-live", "polite");
      const inspectReversal = button("Conferir evidências para estorno integral", async () => {
        inspectReversal.disabled = true;
        reversalEvidence.textContent = "Consultando evidências do lote…";
        try {
          const query = new URLSearchParams({ sku: lot.sku, lotCode: lot.lotCode });
          const evidence = await api(`${path}/reversal-evidence?${query}`);
          const download = element("a", "Baixar evidências de estorno em JSON", "secondary");
          download.href = `${path}/reversal-evidence/export?${query}`;
          download.download = "evidencia-estorno-lote.json";
          const blockers = {
            OUTPUT_ALREADY_REVERSED: "Produção do lote já estornada",
            UNVERIFIED_STOCK: "Saldo ainda sem contagem física",
            RESERVED_QUANTITY: "Quantidade reservada no lote",
            INSUFFICIENT_LOCAL_UNRESERVED: "Saldo local sem reserva abaixo da quantidade produzida",
            PRODUCTION_CONSUMPTION_RECORDED: "Consumo do lote registrado em outra fabricação",
            QUALITY_HOLD: "Lote com bloqueio de qualidade vigente",
          };
          reversalEvidence.replaceChildren(element("h4", "Evidências do lote para estorno integral"),
            element("p", evidence.status === "BLOCKING_EVIDENCE" ? "Há impedimentos registrados neste recorte." : "O recorte ainda exige revisão do destino do lote."),
            makeTable(["Produzido", "Saldo identificado", "Reservado", "Saldo sem reserva", "Consumo em fabricação", "Apontamentos de destino"], [[
              evidence.producedQuantity, evidence.quantity ?? "Sem contagem", evidence.lotReserved ?? "—", evidence.unreservedQuantity ?? "—",
              evidence.productionConsumption.quantity, evidence.productionConsumption.reportCount,
            ]]), download);
          if (evidence.blockers.length) {
            const list = element("ul");
            list.append(...evidence.blockers.map(code => element("li", blockers[code])));
            reversalEvidence.append(list);
          }
          if (evidence.movements.length) reversalEvidence.append(makeTable(["Evento registrado", "Quantidade total", "Registros"],
            evidence.movements.map(row => [labels[row.action] ?? row.action, row.quantity, row.count])));
        } catch (error) { reversalEvidence.textContent = error.message; }
        finally { inspectReversal.disabled = false; }
      });
      controls.append(inspectReversal);
      if (tracked && actor.role === "controller" && !lot.expiresOn) controls.append(button("Registrar validade", () => openOperationalForm(
        "Registrar validade do lote", `${path}/expiry`, [
          { name: "expiresOn", label: "Último dia de validade", options: { type: "date" } },
          { name: "reason", label: "Justificativa", options: { maxLength: 400 } },
        ], "A data é inclusiva no fuso da filial e fica registrada no histórico do lote.", { sku: lot.sku, lotCode: lot.lotCode })));
      for (const action of actions) {
        const label = action === "issue" && lot.expired ? "Registrar baixa do lote vencido" : labels[action];
        controls.append(button(label, () => openOperationalForm(label, path, [
        { name: "quantity", label: "Quantidade", options: { type: "number", min: action === "initialize" ? 0 : 1 } },
        { name: "reason", label: "Justificativa" },
      ], action === "initialize" ? "Informe a quantidade verificada fisicamente no lote."
        : action === "release" ? "A quantidade deixa de ser identificada por lote e continua no saldo físico do SKU."
          : lot.expired ? "Informe a justificativa do descarte físico do lote vencido." : "A baixa reduz o saldo do lote e o saldo físico do SKU.",
        { sku: lot.sku, lotCode: lot.lotCode, action })));
      }
      result.append(controls, reversalEvidence);
      if (lot.events.length) result.append(makeTable(["Evento", "Quantidade", "Data", "Justificativa"], lot.events.map(item => [
        labels[item.action] ?? item.action, item.quantity, activityDate(item.occurredAt), item.reason,
      ])));
      if (lot.truncated) result.append(element("p", "Exibindo os movimentos mais recentes deste lote."));
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("h3", "Saldos por lote de fabricação"), form, result);
  return section;
}

export function renderStockTransfers({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/stock/transfers";
  const custodyPath = "/api/stock/transferred-lots";
  const releasePath = `${custodyPath}/releases`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { DRAFT: "Rascunho", IN_TRANSIT: "Em trânsito", RECEIVED: "Recebida", CANCELLED: "Cancelada" };
  const filters = element("form", undefined, "filter");
  const search = element("button", "Consultar transferências", "secondary");
  search.type = "submit";
  const counterpartyField = field("counterpartyBranchId", "Outra filial da transferência", { optional: true, choices: [["", "Todas"]] });
  const counterpartySelect = counterpartyField.querySelector("select");
  filters.append(field("status", "Situação da transferência", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("direction", "Sentido na filial", { optional: true, choices: [["", "Entrada e saída"], ["INBOUND", "Entrada"], ["OUTBOUND", "Saída"]] }),
    counterpartyField,
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("minTransitHours", "Mínimo de horas em trânsito", { optional: true, type: "number", min: 0, max: 87600 }),
    field("eventAction", "Ocorrência", { optional: true, choices: [["", "Todas"], ["dispatch", "Expedição"],
      ["receive", "Recebimento"], ["cancel", "Cancelamento"]] }),
    field("eventFrom", "Ocorrência a partir de (UTC)", { optional: true, type: "date" }),
    field("eventTo", "Ocorrência até (UTC)", { optional: true, type: "date" }),
    field("sku", "SKU do item", { optional: true, maxLength: 80 }),
    field("lotCode", "Código do lote", { optional: true, maxLength: 80 }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }), search);
  details.append(element("summary", "Transferências entre filiais"), filters, output);
  const labels = { create: "Criação", dispatch: "Despachar", receive: "Recebimento", cancel: "Cancelar" };
  const warehouse = actor.role === "warehouse";
  const expiryLabels = { EXPIRED: "Vencido", DUE_SOON: "Vence no horizonte", VALID: "Vence após o horizonte", WITHOUT_EXPIRY: "Sem validade" };
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  let transferQuery = new URLSearchParams({ limit: "50" });
  let custodyQuery = new URLSearchParams({ summary: "1", limit: "50" });
  let selectedReleaseStatus = "";
  filters.addEventListener("submit", event => {
    event.preventDefault();
    if (search.disabled) return;
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    transferQuery = params;
    void refresh();
  });
  async function refresh() {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    search.disabled = true;
    output.textContent = "Consultando transferências…";
    try {
      const query = transferQuery;
      const historical = query.has("asOf");
      const [{ branches, transfers, total, nextCursor, asOf }, custody, releaseRegistry] = await Promise.all([
        api(`${path}?${query}`), ...(historical ? [] : [api(`${custodyPath}?${custodyQuery}`), api(releasePath)]),
      ]);
      const selectedBranch = counterpartySelect.value;
      counterpartySelect.replaceChildren(...[["", "Todas"], ...branches.map(branch => [branch.id, branch.name])].map(([value, name]) => {
        const option = element("option", name);
        option.value = value;
        return option;
      }));
      counterpartySelect.value = selectedBranch;
      const rows = transfers.map(transfer => {
        const controls = element("div", undefined, "filter");
        const evidenceQuery = new URLSearchParams({ movementCheck: "1", workflowActions: "1", ...(asOf ? { asOf } : {}) });
        const evidencePath = `${path}/${encodeURIComponent(transfer.id)}/export?${evidenceQuery}`;
        const evidence = element("a", "Baixar dossiê da transferência em JSON", "secondary");
        evidence.href = evidencePath;
        const reconciliation = element("details");
        const reconciliationOutput = element("div");
        reconciliationOutput.setAttribute("aria-live", "polite");
        reconciliation.append(element("summary", "Conferir movimentos e ações"), reconciliationOutput);
        reconciliation.addEventListener("toggle", async () => {
          if (!reconciliation.open || reconciliation.dataset.loading) return;
          reconciliation.dataset.loading = "true";
          reconciliationOutput.textContent = "Conferindo movimentos…";
          try {
            const { movementCheck, workflowActions, transfer: current } = await api(evidencePath);
            const checkLabels = { MATCHED: "Conferente", MISSING: "Movimento ausente", EXTRA: "Movimento excedente",
              DIVERGENT: "Divergente", NO_MOVEMENTS: "Sem movimentos" };
            reconciliationOutput.replaceChildren(element("p", checkLabels[movementCheck.status]));
            if (!asOf) {
              const actionLabels = { STOCK_TRANSFER_ACCESS_DENIED: "Exige o perfil de estoque", STOCK_TRANSFER_WRONG_BRANCH: "Pertence à outra filial",
                STOCK_TRANSFER_STATE: "Indisponível nesta etapa", STOCK_TRANSFER_SEGREGATION: "Exige pessoa diferente de quem expediu" };
              reconciliationOutput.append(makeTable(["Ação", "Perfil, filial e situação"], Object.entries(workflowActions).map(([action, option]) => [
                action === "receive" ? "Receber" : labels[action], option.allowed ? "Disponível" : actionLabels[option.blocker] ?? option.blocker,
              ])));
              for (const action of ["dispatch", "cancel"]) {
                if (workflowActions[action].allowed) reconciliationOutput.append(button(labels[action], () => openOperationalForm(`${labels[action]} transferência`,
                  `${path}/${encodeURIComponent(current.id)}/actions/${action}`, [reason])));
              }
              if (workflowActions.receive.allowed) reconciliationOutput.append(renderReceiptForm(current));
            }
            if (movementCheck.entries.length) reconciliationOutput.append(makeTable(
              ["Filial", "SKU", "Variação esperada", "Variação registrada", "Diferença", "Conferência"], movementCheck.entries.map(row => [
                row.branchId === transfer.originBranchId ? transfer.originBranchName : transfer.destinationBranchName,
                row.sku, row.expectedDelta, row.recordedDelta, row.deltaDifference, [checkLabels[row.status],
                  row.reservationChanged ? "Alteração de reserva" : null, row.wrongDirection ? "Sentido incorreto" : null].filter(Boolean).join(" · "),
              ])));
          } catch (error) { reconciliationOutput.textContent = error.message; }
          finally { delete reconciliation.dataset.loading; }
        });
        controls.append(evidence, reconciliation);
        const history = element("details");
        const events = [[labels.create, activityDate(transfer.createdAt), transfer.createdBy, transfer.reason, "—", "—"], ...transfer.history.map(event => [
          labels[event.action] ?? event.action, activityDate(event.occurredAt), event.actorId, event.reason,
          event.receiptReference ?? "—", formatItems(event.items),
        ])];
        history.append(element("summary", "Ver histórico"), makeTable(["Ação", "Data", "Responsável", "Justificativa", "Comprovante", "Itens"], events));
        return [transfer.reference, transfer.originBranchName, transfer.destinationBranchName, statuses[transfer.status],
          formatItems(transfer.items), formatItems(transfer.receivedItems), formatItems(transfer.remainingItems), history, controls];
      });
      output.replaceChildren();
      if (!asOf && warehouse && branches.length) output.append(renderTransferForm(branches));
      if (asOf) output.append(element("p", `Situação registrada até o fim de ${asOf} (UTC).`));
      output.append(rows.length ? makeTable(["Referência", "Origem", "Destino", "Situação", "Itens", "Recebido", "Em trânsito", "Histórico", "Ações"], rows)
        : element("p", "Nenhuma transferência neste recorte da filial."));
      output.append(element("p", `${total} transferências no recorte.`));
      const download = element("a", "Baixar esta página de transferências em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      output.append(download);
      if (query.has("cursor")) output.append(button("Primeira página de transferências", () => {
        transferQuery = new URLSearchParams(query);
        transferQuery.delete("cursor");
        void refresh();
      }));
      if (nextCursor) output.append(button("Próximas transferências", () => {
        transferQuery = new URLSearchParams(query);
        transferQuery.set("cursor", nextCursor);
        void refresh();
      }));
      if (historical) return;
      const custodyForm = element("form", undefined, "filter");
      const custodySubmit = element("button", "Consultar lotes em custódia", "secondary");
      custodySubmit.type = "submit";
      custodyForm.append(field("sku", "SKU em custódia", { optional: true, maxLength: 80, value: custodyQuery.get("sku") ?? "" }),
        field("expiryStatus", "Situação da validade", { optional: true, choices: [["", "Todas"], ...Object.entries(expiryLabels)],
          value: custodyQuery.get("expiryStatus") ?? "" }),
        field("expiryDays", "Horizonte de validade em dias", { type: "number", min: 0, max: 365, value: custodyQuery.get("expiryDays") ?? "30" }),
        field("qualityStatus", "Qualidade", { optional: true, choices: [["", "Todas"], ["HELD", "Bloqueado"], ["CLEAR", "Sem bloqueio"]],
          value: custodyQuery.get("qualityStatus") ?? "" }), custodySubmit);
      const custodyOutput = element("div");
      custodyOutput.setAttribute("aria-live", "polite");
      output.append(element("h4", "Lotes em custódia nesta filial"),
        element("p", "A liberação mediante conferência disponibiliza a quantidade como estoque genérico. Lotes com validade registrada ou bloqueio de qualidade permanecem em custódia."),
        custodyForm, custodyOutput);
      function showCustody({ lots, nextCursor, asOf, filteredCount, summary }) {
        custodyOutput.replaceChildren(lots.length ? makeTable(["SKU", "Lote", "Filial de origem", "Quantidade", "Validade", "Qualidade", "Ação"], lots.map(lot => [
          lot.sku, lot.lotCode, lot.originBranchId, lot.quantity,
          lot.expiresOn ? `${expiryLabels[lot.expiryStatus]} · ${lot.expiresOn}` : expiryLabels.WITHOUT_EXPIRY, lot.qualityHeld ? "Bloqueado" : "Sem bloqueio",
          warehouse && !lot.expiresOn && !lot.qualityHeld && !releaseRegistry.releases.some(release => release.reportId === lot.reportId && release.status === "PENDING")
            ? button("Solicitar liberação", () => openOperationalForm("Solicitar liberação para estoque genérico", releasePath, [
              { name: "quantity", label: `Quantidade (até ${lot.quantity})`, options: { maxLength: 19, value: lot.quantity } },
              { name: "evidenceReference", label: "Referência da conferência física", options: { maxLength: 160 } }, reason,
            ], `Lote ${lot.lotCode} de ${lot.originBranchId}. A liberação exige revisão independente.`, { reportId: lot.reportId })) : "—",
        ])) : element("p", "Nenhum lote em custódia neste recorte."));
        custodyOutput.prepend(element("p", `${filteredCount} lotes no recorte em ${asOf}, na data local da filial.`));
        if (summary.length) custodyOutput.prepend(makeTable(["Validade", "Qualidade", "Lotes"],
          summary.map(row => [expiryLabels[row.expiryStatus], row.qualityHeld ? "Bloqueado" : "Sem bloqueio", row.lotCount])));
        if (custodyQuery.has("cursor")) custodyOutput.append(button("Primeira página de lotes", () => {
          const selection = new URLSearchParams(custodyQuery);
          selection.delete("cursor");
          void loadCustody(selection);
        }));
        if (nextCursor) custodyOutput.append(button("Próximos lotes em custódia", () => {
          const selection = new URLSearchParams(custodyQuery);
          selection.set("cursor", nextCursor);
          void loadCustody(selection);
        }));
        const download = element("a", "Baixar esta página de lotes em JSON", "secondary");
        download.href = `${custodyPath}/export?${custodyQuery}`;
        custodyOutput.append(download);
      }
      async function loadCustody(selection) {
        if (custodySubmit.disabled) return;
        custodySubmit.disabled = true;
        try {
          const report = await api(`${custodyPath}?${selection}`);
          if (!custodyForm.isConnected) return;
          custodyQuery = selection;
          showCustody(report);
        } catch (error) {
          if (custodyForm.isConnected) custodyOutput.prepend(element("p", error.message));
        } finally { custodySubmit.disabled = false; }
      }
      custodyForm.addEventListener("submit", event => {
        event.preventDefault();
        const selection = new URLSearchParams([...new FormData(custodyForm)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
        selection.set("summary", "1");
        selection.set("limit", "50");
        void loadCustody(selection);
      });
      showCustody(custody);
      const states = { PENDING: "Em revisão", APPROVED: "Liberada", REJECTED: "Rejeitada" };
      const releaseForm = element("form", undefined, "filter");
      const submit = element("button", "Consultar liberações", "secondary");
      submit.type = "submit";
      releaseForm.append(field("status", "Situação da liberação", {
        optional: true, choices: [["", "Todas"], ...Object.entries(states)], value: selectedReleaseStatus,
      }), submit);
      const releaseOutput = element("div");
      releaseOutput.setAttribute("aria-live", "polite");
      function showReleases({ releases, truncated }) {
        releaseOutput.replaceChildren(releases.length ? makeTable(["SKU", "Lote", "Quantidade", "Conferência", "Data", "Situação", "Justificativa", "Ações"],
          releases.map(release => {
            const actions = element("div", undefined, "filter");
            if (actor.role === "controller" && release.status === "PENDING" && release.createdBy !== actor.id) {
              for (const [decision, label] of [["approve", "Aprovar"], ["reject", "Rejeitar"]]) actions.append(button(label,
                () => openOperationalForm(`${label} liberação`, `${releasePath}/${encodeURIComponent(release.id)}/review`, [reason], "", { decision })));
            }
            return [release.sku, release.lotCode, release.quantity, release.evidenceReference, activityDate(release.createdAt),
              states[release.status] ?? release.status, release.reviewReason ?? release.reason, actions];
          })) : element("p", "Nenhuma liberação neste recorte da filial."));
        if (truncated) releaseOutput.append(element("p", "Exibindo as solicitações de liberação mais recentes."));
        const download = element("a", "Baixar liberações em JSON", "secondary");
        const query = selectedReleaseStatus ? `?${new URLSearchParams({ status: selectedReleaseStatus })}` : "";
        download.href = `${releasePath}/export${query}`;
        releaseOutput.append(download);
      }
      async function consultReleases(status) {
        if (submit.disabled) return;
        submit.disabled = true;
        try {
          const report = status ? await api(`${releasePath}?${new URLSearchParams({ status })}`) : await api(releasePath);
          selectedReleaseStatus = status;
          showReleases(report);
        } catch (error) {
          releaseOutput.replaceChildren(element("p", error.message));
        } finally { submit.disabled = false; }
      }
      releaseForm.addEventListener("submit", event => {
        event.preventDefault();
        void consultReleases(new FormData(releaseForm).get("status"));
      });
      output.append(element("h4", "Liberações de custódia"), releaseForm, releaseOutput);
      if (selectedReleaseStatus) await consultReleases(selectedReleaseStatus);
      else showReleases(releaseRegistry);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally {
      search.disabled = false;
      delete details.dataset.loading;
    }
  }
  function itemName(item) { return [item.sku, item.lotCode].filter(Boolean).join(" · "); }
  function formatItems(items) { return items?.map(item => `${itemName(item)} × ${item.quantity}`).join(" / ") || "—"; }

  function renderReceiptForm(transfer) {
    const panel = element("details");
    const form = element("form", undefined, "accounting-section");
    const submit = element("button", "Registrar recebimento", "secondary");
    submit.type = "submit";
    const error = element("p");
    error.setAttribute("role", "status");
    form.append(field("receiptReference", "Referência do comprovante", { maxLength: 120 }),
      ...transfer.remainingItems.map(item => field("quantity", `${itemName(item)} · saldo em trânsito ${item.quantity}`,
        { type: "number", min: 0, max: item.quantity, value: 0 })), field("reason", "Justificativa", { maxLength: 400 }), submit, error);
    panel.append(element("summary", "Receber itens"), form);
    const keys = new Map();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(form);
      const items = data.getAll("quantity").map((quantity, index) => {
        const { sku, lotCode } = transfer.remainingItems[index];
        return { sku, quantity: Number(quantity), ...(lotCode ? { lotCode } : {}) };
      })
        .filter(item => item.quantity > 0);
      if (!items.length) { error.textContent = "Informe a quantidade recebida de pelo menos um item."; return; }
      const payload = { items, receiptReference: data.get("receiptReference").trim(), reason: data.get("reason").trim() };
      const signature = JSON.stringify(payload);
      if (!keys.has(signature)) keys.set(signature, crypto.randomUUID());
      submit.disabled = true;
      try { await api(`${path}/${encodeURIComponent(transfer.id)}/actions/receive`, payload, keys.get(signature)); await refresh(); }
      catch (failure) { error.textContent = failure.message; submit.disabled = false; }
    });
    return panel;
  }
  function renderTransferForm(branches) {
    const panel = element("details");
    const form = element("form", undefined, "accounting-section");
    const items = element("div");
    const error = element("p");
    error.setAttribute("role", "status");
    const submit = element("button", "Registrar transferência", "secondary");
    submit.type = "submit";
    const add = button("Adicionar item", () => addItem(true));
    function addItem(removable) {
      const row = element("div", undefined, "filter");
      row.append(field("sku", "SKU", { maxLength: 80 }), field("lotCode", "Lote, se identificado", { maxLength: 80, optional: true }),
        field("quantity", "Quantidade", { type: "number", min: 1 }));
      if (removable) row.append(button("Remover item", () => { row.remove(); add.focus(); }));
      items.append(row);
      if (removable) row.querySelector("input").focus();
    }
    addItem(false);
    form.append(field("destinationBranchId", "Filial de destino", { choices: branches.map(branch => [branch.id, branch.name]) }),
      field("reference", "Referência", { maxLength: 120 }), field("reason", "Justificativa", { maxLength: 400 }), items, add, submit, error);
    panel.append(element("summary", "Nova transferência"), form);
    const keys = new Map();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(form);
      const quantities = data.getAll("quantity");
      const lotCodes = data.getAll("lotCode");
      const payload = { destinationBranchId: data.get("destinationBranchId"), reference: data.get("reference").trim(), reason: data.get("reason").trim(),
        items: data.getAll("sku").map((sku, index) => {
          const lotCode = lotCodes[index].trim().toUpperCase();
          return { sku: sku.trim().toUpperCase(), quantity: Number(quantities[index]), ...(lotCode ? { lotCode } : {}) };
        }) };
      const signature = JSON.stringify(payload);
      if (!keys.has(signature)) keys.set(signature, crypto.randomUUID());
      submit.disabled = true;
      try { await api(path, payload, keys.get(signature)); await refresh(); }
      catch (failure) { error.textContent = failure.message; submit.disabled = false; }
    });
    return panel;
  }
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
  return details;
}

export function renderPurchaseQuarantine({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/quality/purchase-quarantine";
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar retenções", "secondary");
  submit.type = "submit";
  form.append(field("purchaseId", "Identificador completo da compra", { optional: true, maxLength: 36 }),
    field("receiptId", "Identificador completo do recebimento", { optional: true, maxLength: 120 }),
    field("sku", "SKU completo", { optional: true, maxLength: 120 }),
    field("status", "Situação da retenção", { optional: true, choices: [["", "Todas"], ["HELD", "Retida"], ["RELEASED", "Liberada"]] }), submit);
  const receiving = element("div");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Retenção de itens recebidos para inspeção"), receiving, form, output);
  const indicators = element("details");
  const indicatorOutput = element("div");
  indicatorOutput.setAttribute("aria-live", "polite");
  indicators.append(element("summary", "Retenções por fornecedor e SKU"), indicatorOutput);
  details.append(indicators);
  indicators.addEventListener("toggle", async () => {
    if (!indicators.open || indicators.dataset.loading || indicators.dataset.loaded) return;
    indicators.dataset.loading = "true";
    indicatorOutput.textContent = "Consultando indicadores…";
    try {
      const { suppliers, truncated } = await api(`${path}/suppliers`);
      const quantity = new Intl.NumberFormat("pt-BR");
      const rows = suppliers.map(row => [row.supplierId === null ? `${row.supplierName} (avulso)` : row.supplierName,
        row.sku, quantity.format(BigInt(row.heldQuantity)), quantity.format(BigInt(row.releasedQuantity)),
        row.oldestOpenAt === null ? "—" : activityDate(row.oldestOpenAt), row.oldestOpenDays ?? "—"]);
      indicatorOutput.replaceChildren(rows.length
        ? makeTable(["Fornecedor", "SKU", "Quantidade ainda retida", "Quantidade liberada no histórico", "Retenção ativa mais antiga", "Dias completos em retenção"], rows)
        : element("p", "Nenhuma retenção registrada nesta filial."));
      if (truncated) indicatorOutput.append(element("p", "Exibindo até 100 combinações de fornecedor e SKU, com prioridade para as retenções ativas mais antigas."));
      indicators.dataset.loaded = "true";
    } catch (error) { indicatorOutput.textContent = error.message; }
    finally { delete indicators.dataset.loading; }
  });
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  let loaded = false;
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando retenções…";
    try {
      const query = params.size ? `?${params}` : "";
      const [{ holds, truncated }, candidates] = await Promise.all([
        api(`${path}${query}`), actor.role === "quality_inspector" && !loaded ? api(`${path}/candidates`) : null,
      ]);
      output.replaceChildren();
      if (candidates?.receipts.length) {
        const receipts = element("details");
        receipts.append(element("summary", "Selecionar recebimento para retenção"), makeTable(["Compra", "Recebimento", "Data", "Ações por SKU"],
          candidates.receipts.map(receipt => {
            const actions = element("div", undefined, "filter");
            for (const item of receipt.items) actions.append(button(`Reter ${item.sku}`, () => openOperationalForm(`Reter ${item.sku} para inspeção`, path, [
              { name: "quantity", label: "Quantidade fisicamente separada", options: { type: "number", min: 1, max: item.quantity } },
              { name: "evidenceReference", label: "Referência da separação física", options: { maxLength: 160 } }, reason,
            ], "A retenção protege apenas saldo genérico ainda disponível.", { purchaseId: receipt.purchaseId, receiptId: receipt.receiptId, sku: item.sku })));
            return [receipt.purchaseId.slice(0, 8).toUpperCase(), receipt.receiptId, activityDate(receipt.receivedAt), actions];
          })));
        if (candidates.truncated) receipts.append(element("p", "Exibindo os recebimentos mais recentes."));
        receiving.replaceChildren(receipts);
      } else if (candidates) receiving.replaceChildren(element("p", "Nenhum recebimento ativo elegível nesta filial."));
      const rows = holds.map(hold => [hold.purchaseId.slice(0, 8).toUpperCase(), hold.receiptId, hold.sku, hold.quantity, hold.evidenceReference,
        hold.status === "HELD" ? "Retida" : "Liberada", activityDate(hold.createdAt), hold.releaseReason ?? hold.reason,
        actor.role === "quality_manager" && hold.status === "HELD" && hold.createdBy !== actor.id
          ? button("Liberar retenção", () => openOperationalForm("Liberar retenção de compra", `${path}/${encodeURIComponent(hold.purchaseId)}/${encodeURIComponent(hold.id)}/release`, [reason])) : "—",
      ]);
      output.append(rows.length ? makeTable(["Compra", "Recebimento", "SKU", "Quantidade", "Evidência", "Situação", "Data", "Justificativa", "Ação"], rows)
        : element("p", "Nenhuma retenção neste recorte da filial."));
      if (truncated) output.append(element("p", "Exibindo as retenções mais recentes."));
      const download = element("a", "Baixar este recorte de retenções em JSON", "secondary");
      download.href = `${path}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  function selectedFilters() {
    return new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(selectedFilters());
  });
  details.addEventListener("toggle", () => {
    if (details.open && !loaded) void load(selectedFilters());
  });
  return details;
}

export function renderProductionLotQuality(inspections, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/quality/production-lots";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Conferir situação do lote", "secondary");
  submit.type = "submit";
  form.append(field("sku", "SKU", { maxLength: 80 }), field("lotCode", "Código do lote", { maxLength: 80 }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = "Consultando lote…";
    try {
      const params = new URLSearchParams(new FormData(form));
      const { lot, holds, truncated } = await api(`${path}?${params}`);
      const active = lot.qualityHold;
      const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
      const selection = { sku: lot.sku, lotCode: lot.lotCode };
      const status = active ? "Bloqueado pela qualidade" : lot.status === "TRACKED" ? "Sem bloqueio de qualidade" : "Aguardando contagem física";
      output.replaceChildren(element("h4", `${lot.sku} · ${lot.lotCode}`), element("p", status));
      if (actor.role === "quality_inspector" && !active && lot.status === "TRACKED") {
        const choices = inspections.filter(item => item.productionOrderId === lot.productionOrderId).map(item => [item.id,
          `${item.result === "PASS" ? "Aprovada" : "Reprovada"} · ${activityDate(item.inspectedAt)} · ${item.id.slice(0, 8)}`]);
        const fields = choices.length ? [{ name: "inspectionId", label: "Inspeção vinculada", options: { optional: true,
          choices: [["", "Sem inspeção vinculada"], ...choices] } }, reason] : [reason];
        output.append(button("Bloquear lote", () => openOperationalForm("Bloquear lote pela qualidade", path, fields, "", { ...selection, action: "hold" })));
      }
      if (actor.role === "quality_manager" && active && active.heldBy !== actor.id) output.append(button("Liberar lote",
        () => openOperationalForm("Liberar lote pela qualidade", path, [reason], "", { ...selection, action: "release", holdId: active.id })));
      if (holds.length) output.append(makeTable(["Bloqueado em", "Responsável", "Inspeção", "Motivo", "Liberado em", "Responsável pela liberação", "Justificativa"],
        holds.map(row => [activityDate(row.heldAt), row.heldBy, row.inspectionId ?? "—", row.reason,
          row.releasedAt ? activityDate(row.releasedAt) : "—", row.releasedBy ?? "—", row.releaseReason ?? "—"])));
      if (truncated) output.append(element("p", "Exibindo os bloqueios mais recentes."));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("h3", "Bloqueios de lotes pela qualidade"), form, output);
  return section;
}

export function renderStockLocations({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/stock/locations";
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  details.append(element("summary", "Endereços físicos de armazenagem"), output);
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loaded || details.dataset.loading) return;
    details.dataset.loading = "true";
    output.textContent = "Consultando endereços…";
    try {
      const initialRegistry = await api(path);
      const controls = element("div", undefined, "filter");
      if (actor.role === "controller") controls.append(button("Cadastrar endereço", () => openOperationalForm("Cadastrar endereço físico", path, [
        { name: "code", label: "Código do endereço" }, { name: "name", label: "Nome do endereço" }, { name: "zone", label: "Área" }, reason,
      ])));
      const form = element("form", undefined, "filter");
      const submit = element("button", "Consultar histórico do SKU", "secondary");
      submit.type = "submit";
      const history = element("div");
      history.setAttribute("aria-live", "polite");
      form.append(field("sku", "SKU para consulta", { maxLength: 80 }), submit);
      const renderAssignments = rows => makeTable(["SKU", "Endereço", "Área", "Revisão", "Desde", "Responsável", "Justificativa"], rows.map(row => [
        row.sku, `${row.locationCode} · ${row.locationName}`, row.zone, row.revision, activityDate(row.assignedAt), row.assignedBy, row.reason,
      ]));
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const sku = new FormData(form).get("sku").trim().toUpperCase();
        submit.disabled = true;
        history.textContent = "Consultando histórico…";
        try {
          const query = new URLSearchParams({ sku });
          const data = await api(`${path}/history?${query}`);
          history.replaceChildren(data.assignments.length ? renderAssignments(data.assignments) : element("p", "Nenhum endereço registrado para o SKU."));
          if (data.truncated) history.append(element("p", "Exibindo as revisões mais recentes."));
          const download = element("a", "Baixar histórico de endereços em JSON", "secondary");
          download.href = `${path}/history/export?${query}`;
          history.append(download);
        } catch (error) { history.textContent = error.message; }
        finally { submit.disabled = false; }
      });
      const registryForm = element("form", undefined, "filter");
      const filterRegistry = element("button", "Consultar endereços", "secondary");
      filterRegistry.type = "submit";
      registryForm.append(field("code", "Código do endereço", { optional: true, maxLength: 80 }),
        field("zone", "Zona exata", { optional: true, maxLength: 80 }),
        field("sku", "SKU do vínculo", { optional: true, maxLength: 80 }), filterRegistry);
      const status = element("p");
      status.setAttribute("role", "status");
      const registry = element("div");
      function renderRegistry({ locations, assignments, truncated }, search = "") {
        registry.replaceChildren(element("h4", "Endereços da filial"),
          locations.length ? makeTable(["Código", "Nome", "Área"], locations.map(row => [row.code, row.name, row.zone]))
            : element("p", "Nenhum endereço no recorte."),
          element("h4", "Endereços padrão por SKU"),
          assignments.length ? renderAssignments(assignments) : element("p", "Nenhum vínculo vigente no recorte."));
        if (actor.role === "warehouse" && locations.length) registry.prepend(button("Definir endereço padrão", () => openOperationalForm(
          "Definir endereço padrão de um SKU", `${path}/assignments`, [
            { name: "sku", label: "SKU", options: { maxLength: 80 } }, { name: "locationId", label: "Endereço", options: {
              choices: locations.map(row => [row.id, `${row.code} · ${row.name}`]) } }, reason,
          ], "O endereço serve de referência para armazenagem. A operação de estoque é registrada por filial.")));
        if (truncated) registry.append(element("p", "Exibindo um recorte dos registros da filial."));
        const download = element("a", "Baixar recorte de endereços em JSON", "secondary");
        download.href = `${path}/export${search}`;
        registry.append(download);
      }
      registryForm.addEventListener("submit", async event => {
        event.preventDefault();
        if (filterRegistry.disabled) return;
        const params = new URLSearchParams();
        for (const [name, value] of new FormData(registryForm)) if (value.trim()) params.set(name, value.trim());
        const search = params.size ? `?${params}` : "";
        filterRegistry.disabled = true;
        status.textContent = "Consultando endereços…";
        try {
          renderRegistry(await api(`${path}${search}`), search);
          status.textContent = "Consulta de endereços concluída.";
        } catch (error) { status.textContent = error.message; }
        finally { filterRegistry.disabled = false; }
      });
      renderRegistry(initialRegistry);
      output.replaceChildren(controls, registryForm, status, registry, form, history);
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  });
  return details;
}

export function renderStockSerials({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = "/api/stock/serials";
  const physicalLabels = { NO_MOVEMENT: "Sem movimentação", ISSUE_PENDING: "Saída em revisão", ISSUED: "Saída registrada",
    RETURN_PENDING: "Retorno em revisão", RETURNED: "Retorno registrado" };
  const details = element("details", undefined, "accounting-section");
  const controls = element("div", undefined, "filter");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar números de série", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const proof = { name: "evidenceReference", label: "Referência da evidência física", options: { maxLength: 160 } };
  const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
  if (actor.role === "warehouse") controls.append(button("Registrar número de série", () => openOperationalForm("Registrar número de série", path, [
    { name: "sku", label: "SKU", options: { maxLength: 80 } }, { name: "serial", label: "Número de série", options: { maxLength: 120 } }, proof, reason,
  ], "O registro documenta a identificação física e sua evidência.")));
  form.append(field("sku", "SKU", { optional: true, maxLength: 80 }), field("serial", "Número de série", { optional: true, maxLength: 120 }),
    field("status", "Situação cadastral", { optional: true, choices: [["", "Todas"], ["REGISTERED", "Registrado"], ["RETIRED", "Encerrado"]] }),
    field("physicalStatus", "Situação física", { optional: true, choices: [["", "Todas"], ...Object.entries(physicalLabels)] }),
    field("recordedThrough", "Data de corte dos registros (UTC)", { optional: true, type: "date" }),
    submit);
  details.append(element("summary", "Números de série conferidos"), controls, form, output);
  function firstPage() {
    const params = new URLSearchParams({ limit: "50" });
    for (const [name, value] of new FormData(form)) if (value.trim()) params.set(name, value.trim());
    return params;
  }
  async function load(params = firstPage()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando números de série…";
    try {
      const { serials, total, nextCursor } = await api(`${path}?${params}`);
      const recordedThrough = params.get("recordedThrough");
      controls.hidden = Boolean(recordedThrough);
      function historicalDossier(row) {
        const link = element("a", "Baixar dossiê da série em JSON", "secondary");
        const cutoff = new URLSearchParams({ recordedThrough });
        link.href = `${path}/${encodeURIComponent(row.id)}/export?${cutoff}`;
        return link;
      }
      const rows = serials.map(row => [row.sku, row.serial, row.status === "RETIRED" ? "Encerrado" : "Registrado", physicalLabels[row.physicalStatus], row.evidenceReference,
        activityDate(row.createdAt), row.retirementReference ?? "—", row.retirementReason ?? row.reason,
        recordedThrough ? historicalDossier(row) : renderIssueHistory(row),
      ]);
      output.replaceChildren(rows.length ? makeTable(["SKU", "Série", "Situação cadastral", "Situação física", "Evidência de registro", "Data de registro", "Evidência de encerramento", "Justificativa",
        recordedThrough ? "Dossiê" : "Ação"], rows)
        : element("p", "Nenhum número de série no recorte consultado."));
      output.prepend(element("p", `${total} números de série no recorte.`));
      if (recordedThrough) output.prepend(element("p", `Situação registrada até o fim de ${recordedThrough} (UTC).`));
      const download = element("a", "Baixar números de série em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      output.append(download);
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void load(page);
      };
      if (params.has("cursor")) output.append(button("Primeira página de séries", () => visit()));
      if (nextCursor) output.append(button("Próxima página de séries", () => visit(nextCursor)));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  function renderIssueHistory(row) {
    const serialPath = `${path}/${encodeURIComponent(row.id)}`;
    const issuePath = `${serialPath}/issues`;
    const returnPath = `${serialPath}/returns`;
    const panel = element("details");
    const dossier = element("a", "Baixar dossiê da série em JSON", "secondary");
    dossier.href = `${serialPath}/export`;
    const body = element("div");
    body.setAttribute("aria-live", "polite");
    panel.append(element("summary", "Saída, retorno e encerramento"), dossier, body);
    panel.addEventListener("toggle", async () => {
      if (!panel.open || panel.dataset.loaded || panel.dataset.loading) return;
      panel.dataset.loading = "true";
      body.textContent = "Consultando saídas…";
      try {
        const [{ issues, truncated }, returnRegistry] = await Promise.all([api(issuePath), api(returnPath)]);
        const status = { PENDING: "Em revisão", APPROVED: "Saída registrada", REJECTED: "Rejeitada" };
        body.replaceChildren();
        if (row.status === "REGISTERED" && !issues.some(issue => issue.status === "PENDING")) {
          if (actor.role === "warehouse") body.append(button("Solicitar saída de uma unidade", () => openOperationalForm(
            "Solicitar saída física por série", issuePath, [proof, reason], `A aprovação baixa uma unidade disponível do SKU ${row.sku}.`,
          )));
          if (actor.role === "controller" && row.createdBy !== actor.id) body.append(button("Encerrar somente o registro", () => openOperationalForm(
            "Encerrar registro de série", `${serialPath}/retire`, [proof, reason], "Essa ação encerra a identificação cadastral.")));
        }
        const rows = issues.map(issue => {
          const actions = element("div", undefined, "filter");
          if (actor.role === "controller" && issue.status === "PENDING" && issue.requestedBy !== actor.id) {
            for (const [decision, label] of [["approve", "Aprovar saída"], ["reject", "Rejeitar saída"]]) actions.append(button(label,
              () => openOperationalForm(label, `${issuePath}/${encodeURIComponent(issue.id)}/review`, [reason], "", { decision })));
          }
          return [activityDate(issue.requestedAt), issue.evidenceReference, status[issue.status], issue.reviewReason ?? issue.reason, actions];
        });
        body.append(rows.length ? makeTable(["Data", "Evidência física", "Situação", "Justificativa", "Ações"], rows)
          : element("p", "Nenhuma saída física solicitada."));
        if (truncated) body.append(element("p", "Exibindo as solicitações mais recentes."));
        const download = element("a", "Baixar histórico de saídas em JSON", "secondary");
        download.href = `${issuePath}/export`;
        body.append(download);
        const issued = issues.find(issue => issue.status === "APPROVED");
        if (issued || returnRegistry.returns.length) {
          body.append(element("h4", "Retorno da unidade"));
          if (actor.role === "warehouse" && issued && !returnRegistry.returns.some(record => record.status !== "REJECTED")) {
            body.append(button("Solicitar retorno ao estoque", () => openOperationalForm("Solicitar retorno ao estoque", returnPath, [proof, reason],
              `Confirme o recebimento físico de uma unidade da série ${row.serial}.`, { issueId: issued.id })));
          }
          const statuses = { PENDING: "Em revisão", APPROVED: "Retorno registrado", REJECTED: "Rejeitado" };
          const returns = returnRegistry.returns.map(record => {
            const actions = element("div", undefined, "filter");
            if (actor.role === "controller" && record.status === "PENDING" && record.requestedBy !== actor.id) {
              for (const [decision, label] of [["approve", "Aprovar retorno"], ["reject", "Rejeitar retorno"]]) actions.append(button(label,
                () => openOperationalForm(label, `${returnPath}/${encodeURIComponent(record.id)}/review`, [reason], "", { decision })));
            }
            return [activityDate(record.requestedAt), record.evidenceReference, statuses[record.status], record.reviewReason ?? record.reason, actions];
          });
          body.append(returns.length ? makeTable(["Data", "Evidência física", "Situação", "Justificativa", "Ações"], returns)
            : element("p", "Nenhum retorno solicitado para esta saída."));
          if (returnRegistry.truncated) body.append(element("p", "Exibindo os retornos mais recentes."));
          const download = element("a", "Baixar histórico de retornos em JSON", "secondary");
          download.href = `${returnPath}/export`;
          body.append(download);
        }
        panel.dataset.loaded = "true";
      } catch (error) { body.textContent = error.message; }
      finally { delete panel.dataset.loading; }
    });
    return panel;
  }
  form.addEventListener("submit", event => { event.preventDefault(); void load(); });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  return details;
}

export function renderDemandForecast({ api, element, field, makeTable }) {
  const path = "/api/planning/demand-forecast";
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const now = new Date();
  const lastMonth = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1)).toISOString().slice(0, 7);
  const submit = element("button", "Calcular previsão", "secondary");
  submit.type = "submit";
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const method = field("method", "Método", { choices: [["MEAN_MONTHLY_SHIPMENTS", "Média dos últimos meses"],
    ["SEASONAL_MONTHLY_SHIPMENTS", "Mesmo mês em anos anteriores"]] });
  const months = field("months", "Quantidade de meses", { type: "number", min: 1, max: 12, value: 3 });
  const years = field("years", "Quantidade de anos", { type: "number", min: 2, max: 5, value: 3 });
  const coverage = element("label", undefined, "filter");
  const includeCoverage = element("input");
  includeCoverage.type = "checkbox";
  includeCoverage.name = "coverage";
  includeCoverage.value = "1";
  coverage.append(includeCoverage, element("span", "Comparar com o estoque atual da filial"));
  function renderCoverage(stock, unit, timeZone) {
    const panel = element("div");
    const observedAt = new Date(stock.observedAt).toLocaleString("pt-BR", { timeZone });
    panel.append(element("h5", "Cobertura pelo estoque atual"), element("p",
      `Posição em ${observedAt} (${timeZone}). O cálculo usa o estoque físico menos as reservas da filial.`));
    if (stock.status === "NO_STOCK_POSITION") {
      panel.append(element("p", "Este SKU ainda não tem posição de estoque na filial."));
      return panel;
    }
    panel.append(makeTable(["Físico", "Reservado", "Disponível", "Déficit estimado"],
      [[stock.onHandQuantity, stock.reservedQuantity, stock.availableQuantity, stock.shortageQuantity]
        .map(quantity => quantity === null ? "Sem previsão" : `${quantity} ${unit}`)]));
    return panel;
  }
  function selectMethod() {
    const seasonal = method.querySelector("select").value === "SEASONAL_MONTHLY_SHIPMENTS";
    years.hidden = !seasonal;
    months.hidden = seasonal;
    months.querySelector("input").disabled = seasonal;
    years.querySelector("input").disabled = !seasonal;
  }
  method.addEventListener("change", selectMethod);
  selectMethod();
  form.append(field("sku", "SKU da demanda", { maxLength: 80 }), field("throughMonth", "Último mês do histórico", { type: "month", value: lastMonth }),
    method, months, years, coverage, submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Calculando previsão…";
    const params = new URLSearchParams(new FormData(form));
    params.set("sku", params.get("sku").trim().toUpperCase());
    try {
      const { forecast } = await api(`${path}?${params}`);
      const seasonal = forecast.method === "SEASONAL_MONTHLY_SHIPMENTS";
      const basis = seasonal ? "média das expedições registradas no mesmo mês de anos anteriores" : "média mensal de expedições";
      const message = forecast.status === "ESTIMATED" ?
        `Demanda estimada de ${forecast.forecastQuantity} ${forecast.unit} pela ${basis}, arredondada para cima.`
        : seasonal ? `Há ${forecast.usablePeriods} período(s) comparável(is) com expedições registradas. São necessários pelo menos dois.`
          : "Nenhuma expedição no período selecionado. Escolha outro recorte para estimar a demanda.";
      const download = element("a", "Baixar previsão em JSON", "secondary");
      download.href = `${path}/export?${params}`;
      download.download = "previsao-demanda.json";
      output.replaceChildren(element("h4", `${forecast.sku} · ${forecast.forecastMonth}`),
        element("p", message), makeTable(["Mês", "Quantidade expedida"], forecast.history.map(row => [row.month, row.shippedQuantity ?? "Sem expedição registrada"])));
      if (forecast.stockCoverage) output.append(renderCoverage(forecast.stockCoverage, forecast.unit, forecast.timeZone));
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("h3", "Previsão de demanda pelo histórico de expedições"), form, output);
  return section;
}

export function renderManufacturingCapacity(orders, { api, element, button, field, makeTable }) {
  const section = element("section", undefined, "accounting-section");
  section.append(element("h3", "Simulação de capacidade"));
  const eligible = orders.filter(order => ["DRAFT", "RELEASED"].includes(order.status));
  if (!eligible.length) {
    section.append(element("p", "Nenhuma ordem em rascunho ou liberada nesta filial."));
    return section;
  }
  const form = element("form", undefined, "accounting-section");
  const shifts = element("div");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  function addShift(initialDate) {
    const row = element("div", undefined, "filter");
    row.append(field("shiftDate", "Data da capacidade", { type: "date", value: initialDate }),
      field("shiftMinutes", "Capacidade total em minutos", { type: "number", min: 0, max: 1440, value: 480 }),
      field("shiftReservedMinutes", "Minutos já comprometidos", { type: "number", min: 0, max: 1440, optional: true }));
    if (shifts.children.length) row.append(button("Remover dia", () => row.remove()));
    shifts.append(row);
  }
  const choice = field("orderIds", "Ordens de produção", { checklist: eligible.map(order => [
    order.id, `${order.sku} · ${order.id.slice(0, 8).toUpperCase()} · ${order.routing ? `roteiro ${order.routing.revision}` : "sem roteiro"}`,
  ]) });
  const availabilityFields = new Map();
  for (const checkbox of choice.querySelectorAll('input[name="orderIds"]')) {
    const order = eligible.find(row => row.id === checkbox.value);
    const orderLabel = `${order.sku} · ${order.id.slice(0, 8).toUpperCase()}`;
    const dates = element("div", undefined, "filter");
    const dateFields = [
      field("earliestDate", `Data inicial para ${orderLabel}`, { type: "date", optional: true }),
      field("latestDate", `Prazo final para ${orderLabel}`, { type: "date", optional: true }),
    ];
    dates.append(...dateFields);
    const dateInputs = dateFields.map(dateField => dateField.querySelector("input"));
    const syncAvailability = () => {
      dates.hidden = !checkbox.checked;
      for (const input of dateInputs) input.disabled = !checkbox.checked;
    };
    checkbox.closest("label").after(dates);
    checkbox.addEventListener("change", syncAvailability);
    syncAvailability();
    availabilityFields.set(order.id, dateInputs);
  }
  const calculate = element("button", "Simular capacidade", "secondary");
  calculate.type = "submit";
  const priorities = [["REQUEST_ORDER", "Ordem da lista"], ["EARLIEST_DEADLINE", "Prazo mais próximo"],
    ["SHORTEST_REMAINING", "Menor tempo restante"]];
  addShift(day);
  form.append(choice, field("priority", "Prioridade da alocação", { choices: priorities }),
    shifts, button("Adicionar dia", () => addShift()), calculate);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const data = new FormData(form);
    const orderIds = data.getAll("orderIds");
    const minutes = data.getAll("shiftMinutes");
    const reserved = data.getAll("shiftReservedMinutes");
    if (!orderIds.length) { output.textContent = "Selecione pelo menos uma ordem."; return; }
    calculate.disabled = true;
    output.textContent = "Calculando capacidade…";
    try {
      const availability = orderIds.flatMap(orderId => {
        const [{ value: earliestDate }, { value: latestDate }] = availabilityFields.get(orderId);
        return earliestDate || latestDate
          ? [{ orderId, ...(earliestDate && { earliestDate }), ...(latestDate && { latestDate }) }] : [];
      });
      const scenario = { orderIds, priority: data.get("priority"), ...(availability.length > 0 && { availability }), shifts: data.getAll("shiftDate").map((date, index) => ({
        date, minutes: Number(minutes[index]), ...(reserved[index] === "" ? {} : { reservedMinutes: Number(reserved[index]) }),
      })) };
      const { simulation } = await api("/api/planning/capacity", scenario);
      const total = simulation.total;
      output.replaceChildren(element("p", `${total.allocatedMinutes} min alocados de ${total.demandMinutes} min de demanda calculada. ${total.unscheduledMinutes} min ficaram sem alocação.`),
        makeTable(["Dia", "Capacidade em minutos", "Já comprometido", "Alocado na simulação", "Disponível"], simulation.shifts.map(shift => [
          shift.date, shift.capacityMinutes, shift.reservedMinutes ?? 0, shift.plannedMinutes, shift.availableMinutes,
        ])), makeTable(["Ordem", "Produto", "Data inicial", "Prazo final", "Previsto", "Realizado", "Restante", "Alocado", "Sem alocação", "Distribuição por dia"],
          simulation.orders.map(order => [order.id.slice(0, 8).toUpperCase(), order.sku, order.earliestDate ?? "—", order.latestDate ?? "—", order.plannedMinutes ?? "—",
            order.actualMinutes ?? "—", order.remainingMinutes ?? "—", order.scheduledMinutes ?? "—", order.unscheduledMinutes ?? "—",
            order.allocations.map(allocation => `${allocation.date} · ${allocation.minutes} min`).join(" / ") || "—"])));
      if (total.ordersWithoutRouting) output.append(element("p", `${total.ordersWithoutRouting} ordem(ns) sem roteiro ficaram fora do cálculo de demanda.`));
      if (total.ordersMissingDeadline) output.append(element("p", `${total.ordersMissingDeadline} ordem(ns) com demanda sem alocação até o prazo final.`));
      output.append(button("Baixar simulação em JSON", () => downloadJson(element, { schemaVersion: 1, scenario, simulation }, "simulacao-capacidade.json")));
    } catch (error) { output.textContent = error.message; }
    finally { calculate.disabled = false; }
  });
  section.append(element("p", "Informe a capacidade total e os minutos já comprometidos por dia. Empates seguem a ordem da lista."),
    form, output);
  return section;
}

export function renderProductionSchedule(registry, orders, { actor, api, element, button, field, makeTable, openOperationalForm }) {
  const scheduleUrl = "/api/planning/schedule";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Agenda de produção por recurso"));
  const resources = registry.resources;
  const resourceChoices = resources.map(resource => [resource.id, `${resource.code} · ${resource.name}`]);
  const planner = actor.role === "manufacturing_planner";
  const active = orders.filter(order => order.routing && ["DRAFT", "RELEASED"].includes(order.status));
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const reason = { name: "reason", label: "Justificativa" };
  if (actor.role === "manufacturing_manager") header.append(button("Cadastrar recurso", () => openOperationalForm("Cadastrar recurso de produção",
    "/api/planning/resources", [{ name: "code", label: "Código" }, { name: "name", label: "Nome" }])));
  if (planner && active.length && resources.length) header.append(button("Agendar etapa", () => openOperationalForm("Agendar etapa de produção", scheduleUrl, [
    { name: "step", label: "Ordem e etapa", unpack: true, options: { choices: active.flatMap(order => order.routing.steps.map(step => [
      JSON.stringify({ orderId: order.id, stepSequence: step.sequence }), `${order.sku} · ${order.id.slice(0, 8).toUpperCase()} · ${step.description}`,
    ])) } },
    { name: "resourceId", label: "Recurso", options: { choices: resourceChoices } },
    { name: "startsOn", label: "Data de início", options: { type: "date", value: today } },
    { name: "startsAt", label: "Hora de início", options: { type: "time" } },
    { name: "minutes", label: "Duração em minutos", options: { type: "number", min: 1 } }, reason,
  ], "Informe data e horário no fuso da filial.")));
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar agenda", "secondary");
  submit.type = "submit";
  form.append(field("from", "Data inicial", { type: "date", value: today }), field("to", "Data final", { type: "date", value: today }),
    field("resourceId", "Filtrar por recurso", { optional: true, choices: [["", "Todos"], ...resourceChoices] }),
    field("orderId", "UUID da ordem", { optional: true, maxLength: 36 }), field("sku", "SKU completo", { optional: true, maxLength: 80 }),
    field("stepSequence", "Sequência da etapa", { optional: true, type: "number", min: 1, max: 50, step: 1 }),
    field("stepDescription", "Trecho da descrição da etapa", { optional: true, maxLength: 160 }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("cancelledFrom", "Cancelados a partir de (data local)", { optional: true, type: "date" }),
    field("cancelledTo", "Cancelados até (data local)", { optional: true, type: "date" }),
    field("status", "Situação do horário", { optional: true, choices: [["", "Todas"], ["SCHEDULED", "Agendada"], ["CANCELLED", "Cancelada"]] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  async function loadPage(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando agenda…";
    try {
      const { slots, timeZone, nextCursor, summary, asOf } = await api(`${scheduleUrl}?${params}`);
      const dateTime = new Intl.DateTimeFormat("pt-BR", { timeZone, dateStyle: "short", timeStyle: "short" });
      const rows = slots.map(slot => {
        const order = element("details");
        order.append(element("summary", slot.orderId.slice(0, 8).toUpperCase()), element("p", `UUID da ordem: ${slot.orderId}`));
        return [order, slot.sku, slot.stepDescription, slot.resourceName,
          dateTime.format(new Date(slot.startsAt)), dateTime.format(new Date(slot.endsAt)),
          slot.status === "SCHEDULED" ? "Agendada" : "Cancelada", slot.cancelledAt ? dateTime.format(new Date(slot.cancelledAt)) : "—",
          ...(!asOf ? [planner && slot.status === "SCHEDULED" ? button("Cancelar horário", () => openOperationalForm("Cancelar horário",
            `${scheduleUrl}/${encodeURIComponent(slot.id)}/cancel`, [reason])) : "—"] : []),
        ];
      });
      output.replaceChildren(element("p", `Horários no fuso ${timeZone}.`));
      if (asOf) output.append(element("p", `Situação registrada até o fim de ${asOf} (UTC).`));
      if (summary) {
        const { scheduledCount, cancelledCount, reservedMinutes, resources } = summary;
        output.append(element("p", `${scheduledCount} horários agendados, ${cancelledCount} cancelados e ${reservedMinutes} minutos reservados no recorte.`));
        if (resources.length) {
          const breakdown = element("details");
          breakdown.append(element("summary", "Reservas por recurso"),
            makeTable(["Recurso", "Agendados", "Cancelados", "Minutos reservados"], resources.map(resource => [
              `${resource.resourceCode} · ${resource.resourceName}`, resource.scheduledCount, resource.cancelledCount, resource.reservedMinutes,
            ])));
          output.append(breakdown);
        }
      }
      output.append(rows.length ? makeTable(["Ordem", "Produto", "Etapa", "Recurso", "Início", "Fim", "Situação",
        "Cancelamento", ...(!asOf ? ["Ações"] : [])], rows)
        : element("p", "Nenhuma etapa no recorte consultado."));
      const controls = element("div", undefined, "filter");
      if (params.has("cursor")) {
        const firstPage = new URLSearchParams(params);
        firstPage.delete("cursor");
        controls.append(button("Primeira página da agenda", () => loadPage(firstPage)));
      }
      if (nextCursor) {
        const nextPage = new URLSearchParams(params);
        nextPage.set("cursor", nextCursor);
        controls.append(button("Próximos horários", () => loadPage(nextPage)));
      }
      const download = element("a", "Baixar página da agenda em JSON", "secondary");
      download.href = `${scheduleUrl}/export?${params}`;
      controls.append(download);
      output.append(controls);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("summary", "1");
    void loadPage(params);
  });
  section.append(header, form, output, renderProductionResourceRegistry(registry, { api, element, field, makeTable }));
  if (resourceChoices.length) section.append(renderResourceCalendar(resourceChoices, today, {
    actor, api, element, button, field, makeTable, openOperationalForm,
  }));
  if (active.length && resources.length) section.append(renderScheduleSuggestion(active, resourceChoices, today, {
    actor, api, element, button, field, openOperationalForm,
  }), renderScheduleSimulation(active, resourceChoices, today, {
    api, element, field, makeTable,
  }));
  if (registry.truncated) section.append(element("p", "A lista de recursos apresenta um recorte do cadastro."));
  return section;
}

function renderProductionResourceRegistry(registry, { api, element, field, makeTable }) {
  const path = "/api/planning/resources";
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar recursos", "secondary");
  submit.type = "submit";
  form.append(field("q", "Nome ou código do recurso", { optional: true, maxLength: 160 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  function show({ resources, truncated }, query = "") {
    const download = element("a", "Baixar recursos de produção em JSON", "secondary");
    download.href = `${path}/export${query}`;
    output.replaceChildren(resources.length ? makeTable(["Código", "Recurso"], resources.map(resource => [resource.code, resource.name]))
      : element("p", "Nenhum recurso neste recorte."), download);
    status.textContent = truncated ? "Exibindo os primeiros 100 recursos deste recorte." : `Recursos exibidos: ${resources.length}.`;
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const term = new FormData(form).get("q").trim();
    const query = term ? `?${new URLSearchParams({ q: term })}` : "";
    submit.disabled = true;
    try {
      show(await api(`${path}${query}`), query);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  show(registry);
  details.append(element("summary", "Cadastro de recursos de produção"), form, status, output);
  return details;
}

function renderResourceCalendar(resourceChoices, today, { actor, api, element, button, field, makeTable, openOperationalForm }) {
  const path = "/api/planning/resource-calendar";
  const weeklyPath = `${path}/weekly`;
  const weekdays = ["Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado", "Domingo"];
  const details = element("details", undefined, "accounting-section");
  details.append(element("summary", "Calendário operacional dos recursos"));
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar calendário", "secondary");
  submit.type = "submit";
  form.append(field("resourceId", "Recurso", { choices: resourceChoices }),
    field("from", "Data inicial", { type: "date", value: today }), field("to", "Data final", { type: "date", value: today }),
    field("weekday", "Dia das regras semanais", { optional: true,
      choices: [["", "Todos"], ...weekdays.map((name, index) => [String(index + 1), name])] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  async function load(selection, weeklySelection) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando calendário…";
    try {
      const [{ days, timeZone }, { rules, total, nextCursor }] = await Promise.all([
        api(`${path}?${selection}`), api(`${weeklyPath}?${weeklySelection}`),
      ]);
      output.replaceChildren(element("p", `Horários no fuso ${timeZone}. A configuração por data tem prioridade sobre a regra semanal.`),
        element("h4", "Datas configuradas"),
        days.length ? makeTable(["Data", "Situação", "Abertura", "Fechamento", "Revisão", "Justificativa"], days.map(day => [
          day.date, day.status === "OPEN" ? "Aberto" : "Fechado", day.opensAt ?? "—", day.closesAt ?? "—", day.revision, day.reason,
        ])) : element("p", "Nenhum dia configurado neste período."), element("h4", "Regras semanais"),
        rules.length ? makeTable(["Dia da semana", "Vigência a partir de", "Situação", "Abertura", "Fechamento", "Revisão", "Justificativa"], rules.map(rule => [
          weekdays[rule.weekday - 1], rule.effectiveFrom, rule.status === "OPEN" ? "Aberto" : "Fechado", rule.opensAt ?? "—", rule.closesAt ?? "—",
          rule.revision, rule.reason,
        ])) : element("p", "Nenhuma regra semanal no recorte."));
      output.append(element("p", `${total} revisões semanais no recorte.`));
      const visit = cursor => {
        const next = new URLSearchParams(weeklySelection);
        if (cursor) next.set("cursor", cursor);
        else next.delete("cursor");
        void load(selection, next);
      };
      if (weeklySelection.has("cursor")) output.append(button("Primeira página de regras", () => visit()));
      if (nextCursor) output.append(button("Próximas regras", () => visit(nextCursor)));
      const download = element("a", "Baixar datas configuradas em JSON", "secondary");
      download.href = `${path}/export?${selection}`;
      const weeklyDownload = element("a", "Baixar regras semanais em JSON", "secondary");
      weeklyDownload.href = `${weeklyPath}/export?${weeklySelection}`;
      output.append(download, weeklyDownload);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = new URLSearchParams(new FormData(form));
    const weekday = selection.get("weekday");
    selection.delete("weekday");
    const weeklySelection = new URLSearchParams({ resourceId: selection.get("resourceId"), limit: "25" });
    if (weekday) weeklySelection.set("weekday", weekday);
    void load(selection, weeklySelection);
  });
  details.append(form, output);
  if (actor.role === "manufacturing_manager") {
    const controls = element("div", undefined, "filter");
    const reason = { name: "reason", label: "Justificativa", options: { maxLength: 400 } };
    for (const [status, label] of [["OPEN", "Definir horário operacional"], ["CLOSED", "Fechar dia no calendário"]]) {
      const fields = [{ name: "resourceId", label: "Recurso", options: { choices: resourceChoices } },
        { name: "date", label: "Data", options: { type: "date", value: today } }];
      if (status === "OPEN") fields.push({ name: "opensAt", label: "Abertura", options: { type: "time" } },
        { name: "closesAt", label: "Fechamento (HH:mm)", options: { placeholder: "17:00", maxLength: 5 } });
      controls.append(button(label, () => openOperationalForm(label, path, [...fields, reason], "", { status })));
    }
    for (const [status, label] of [["OPEN", "Definir horário semanal"], ["CLOSED", "Fechar dia da semana"]]) {
      const fields = [{ name: "resourceId", label: "Recurso", options: { choices: resourceChoices } },
        { name: "weekdayChoice", label: "Dia da semana", unpack: true, options: { choices: weekdays.map((name, index) => [JSON.stringify({ weekday: index + 1 }), name]) } },
        { name: "effectiveFrom", label: "Vigência a partir de", options: { type: "date", value: today } }];
      if (status === "OPEN") fields.push({ name: "opensAt", label: "Abertura", options: { type: "time" } },
        { name: "closesAt", label: "Fechamento (HH:mm)", options: { placeholder: "17:00", maxLength: 5 } });
      controls.append(button(label, () => openOperationalForm(label, weeklyPath, [...fields, reason], "Datas configuradas individualmente têm prioridade.", { status })));
    }
    details.prepend(details.firstChild, controls);
  }
  return details;
}

function renderScheduleSimulation(orders, resourceChoices, today, { api, element, field, makeTable }) {
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "accounting-section");
  const output = element("div");
  const priority = element("p");
  const submit = element("button", "Simular sequência", "secondary");
  submit.type = "submit";
  output.setAttribute("aria-live", "polite");
  priority.setAttribute("aria-live", "polite");
  const steps = orders.flatMap(order => order.routing.steps.map(step => ({
    orderId: order.id, stepSequence: step.sequence, minutes: step.durationMinutes,
    label: `${order.sku} · ${order.id.slice(0, 8).toUpperCase()} · ${step.description}`,
  }))).filter(step => step.minutes <= 1440);
  const selections = new Map(steps.map((step, index) => [String(index), step]));
  const queue = new Set();
  if (!steps.length) {
    details.append(element("summary", "Simular agenda de várias ordens"), element("p", "Nenhuma etapa com duração de até um dia."));
    return details;
  }
  const requests = field("requests", "Etapas em ordem de seleção", { checklist: [...selections].map(([index, step]) => [
    index, `${step.label} · ${step.minutes} min`,
  ]) });
  requests.addEventListener("change", event => {
    if (event.target.checked) queue.add(event.target.value);
    else queue.delete(event.target.value);
    priority.textContent = [...queue].map((index, position) => `${position + 1}. ${selections.get(index).label}`).join(" / ");
  });
  form.append(requests, priority, field("resourceIds", "Recursos candidatos", { checklist: resourceChoices }),
    field("from", "Data inicial", { type: "date", value: today }), field("to", "Data final", { type: "date", value: today }),
    field("dayStartsAt", "Início da janela diária", { type: "time", value: "08:00" }),
    field("dayEndsAt", "Fim da janela diária", { type: "time", value: "18:00" }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const resourceIds = fields.getAll("resourceIds");
    if (!queue.size || queue.size > 12 || !resourceIds.length || resourceIds.length > 12) {
      output.textContent = "Selecione de 1 a 12 etapas e de 1 a 12 recursos.";
      return;
    }
    submit.disabled = true;
    output.textContent = "Calculando sequência…";
    try {
      const ranked = [...queue].map(index => selections.get(index));
      const { simulation } = await api("/api/planning/schedule/simulation", {
        resourceIds, from: fields.get("from"), to: fields.get("to"), dayStartsAt: fields.get("dayStartsAt"), dayEndsAt: fields.get("dayEndsAt"),
        requests: ranked.map(({ orderId, stepSequence, minutes }) => ({ orderId, stepSequence, minutes })),
      });
      output.replaceChildren(element("p", `${simulation.scheduledCount} sugestões e ${simulation.unscheduledCount} etapas sem encaixe · ${simulation.timeZone}.`),
        makeTable(["Prioridade", "Etapa", "Minutos", "Sugestão"], simulation.results.map((entry, index) => {
          const slot = entry.suggestion;
          return [index + 1, ranked[index].label, entry.minutes, slot ? `${slot.resourceCode} · ${slot.startsOn} às ${slot.startsAt}` : "Sem horário nesta janela"];
        })));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element("summary", "Simular agenda de várias ordens"),
    element("p", "A simulação usa a duração do roteiro. A prioridade segue a ordem de seleção e nenhuma etapa é agendada automaticamente."), form, output);
  return details;
}

function renderScheduleSuggestion(orders, resourceChoices, today, { actor, api, element, button, field, openOperationalForm }) {
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "accounting-section");
  const output = element("div");
  const submit = element("button", "Buscar horário", "secondary");
  submit.type = "submit";
  output.setAttribute("aria-live", "polite");
  form.append(field("step", "Ordem e etapa", { choices: orders.flatMap(order => order.routing.steps.map(step => [
    JSON.stringify({ orderId: order.id, stepSequence: step.sequence }),
    `${order.sku} · ${order.id.slice(0, 8).toUpperCase()} · ${step.description}`,
  ])) }), field("resourceIds", "Recursos candidatos", { checklist: resourceChoices }),
  field("from", "Data inicial", { type: "date", value: today }), field("to", "Data final", { type: "date", value: today }),
  field("dayStartsAt", "Início da janela diária", { type: "time", value: "08:00" }),
  field("dayEndsAt", "Fim da janela diária", { type: "time", value: "18:00" }),
  field("minutes", "Duração em minutos", { type: "number", min: 1, max: 1440 }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const { orderId, stepSequence } = JSON.parse(fields.get("step"));
    const resourceIds = fields.getAll("resourceIds");
    if (!resourceIds.length || resourceIds.length > 12) {
      output.textContent = "Selecione de 1 a 12 recursos.";
      return;
    }
    submit.disabled = true;
    output.textContent = "Buscando horários disponíveis…";
    try {
      const { preview } = await api("/api/planning/schedule/suggestion", {
        orderId, stepSequence, resourceIds, from: fields.get("from"), to: fields.get("to"),
        dayStartsAt: fields.get("dayStartsAt"), dayEndsAt: fields.get("dayEndsAt"), minutes: Number(fields.get("minutes")),
      });
      const slot = preview.suggestion;
      if (!slot) {
        output.textContent = "Nenhum horário disponível na janela escolhida.";
        return;
      }
      output.replaceChildren(element("p", `${slot.resourceCode} · ${slot.resourceName} · ${slot.startsOn} às ${slot.startsAt} · ${slot.minutes} min · ${preview.timeZone}`));
      if (actor.role === "manufacturing_planner") output.append(button("Agendar horário sugerido", () => openOperationalForm("Confirmar agendamento",
        "/api/planning/schedule", [{ name: "reason", label: "Justificativa" }],
        "A disponibilidade é conferida novamente ao salvar.", {
          orderId, stepSequence, resourceId: slot.resourceId, startsOn: slot.startsOn, startsAt: slot.startsAt, minutes: slot.minutes,
        })));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element("summary", "Sugerir próximo horário livre"), form, output);
  return details;
}
export function renderDispatchPacking(order, lines, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const salePath = `/api/sales/${encodeURIComponent(order.id)}`;
  const path = `${salePath}/dispatch-packing`;
  const details = element("details", undefined, "accounting-section");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { VERIFIED: "Conferida", CANCELLED: "Cancelada", SHIPPED: "Expedida" };
  const filters = element("form", undefined, "filter");
  const consult = element("button", "Consultar conferências", "secondary");
  consult.type = "submit";
  filters.append(field("status", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }),
    field("shipmentId", "Identificador completo da expedição", { optional: true, maxLength: 120 }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }),
    field("sku", "SKU completo", { optional: true, maxLength: 120 }),
    field("lotCode", "Código completo do lote", { optional: true, maxLength: 80 }),
    field("asOf", "Situação até o fim da data UTC", { type: "date", optional: true }), consult);
  details.append(element("summary", "Conferência antes da expedição"), filters, output);
  const warehouse = actor.role === "warehouse";
  let activeQuery = new URLSearchParams({ limit: "100" });
  async function refresh(query = activeQuery) {
    if (details.dataset.loading) return;
    details.dataset.loading = "true";
    consult.disabled = true;
    output.textContent = "Consultando conferências…";
    try {
      const { plans, filteredCount, nextCursor } = await api(`${path}?${query}`);
      const historical = query.has("asOf");
      const canEdit = !historical && warehouse && ["CONFIRMED", "PARTIALLY_SHIPPED"].includes(order.status);
      const rows = plans.map(plan => {
        const controls = element("div", undefined, "filter");
        if (canEdit && plan.status === "VERIFIED") {
          const items = plan.items.map(({ allocationId, sku, positionId, quantity }) => ({ allocationId, sku, positionId, quantity }));
          controls.append(button("Expedir itens conferidos", () => openOperationalForm("Expedir itens conferidos", `${salePath}/actions/ship`, [],
            `Confirme a expedição ${plan.shipmentId} com a conferência ${plan.reference}.`, { shipmentId: plan.shipmentId, items })),
          button("Cancelar conferência", () => openOperationalForm("Cancelar conferência", `${path}/${encodeURIComponent(plan.id)}/cancel`,
            [{ name: "reason", label: "Justificativa", options: { maxLength: 400 } }])));
        }
        return [plan.shipmentId, plan.reference, statuses[plan.status], plan.items.map(({ sku, lotCode, quantity }) =>
          `${[sku, lotCode].filter(Boolean).join(" · ")} × ${quantity}`).join(" / "), activityDate(plan.createdAt), plan.cancelReason ?? plan.reason, controls];
      });
      output.replaceChildren();
      if (historical) output.append(element("p", `Situação ao fim de ${query.get("asOf")} (UTC).`));
      if (canEdit && lines.length) output.append(renderForm());
      output.append(rows.length ? makeTable(["Expedição", "Referência", "Situação", "Itens", "Conferida em", "Justificativa", "Ações"], rows)
        : element("p", "Nenhuma conferência neste recorte do pedido."));
      output.append(element("p", `${filteredCount} conferência(s) no recorte inteiro.`));
      const download = element("a", "Baixar conferências de embalagem em JSON", "secondary");
      download.href = `${path}/export?${query}`;
      const navigation = element("div", undefined, "filter");
      if (query.has("cursor")) navigation.append(button("Primeira página", () => moveTo(query)));
      if (nextCursor) navigation.append(button("Próxima página", () => moveTo(query, nextCursor)));
      navigation.append(download);
      output.append(navigation);
      activeQuery = query;
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { consult.disabled = false; delete details.dataset.loading; }
  }
  function moveTo(query, cursor) {
    const params = new URLSearchParams(query);
    if (cursor) params.set("cursor", cursor);
    else params.delete("cursor");
    return refresh(params);
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "100");
    void refresh(params);
  });
  function renderForm() {
    const panel = element("details");
    const form = element("form", undefined, "accounting-section");
    const status = element("p");
    status.setAttribute("role", "status");
    const submit = element("button", "Registrar conferência", "secondary");
    submit.type = "submit";
    form.append(field("shipmentId", "Identificador da futura expedição", { maxLength: 120 }), field("reference", "Referência da conferência", { maxLength: 120 }),
      ...lines.map(line => field("quantity", `${line.label} · saldo ${line.available}`, { type: "number", value: 0, min: 0, max: line.available })),
      field("reason", "Justificativa", { maxLength: 400 }), submit, status);
    panel.append(element("summary", "Conferir itens reservados"), form);
    const keys = new Map();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(form);
      const items = data.getAll("quantity").map((quantity, index) => {
        const { allocationId, sku, positionId } = lines[index];
        return { allocationId, sku, positionId, quantity: Number(quantity) };
      }).filter(item => item.quantity > 0);
      if (!items.length) { status.textContent = "Informe a quantidade conferida de pelo menos um item."; return; }
      const payload = { shipmentId: data.get("shipmentId").trim(), reference: data.get("reference").trim(), reason: data.get("reason").trim(), items };
      const signature = JSON.stringify(payload);
      if (!keys.has(signature)) keys.set(signature, crypto.randomUUID());
      submit.disabled = true;
      try { await api(path, payload, keys.get(signature)); await moveTo(activeQuery); }
      catch (error) { status.textContent = error.message; submit.disabled = false; }
    });
    return panel;
  }
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
  return details;
}

export function renderShipmentBillingCoverage(order, { api, element, field, makeTable }) {
  const section = element("section");
  section.append(element("h3", "Faturamento por expedição"));
  const statuses = { BILLED: "Faturado", PARTIALLY_BILLED: "Faturado em parte", UNBILLED: "A faturar", DIVERGENT: "Divergente" };
  const returnStatuses = { CONSISTENT: "Coerente", INVOICE_MISSING: "Fatura ausente",
    SKU_NOT_BILLED: "SKU sem faturamento nesta expedição", EXCESS_RETURN: "Quantidade devolvida excede a faturada" };
  for (const shipment of order.shipments) {
    const path = `/api/sales/${encodeURIComponent(order.id)}/shipments/${encodeURIComponent(shipment.id)}/billing-coverage`;
    const details = element("details", undefined, "accounting-section");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar faturamento", "secondary");
    submit.type = "submit";
    form.append(field("sku", "SKU completo", { optional: true, maxLength: 120 }),
      field("billingStatus", "Situação", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }), submit);
    details.append(element("summary", `Expedição ${shipment.id}`), form, output);
    async function load(params = new URLSearchParams()) {
      if (submit.disabled) return;
      submit.disabled = true;
      output.textContent = "Consultando faturamento…";
      try {
        const query = new URLSearchParams(params);
        query.set("returnReconciliation", "1");
        const { items, invoices, returns, filteredCount, returnReconciliation } = await api(`${path}?${query}`);
        const download = element("a", "Baixar cobertura em JSON", "secondary");
        download.href = `${path}?${new URLSearchParams([...query, ["download", "1"]])}`;
        const references = records => records.map(record => record.id).join(", ") || "—";
        output.replaceChildren(items.length ? makeTable(["SKU", "Expedido", "Faturado", "Devolvido", "A faturar", "Situação"], items.map(row =>
          [row.sku, row.shippedQuantity, row.billedQuantity, row.returnedQuantity, row.unbilledQuantity, statuses[row.status]]))
          : element("p", "Nenhum SKU neste recorte."),
        makeTable(["Faturas", "Devoluções"], [[references(invoices), references(returns)]]));
        if (returnReconciliation.length) {
          output.append(element("h4", "Conferência de devoluções por fatura"),
            makeTable(["Fatura", "SKU", "Faturado", "Devolvido", "Quantidade líquida", "Situação", "Devoluções"],
              returnReconciliation.map(row => [row.invoiceId ?? "—", row.sku, row.billedQuantity, row.returnedQuantity, row.netQuantity,
                returnStatuses[row.status], row.returnIds.join(", ") || "—"])));
        }
        output.append(download);
        if (filteredCount !== undefined) output.prepend(element("p", `${filteredCount} SKUs no recorte.`));
        details.dataset.loaded = "true";
      } catch (error) { output.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      void load(params);
    });
    section.append(details);
  }
  return section;
}

export function renderShipmentPackaging(order, { actor, api, element, field, makeTable, activityDate }) {
  const section = element("section");
  section.append(element("h3", "Embalagens por expedição"));
  const kinds = { BOX: "Caixa", PALLET: "Palete", BAG: "Saco", OTHER: "Outro" };
  const itemLabel = item => [item.sku, item.lotCode].filter(Boolean).join(" · ");
  const itemSummary = items => items.map(item => `${itemLabel(item)} × ${item.quantity}`).join(" / ");
  for (const shipment of order.shipments) {
    const shipmentPath = `/api/sales/${encodeURIComponent(order.id)}/shipments/${encodeURIComponent(shipment.id)}`;
    const path = `${shipmentPath}/packages`;
    const details = element("details", undefined, "accounting-section");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    details.append(element("summary", `Expedição ${shipment.id}`), output);
    async function refresh(cursor) {
      if (details.dataset.loading) return;
      details.dataset.loading = "true";
      output.textContent = "Consultando embalagens…";
      try {
        const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
        const { packages, remainingItems, nextCursor } = await api(path + query);
        output.replaceChildren(packages.length ? makeTable(["Volume", "Tipo", "Itens", "Data", "Responsável", "Justificativa"], packages.map(record => [
          record.reference, kinds[record.kind] ?? record.kind, itemSummary(record.items), activityDate(record.createdAt), record.createdBy, record.reason,
        ])) : element("p", cursor ? "Nenhum volume após esta posição." : "Nenhuma embalagem registrada nesta expedição."));
        output.append(element("p", remainingItems.length ? `Sem volume registrado · ${itemSummary(remainingItems)}` : "Todos os itens expedidos têm volume registrado."));
        if (actor.role === "warehouse" && remainingItems.length) output.append(renderPackageForm(remainingItems));
        const download = element("a", "Baixar página de embalagens em JSON", "secondary");
        download.href = `${path}/export${query}`;
        const dossier = element("a", "Baixar dossiê da expedição em JSON", "secondary");
        dossier.href = `${shipmentPath}/export`;
        const downloads = element("div", undefined, "filter");
        for (const [label, target] of [
          ...(cursor ? [["Primeira página de embalagens", undefined]] : []),
          ...(nextCursor ? [["Próximas embalagens", nextCursor]] : []),
        ]) {
          const navigation = element("button", label, "secondary");
          navigation.type = "button";
          navigation.addEventListener("click", () => void refresh(target));
          downloads.append(navigation);
        }
        downloads.append(download, dossier);
        output.append(downloads);
        details.dataset.loaded = "true";
      } catch (error) { output.textContent = error.message; }
      finally { delete details.dataset.loading; }
    }
    function renderPackageForm(remainingItems) {
      const panel = element("details");
      const form = element("form", undefined, "accounting-section");
      const error = element("p");
      error.setAttribute("role", "status");
      const submit = element("button", "Registrar volume", "secondary");
      submit.type = "submit";
      form.append(field("reference", "Identificação do volume", { maxLength: 120 }), field("kind", "Tipo da embalagem", { choices: Object.entries(kinds) }),
        ...remainingItems.map(item => field("quantity", `${itemLabel(item)} · saldo ${item.quantity}`, { type: "number", min: 0, max: item.quantity, value: 0 })),
        field("reason", "Justificativa", { maxLength: 400 }), submit, error);
      panel.append(element("summary", "Registrar volume conferido"), form);
      const keys = new Map();
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const data = new FormData(form);
        const items = data.getAll("quantity").map((quantity, index) => {
          const { sku, lotCode } = remainingItems[index];
          return { sku, quantity: Number(quantity), ...(lotCode ? { lotCode } : {}) };
        }).filter(item => item.quantity > 0);
        if (!items.length) { error.textContent = "Informe a quantidade de pelo menos um item."; return; }
        const payload = { reference: data.get("reference").trim(), kind: data.get("kind"), items, reason: data.get("reason").trim() };
        const signature = JSON.stringify(payload);
        if (!keys.has(signature)) keys.set(signature, crypto.randomUUID());
        submit.disabled = true;
        try { await api(path, payload, keys.get(signature)); await refresh(); }
        catch (failure) { error.textContent = failure.message; submit.disabled = false; }
      });
      return panel;
    }
    details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
    section.append(details);
  }
  return section;
}
