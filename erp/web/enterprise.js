export function renderHr(container, { data, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = "/api/hr";
  const { teams, positions } = data;
  const manager = actor.role === "hr_manager";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Equipes e posições"));
  const controls = element("div", undefined, "filter");
  const teamChoices = teams.map(team => [team.id, team.name]);
  const positionChoices = positions.map(position => [position.id, `${position.title} · ${teams.find(team => team.id === position.teamId)?.name ?? ""}`]);
  if (manager) {
    controls.append(button("Cadastrar equipe", () => openOperationalForm("Cadastrar equipe", `${base}/teams`, [{ name: "name", label: "Nome da equipe" }])));
    if (teams.length) controls.append(button("Cadastrar posição", () => openOperationalForm("Cadastrar posição", `${base}/positions`, [
      { name: "teamId", label: "Equipe", options: { choices: teamChoices } }, { name: "title", label: "Título da posição" },
      { name: "supervisorPositionId", label: "Posição superior", options: { choices: [["", "Sem posição superior"], ...positionChoices], optional: true } },
    ])));
    if (positions.length) controls.append(button("Cadastrar colaborador", () => openOperationalForm("Cadastrar colaborador", `${base}/collaborators`, [
      { name: "code", label: "Código interno" }, { name: "name", label: "Nome profissional" },
      { name: "positionId", label: "Posição inicial", options: { choices: positionChoices } },
      { name: "startsOn", label: "Início da atribuição", options: { type: "date" } },
    ])));
  }
  heading.append(controls);
  container.replaceChildren(heading);
  if (teams.length) {
    const form = element("form", undefined, "filter");
    const submit = element("button", "Consultar posições", "secondary");
    submit.type = "submit";
    form.append(field("teamId", "Equipe", { choices: [["", "Todas"], ...teamChoices], optional: true }),
      field("title", "Trecho do título da posição", { optional: true, maxLength: 160 }),
      field("supervisorPositionId", "Posição superior direta", { choices: [["", "Todas"], ...positionChoices], optional: true }),
      submit);
    const status = element("p");
    status.setAttribute("role", "status");
    const output = element("div");
    const download = element("a", "Baixar posições em JSON", "secondary");
    function show(selectedTeams, records, query = "") {
      download.href = `${base}/positions/export${query}`;
      output.replaceChildren(makeTable(["Equipe", "Posições"], selectedTeams.map(team => [
        team.name, records.filter(position => position.teamId === team.id).map(position => position.title).join(" · ") || "—",
      ])));
    }
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      const teamId = params.get("teamId");
      const query = params.size ? `?${params}` : "";
      submit.disabled = true;
      status.textContent = "Consultando posições…";
      try {
        const { positions: records } = await api(`${base}/positions${query}`);
        const narrowed = params.has("title") || params.has("supervisorPositionId");
        const matchedTeams = new Set(records.map(position => position.teamId));
        show(teams.filter(team => (!teamId || team.id === teamId) && (!narrowed || matchedTeams.has(team.id))), records, query);
        status.textContent = `Posições exibidas: ${records.length}.`;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
    show(teams, positions);
    container.append(form, status, output, download);
  }
  else container.append(element("p", "Nenhuma equipe cadastrada nesta filial.", "empty"));
  const section = element("section", undefined, "accounting-section");
  section.append(element("h2", "Colaboradores e atribuições"));
  const assignmentStatuses = { ACTIVE: "Vigente", ENDED: "Encerrada", SCHEDULED: "Agendada" };
  const collaboratorRow = (collaborator, referenceDate) => {
    const activeAssignment = collaborator.assignments.find(assignment => assignment.status === "ACTIVE");
    const openAssignment = collaborator.assignments.find(assignment => assignment.endsOn == null);
    const actions = element("div", undefined, "filter");
    if (manager && openAssignment && !referenceDate) {
      for (const [action, title] of [["transfer", "Transferir posição"], ["end", "Encerrar atribuição"]]) {
        const choices = positionChoices.filter(([id]) => id !== openAssignment.positionId);
        if (action === "transfer" && !choices.length) continue;
        const fields = [{ name: "effectiveOn", label: "Data efetiva", options: { type: "date" } }, { name: "reason", label: "Motivo profissional" }];
        if (action === "transfer") fields.unshift({ name: "positionId", label: "Nova posição", options: { choices } });
        actions.append(button(title, () => openOperationalForm(title, `${base}/collaborators/${encodeURIComponent(collaborator.id)}/actions/${action}`, fields)));
      }
    }
    const detail = element("details");
    detail.append(element("summary", "Atribuições"), makeTable(["Posição", "Desde", "Até", "Situação", "Motivo"], collaborator.assignments.map(item => [
      positions.find(position => position.id === item.positionId)?.title ?? "—", item.startsOn, item.endsOn ?? "Em aberto",
      assignmentStatuses[item.status], item.endReason ?? "—",
    ])));
    const dossier = element("a", `Baixar dossiê de ${collaborator.code} em JSON`);
    const dossierQuery = referenceDate ? `?${new URLSearchParams({ asOf: referenceDate })}` : "";
    dossier.href = `${base}/collaborators/${encodeURIComponent(collaborator.id)}/export${dossierQuery}`;
    detail.append(dossier);
    return [collaborator.code, collaborator.name, positions.find(position => position.id === activeAssignment?.positionId)?.title ?? "—",
      detail, ...(manager && !referenceDate ? [actions] : [])];
  };
  const filters = element("form", undefined, "filter");
  const search = element("button", "Consultar colaboradores", "secondary");
  search.type = "submit";
  filters.append(field("code", "Código interno exato", { optional: true, maxLength: 32 }),
    field("name", "Trecho do nome profissional", { optional: true, maxLength: 160 }),
    field("asOf", "Data de referência da lotação", { optional: true, type: "date" }),
    field("teamId", "Equipe da atribuição vigente", { choices: [["", "Todas"], ...teamChoices], optional: true }),
    field("positionId", "Posição da atribuição vigente", { choices: [["", "Todas"], ...positionChoices], optional: true }),
    field("assignmentStatus", "Situação da atribuição", { choices: [["", "Todas"],
      ["ASSIGNED", "Com atribuição vigente"], ["UNASSIGNED", "Sem atribuição vigente"]], optional: true }), search);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const records = element("div");
  const pageSize = "50";
  const firstPage = new URLSearchParams({ limit: pageSize });
  function showCollaborators({ collaborators: matches, total, nextCursor, asOf }, params) {
    const referenceDate = params.has("asOf") ? asOf : null;
    records.replaceChildren(matches.length ? makeTable(["Código", "Nome profissional", "Posição vigente", "Histórico",
      ...(manager && !referenceDate ? ["Ações"] : [])],
      matches.map(collaborator => collaboratorRow(collaborator, referenceDate)))
      : element("p", "Nenhum colaborador no recorte desta filial.", "empty"));
    if (referenceDate) records.prepend(element("p", `Vigência em ${referenceDate}, conforme as atribuições registradas atualmente.`));
    notice.textContent = total === undefined ? `Colaboradores exibidos: ${matches.length}.`
      : `${total} colaboradores no recorte. ${matches.length} nesta página.`;
    const navigation = element("div", undefined, "filter");
    if (params.has("cursor")) navigation.append(button("Primeira página", () => {
      const previous = new URLSearchParams(params);
      previous.delete("cursor");
      void load(previous);
    }));
    if (nextCursor) navigation.append(button("Próxima página", () => {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      void load(next);
    }));
    if (navigation.childElementCount) records.append(navigation);
  }
  async function load(params) {
    if (search.disabled) return;
    search.disabled = true;
    try {
      const result = await api(`${base}/registry?${params}`);
      showCollaborators(result, params);
    } catch (error) { notice.textContent = error.message; }
    finally { search.disabled = false; }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", pageSize);
    void load(params);
  });
  showCollaborators(data, firstPage);
  section.append(filters, notice, records);
  container.append(section);
}

export function renderTransport(container, { data, actor, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney }) {
  const base = "/api/transport/records";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Transporte da filial"));
  let register;
  if (actor.role === "transport_dispatcher" && data.shipments.length && data.carriers.length) {
    register = button("Registrar transporte", () => openOperationalForm("Registrar transporte", base, [
      { name: "shipment", unpack: true, label: "Expedição da filial", options: { choices: data.shipments.map(shipment => [
        JSON.stringify({ saleId: shipment.saleId, shipmentId: shipment.shipmentId }), `${shipment.shipmentId} · pedido ${shipment.saleId.slice(0, 8)}`,
      ]) } },
      { name: "carrierId", label: "Transportadora cadastrada", options: { choices: data.carriers.map(carrier => [carrier.id, carrier.name]) } },
      { name: "promisedDeliveryOn", label: "Data prometida de entrega", options: { type: "date", optional: true } },
    ]));
    heading.append(register);
  }
  const states = { READY: "Aguardando despacho", DISPATCHED: "Em trânsito", DELIVERED: "Entregue" };
  const labels = { dispatch: "Despachar", deliver: "Registrar entrega", occurrence: "Registrar ocorrência" };
  const occurrences = { DELAY: "Atraso", DAMAGE: "Avaria", DELIVERY_ATTEMPT: "Tentativa de entrega", OTHER: "Outra ocorrência" };
  const toRow = (record, asOf) => {
    const path = `${base}/${encodeURIComponent(record.id)}`;
    const tools = element("div", undefined, "filter");
    tools.append(historyControl(element, api, asOf ? `${path}?${new URLSearchParams({ asOf })}` : path, "record", value => {
      const detail = element("div");
      detail.append(element("p", `Entrega prometida: ${value.promisedDeliveryOn ?? "Sem prazo informado"}`),
        makeTable(["Evento", "Data", "Registro"], value.history.map(event => [
          labels[event.action] ?? "Registro inicial", activityDate(event.occurredAt), [occurrences[event.occurrenceType], event.reason].filter(Boolean).join(" · ") || "—",
        ])));
      return detail;
    }));
    const allowed = asOf ? [] : actor.role === "transport_dispatcher" && record.status === "READY" ? ["dispatch"] :
      actor.role === "transport_receiver" && record.status === "DISPATCHED" ? ["occurrence", "deliver"] : [];
    for (const action of allowed) {
      const fields = [{ name: "reason", label: "Registro da operação", options: { maxLength: 400 } }];
      if (action === "occurrence") fields.unshift({ name: "occurrenceType", label: "Ocorrência", options: { choices: Object.entries(occurrences) } });
      tools.append(button(labels[action], () => openOperationalForm(labels[action], `${path}/actions/${action}`, fields)));
    }
    return [record.shipmentId, record.carrierName, states[record.status], activityDate(record.shippedAt), record.promisedDeliveryOn ?? "—", tools];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar transportes", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação do transporte", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("carrierId", "UUID da transportadora", { optional: true, maxLength: 36 }),
    field("saleId", "UUID do pedido de venda", { optional: true, maxLength: 36 }),
    field("promiseStatus", "Prazo de entrega", { optional: true, choices: [
      ["", "Todos"], ["WITH_PROMISE", "Prazo informado"], ["NO_PROMISE", "Sem prazo informado"],
    ] }),
    field("promisedFrom", "Entrega prometida a partir de", { type: "date", optional: true }),
    field("promisedTo", "Entrega prometida até", { type: "date", optional: true }),
    field("occurrenceType", "Tipo de ocorrência", { optional: true, choices: [["", "Todos"], ...Object.entries(occurrences)] }),
    field("occurrenceFrom", "Ocorrência a partir de (UTC)", { type: "date", optional: true }),
    field("occurrenceTo", "Ocorrência até (UTC)", { type: "date", optional: true }),
    field("asOf", "Situação até (UTC)", { type: "date", optional: true }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const output = element("div");
  function show({ records, total, nextCursor, asOf }, params) {
    if (register) register.hidden = Boolean(asOf);
    const download = element("a", "Baixar registros de transporte em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    output.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []), records.length
      ? makeTable(["Expedição", "Transportadora", "Situação", "Saída do estoque", "Entrega prometida", asOf ? "Histórico" : "Ações"],
        records.map(record => toRow(record, asOf)))
      : element("p", "Nenhum transporte neste recorte da filial.", "empty"), download);
    status.textContent = `${total} transportes no recorte.`;
    const visit = cursor => {
      const target = new URLSearchParams(params);
      if (cursor) target.set("cursor", cursor);
      else target.delete("cursor");
      void load(target);
    };
    if (params.has("cursor")) output.append(button("Primeira página", () => visit()));
    if (nextCursor) output.append(button("Próxima página", () => visit(nextCursor)));
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Consultando transportes…";
    try {
      show(await api(`${base}?${params}`), params);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams({ limit: "50" });
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    void load(params);
  });
  show(data, new URLSearchParams({ limit: "50" }));
  container.replaceChildren(heading, form, status, output);
  if (actor.role === "transport_dispatcher" && !data.carriers.length) container.append(element("p", "Cadastre a transportadora como fornecedor ativo para vinculá-la a uma expedição."));
  container.append(renderTransportLoads(data.loads, data.loadRecords, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney }));
}

function renderTransportLoads(registry, eligibility, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate, accountingMoney }) {
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Cargas da filial"));
  const dispatcher = actor.role === "transport_dispatcher";
  const base = "/api/transport/loads";
  const carriers = new Map();
  for (const record of eligibility.records) {
    const records = carriers.get(record.carrierId) ?? [];
    records.push(record);
    carriers.set(record.carrierId, records);
  }
  const eligibleCarriers = [...carriers].filter(([, records]) => records.length >= 2);
  if (dispatcher && eligibleCarriers.length) {
    const picker = field("loadCarrier", "Transportadora da nova carga", {
      choices: eligibleCarriers.map(([id, records]) => [id, `${records[0].carrierName} · ${records.length} expedições`]),
    });
    header.append(picker, button("Montar carga", () => {
      const records = carriers.get(picker.querySelector("select").value);
      openOperationalForm("Montar carga", base, [
        { name: "reference", label: "Referência da carga" },
        { name: "transportIds", label: "Expedições", options: { checklist: records.map(record => [
          record.id, `${record.shipmentId} · pedido ${record.saleId.slice(0, 8)}`,
        ]) } },
        { name: "reason", label: "Justificativa" },
      ], "Selecione de 2 a 30 expedições prontas da mesma transportadora.");
    }));
  }
  const states = { DRAFT: "Rascunho", RELEASED: "Liberada", CANCELLED: "Cancelada" };
  const labels = { create: "Montagem", release: "Liberação", cancel: "Cancelamento" };
  const loadRow = load => {
    const path = `${base}/${encodeURIComponent(load.id)}`;
    const controls = element("div", undefined, "filter");
    controls.append(historyControl(element, api, path, "load", value => makeTable(["Evento", "Data", "Justificativa"], value.history.map(event => [
      labels[event.action] ?? event.action, activityDate(event.occurredAt), event.reason,
    ]))));
    controls.append(renderFreightEstimates(load, path, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney }));
    controls.append(renderFreightContracts(load, path, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney, activityDate }));
    if (dispatcher && load.status !== "CANCELLED") {
      const actions = load.status === "DRAFT" ? [["release", "Liberar carga"], ["cancel", "Cancelar carga"]] : [["cancel", "Cancelar carga"]];
      for (const [action, label] of actions) controls.append(button(label, () => openOperationalForm(label, `${path}/actions/${action}`,
        [{ name: "reason", label: "Justificativa" }], "A decisão se aplica à carga. Cada expedição mantém seu processo de despacho.")));
    }
    return [load.reference, load.carrierName, load.shipments.map(row => row.shipmentId).join(" · "), states[load.status], controls];
  };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cargas", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da carga", { optional: true, choices: [["", "Todas"], ...Object.entries(states)] }),
    field("search", "Referência ou transportadora", { optional: true, maxLength: 120 }),
    field("shipmentId", "Identificador exato da expedição", { optional: true, maxLength: 120 }), submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  function show({ loads, truncated }, query = "") {
    results.replaceChildren(loads.length ? makeTable(["Carga", "Transportadora", "Expedições", "Situação", "Ações"], loads.map(loadRow))
      : element("p", "Nenhuma carga neste recorte da filial."));
    if (truncated) results.append(element("p", "Exibindo as cargas mais recentes neste recorte."));
    const download = element("a", "Baixar este recorte de cargas em JSON", "secondary");
    download.href = `${base}/export${query}`;
    results.append(download);
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    const query = params.size ? `?${params}` : "";
    submit.disabled = true;
    status.textContent = "Consultando cargas…";
    try {
      show(await api(`${base}${query}`), query);
      status.textContent = "";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  show(registry);
  section.append(header, form, status, results, renderFreightContractCoverage({ api, element, field, button, makeTable, accountingMoney, activityDate }));
  if (eligibility.truncated) section.append(element("p", "Exibindo as expedições elegíveis mais recentes."));
  return section;
}

function renderFreightContractCoverage({ api, element, field, button, makeTable, accountingMoney, activityDate }) {
  const path = "/api/transport/loads/freight-coverage";
  const section = element("details");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cobertura", "secondary");
  submit.type = "submit";
  const labels = { CONFIRMED: "Contratação confirmada", PENDING: "Contratação em revisão",
    APPROVED_ESTIMATE: "Estimativa aprovada, sem contratação", ESTIMATE_NOT_APPROVED: "Estimativa sem aprovação",
    NO_ESTIMATE: "Sem estimativa" };
  const estimates = { DRAFT: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  form.append(field("from", "Liberação a partir de (UTC)", { type: "date", optional: true }),
    field("to", "Liberação até (UTC)", { type: "date", optional: true }),
    field("asOf", "Situação até (UTC)", { type: "date", optional: true }),
    field("carrierId", "UUID da transportadora", { optional: true, maxLength: 36 }),
    field("coverage", "Situação da contratação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("minUncontractedHours", "Mínimo de horas desde a liberação (cargas sem contrato ativo)", { type: "number", min: 0, max: 87600, optional: true }),
    field("maxUncontractedHours", "Máximo de horas desde a liberação (cargas sem contrato ativo)", { type: "number", min: 0, max: 87600, optional: true }), submit);
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando a cobertura de frete…";
    try {
      const report = await api(params.size ? `${path}?${params}` : path);
      output.replaceChildren(report.summary.length ? makeTable(["Situação", "Cargas no recorte"],
        report.summary.map(row => [labels[row.coverage], row.loadCount])) : element("p", "Nenhuma carga liberada neste recorte."));
      if (report.filters.asOf) output.prepend(element("p", `Situação ao fim de ${report.filters.asOf} em UTC.`));
      if (report.contractTotals.length) output.append(makeTable(["Situação", "Moeda", "Contratações", "Valor contratado"],
        report.contractTotals.map(row => [labels[row.status], row.currency, row.contractCount, accountingMoney(row.totalMinor, row.currency)])));
      const showAge = report.filters.minUncontractedHours !== undefined || report.filters.maxUncontractedHours !== undefined;
      if (report.loads.length) output.append(makeTable(["Carga", "Transportadora", "Liberação", "Situação", "Última estimativa", "Contratação ativa",
        ...(showAge ? ["Horas desde a liberação"] : [])],
        report.loads.map(row => [row.reference, row.carrierName, activityDate(row.releasedAt), labels[row.coverage],
          row.estimateId ? `v${row.estimateRevision} · ${estimates[row.estimateStatus]} · ${accountingMoney(row.estimateMinor, row.estimateCurrency)}` : "—",
          row.contractId ? `${row.contractReference} · ${accountingMoney(row.contractMinor, row.contractCurrency)}` : "—",
          ...(showAge ? [row.uncontractedHours] : [])])));
      const actions = element("div", undefined, "filter");
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      const query = new URLSearchParams(params);
      query.set("download", "1");
      download.href = `${path}?${query}`;
      actions.append(download);
      if (params.has("cursor")) actions.append(button("Voltar à primeira página", () => {
        const first = new URLSearchParams(params);
        first.delete("cursor");
        void load(first);
      }));
      if (report.nextCursor) actions.append(button("Próxima página", () => {
        const next = new URLSearchParams(params);
        next.set("cursor", report.nextCursor);
        void load(next);
      }));
      output.append(actions);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value)));
  });
  section.append(element("summary", "Cobertura da contratação de frete"), form, output);
  return section;
}

function renderFreightEstimates(load, loadPath, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney }) {
  const details = element("details");
  const result = element("div");
  const path = `${loadPath}/freight-estimates`;
  const labels = { DRAFT: "Aguardando revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const loadStatusLabels = { DRAFT: "Rascunho", RELEASED: "Liberada", CANCELLED: "Cancelada" };
  const dispatcher = actor.role === "transport_dispatcher" && load.status !== "CANCELLED";
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar estimativas", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da estimativa", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("reviewedFrom", "Parecer a partir de (UTC)", { optional: true, type: "date" }),
    field("reviewedTo", "Parecer até (UTC)", { optional: true, type: "date" }), submit);
  result.setAttribute("aria-live", "polite");
  details.append(element("summary", "Estimativas de frete"), form, result);
  async function refresh({ status, asOf, reviewedFrom, reviewedTo } = {}) {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (asOf) params.set("asOf", asOf);
    if (reviewedFrom) params.set("reviewedFrom", reviewedFrom);
    if (reviewedTo) params.set("reviewedTo", reviewedTo);
    const query = params.size ? `?${params}` : "";
    result.textContent = "Carregando estimativas…";
    try {
      const [{ estimates, truncated }, drafts] = await Promise.all([
        api(`${path}${query}`),
        !asOf && dispatcher && ((status && status !== "DRAFT") || reviewedFrom || reviewedTo) ? api(`${path}?status=DRAFT`) : null,
      ]);
      const rows = estimates.map(estimate => {
        const controls = element("div", undefined, "filter");
        if (!asOf && actor.role === "transport_receiver" && estimate.status === "DRAFT") {
          const decisions = load.status === "CANCELLED" ? [["reject", "Rejeitar"]] : [["approve", "Aprovar"], ["reject", "Rejeitar"]];
          for (const [decision, label] of decisions) controls.append(button(label,
            () => openOperationalForm(`${label} estimativa de frete`, `${path}/${encodeURIComponent(estimate.id)}/review`,
              [{ name: "reason", label: "Justificativa" }], "", { decision })));
        }
        const breakdown = element("details");
        breakdown.append(element("summary", "Composição"), makeTable(["Parcela", "Valor"], [
          ["Base", estimate.baseMinor], [`Distância · ${estimate.distanceKm} km`, estimate.distanceMinor],
          ["Pedágios", estimate.tollsMinor], ["Adicionais", estimate.surchargeMinor],
        ].map(([caption, amount]) => [caption, accountingMoney(amount, estimate.currency)])));
        return [estimate.revision, labels[estimate.status], accountingMoney(estimate.totalMinor, estimate.currency),
          breakdown, estimate.reviewedAt?.slice(0, 10) ?? "—", estimate.reviewReason ?? estimate.reason, ...(asOf ? [] : [controls])];
      });
      result.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []),
        rows.length ? makeTable(["Revisão", "Situação", "Total", "Detalhamento", "Data do parecer (UTC)", "Registro", ...(asOf ? [] : ["Ações"])], rows)
        : element("p", "Nenhuma estimativa nesta carga."));
      if (truncated) result.append(element("p", "Exibindo as revisões mais recentes."));
      const download = element("a", "Baixar estimativas de frete em JSON", "secondary");
      download.href = `${path}/export${query}`;
      result.append(download);
      if (estimates[0]?.revision > 1) {
        const compare = element("details");
        const comparisonForm = element("form", undefined, "filter");
        const compareSubmit = element("button", "Comparar revisões", "secondary");
        compareSubmit.type = "submit";
        const comparisonOutput = element("div");
        comparisonOutput.setAttribute("aria-live", "polite");
        const current = estimates[0].revision;
        comparisonForm.append(field("fromRevision", "Revisão inicial", { type: "number", min: 1, value: current - 1 }),
          field("toRevision", "Revisão final", { type: "number", min: 2, value: current }), compareSubmit);
        compare.append(element("summary", "Comparação de estimativas"), comparisonForm, comparisonOutput);
        comparisonForm.addEventListener("submit", async event => {
          event.preventDefault();
          if (compareSubmit.disabled) return;
          compareSubmit.disabled = true;
          comparisonOutput.textContent = "Comparando estimativas…";
          const selection = new URLSearchParams(new FormData(comparisonForm));
          if (asOf) selection.set("asOf", asOf);
          const endpoint = `${path}/comparison?${selection}`;
          try {
            const { before, after, variation, distanceChangeKm } = await api(endpoint);
            const amounts = [["Base", "baseMinor"], ["Tarifa por quilômetro", "perKmMinor"], ["Parcela da distância", "distanceMinor"],
              ["Pedágios", "tollsMinor"], ["Adicionais", "surchargeMinor"], ["Total", "totalMinor"]];
            const rows = [["Situação da estimativa", labels[before.status], labels[after.status], "—"],
              ["Situação registrada da carga", loadStatusLabels[before.loadSnapshot.status], loadStatusLabels[after.loadSnapshot.status], "—"],
              ["Distância (km)", before.distanceKm, after.distanceKm, distanceChangeKm],
              ...amounts.map(([label, key]) => [label, accountingMoney(before[key], before.currency),
                accountingMoney(after[key], after.currency), variation ? accountingMoney(variation[key], after.currency) : "—"])];
            comparisonOutput.replaceChildren(makeTable(["Item", `Revisão ${before.revision}`, `Revisão ${after.revision}`, "Variação"], rows));
            if (!variation) comparisonOutput.append(element("p", "As duas estimativas usam moedas diferentes."));
            const link = element("a", "Baixar comparação em JSON", "secondary");
            link.href = `${endpoint}&download=1`;
            comparisonOutput.append(link);
          } catch (error) { comparisonOutput.textContent = error.message; }
          finally { compareSubmit.disabled = false; }
        });
        result.append(compare);
      }
      if (!asOf && dispatcher && !(drafts?.estimates ?? estimates).some(item => item.status === "DRAFT")) {
        const moneyField = (name, label) => ({ name, label, minor: true, options: { inputMode: "decimal", value: "0,00" } });
        result.prepend(button("Criar estimativa", () => openOperationalForm("Estimar frete da carga", path, [
          { name: "currency", label: "Moeda (código de três letras)", options: { value: "BRL", maxLength: 3 } },
          moneyField("baseMinor", "Tarifa base"),
          { name: "distanceKm", label: "Distância em km inteiros", options: { type: "number", min: 0 } },
          moneyField("perKmMinor", "Tarifa por quilômetro"), moneyField("tollsMinor", "Pedágios"), moneyField("surchargeMinor", "Adicionais"),
          { name: "reason", label: "Fonte da tarifa e justificativa" },
        ], "Informe os valores na moeda indicada.")));
      }
      details.dataset.loaded = "true";
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void refresh(Object.fromEntries(new FormData(form)));
  });
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void refresh(); });
  return details;
}

function renderFreightContracts(load, loadPath, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney, activityDate }) {
  const details = element("details");
  const result = element("div");
  const path = `${loadPath}/freight-contracts`;
  const dispatcher = actor.role === "transport_dispatcher";
  const canRequest = dispatcher && load.status === "RELEASED";
  const reason = { name: "reason", label: "Justificativa" };
  const labels = { PENDING: "Em análise", CONFIRMED: "Confirmada", REJECTED: "Rejeitada", CANCELLED: "Cancelada" };
  const blockers = { FREIGHT_CONTRACT_SEGREGATION: "A decisão exige outra pessoa.",
    FREIGHT_CONTRACT_LOAD_NOT_RELEASED: "A carga precisa estar liberada.",
    FREIGHT_CONTRACT_SHIPMENTS_NOT_READY: "Todas as expedições precisam estar aguardando despacho.",
    FREIGHT_CONTRACT_CARRIER_UNAVAILABLE: "A transportadora precisa estar ativa." };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar contratações", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da contratação", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("asOf", "Situação até (UTC)", { optional: true, type: "date" }),
    field("reference", "Trecho da referência", { optional: true, maxLength: 120 }), submit);
  result.setAttribute("aria-live", "polite");
  details.append(element("summary", "Contratação de frete"), form, result);

  function selected() {
    const params = new URLSearchParams({ limit: "25", contractActions: "1" });
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    return params;
  }

  async function refresh(params = selected()) {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = `?${params}`;
    result.textContent = "Carregando contratações…";
    try {
      const { contracts, total, nextCursor, activeContract, asOf } = await api(`${path}${query}`);
      const actions = { create: "Solicitação", confirm: "Confirmar", reject: "Rejeitar", cancel: "Cancelar" };
      const rows = contracts.map(contract => {
        const controls = element("div", undefined, "filter");
        const history = element("details");
        history.append(element("summary", "Histórico"), makeTable(["Evento", "Data", "Justificativa"], contract.history.map(event => [
          actions[event.action] ?? event.action, activityDate(event.occurredAt), event.reason,
        ])));
        controls.append(history);
        for (const [action, { allowed, blocker }] of Object.entries(contract.contractActions)) {
          if (allowed) controls.append(button(actions[action],
            () => openOperationalForm(`${actions[action]} contratação de frete`, `${path}/${encodeURIComponent(contract.id)}/actions/${action}`, [reason])));
          else if (blockers[blocker]) controls.append(element("p", `${actions[action]} · ${blockers[blocker]}`));
        }
        return [contract.reference, labels[contract.status], accountingMoney(contract.totalMinor, contract.currency), controls];
      });
      result.replaceChildren(...(asOf ? [element("p", `Situação registrada até o fim de ${asOf} (UTC).`)] : []),
        rows.length ? makeTable(["Referência", "Situação", "Valor", asOf ? "Histórico" : "Ações"], rows)
        : element("p", "Nenhuma contratação neste recorte."));
      result.append(element("p", `${total} contratações no recorte.`));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void refresh(page);
      };
      if (params.has("cursor")) result.append(button("Primeira página", () => visit()));
      if (nextCursor) result.append(button("Próxima página", () => visit(nextCursor)));
      const download = element("a", "Baixar contratações de frete em JSON", "secondary");
      download.href = `${path}/export${query}`;
      result.append(download);
      if (canRequest && !asOf && !activeContract) {
        const { estimates } = await api(`${loadPath}/freight-estimates`);
        const latest = estimates[0];
        if (latest?.status === "APPROVED") result.prepend(button("Solicitar contratação", () => openOperationalForm("Solicitar contratação de frete", path, [
          { name: "reference", label: "Referência da contratação" }, reason,
        ], `Estimativa revisada ${latest.revision} · ${accountingMoney(latest.totalMinor, latest.currency)}.`, { estimateId: latest.id })));
      }
      details.dataset.loaded = "true";
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void refresh();
  });
  details.addEventListener("toggle", () => {
    if (details.open && !details.dataset.loaded) void refresh();
  });
  return details;
}

function historyControl(element, api, path, key, render) {
  const details = element("details");
  details.append(element("summary", "Histórico"));
  details.addEventListener("toggle", async () => {
    if (!details.open || details.dataset.loaded) return;
    const message = element("p", "Carregando…");
    details.replaceChildren(details.firstChild, message);
    try {
      const result = await api(path);
      message.replaceWith(render(result[key]));
      details.dataset.loaded = "true";
    } catch (error) { message.textContent = error.message; }
  });
  return details;
}

export function renderGovernance(container, { data, actor, personas, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = "/api/governance/risks";
  const heading = element("div", undefined, "panel-head");
  heading.append(element("h2", "Riscos operacionais da filial"));
  const reviewers = personas.filter(person => person.role === "risk_reviewer" && person.branchId === actor.branchId && person.companyId === actor.companyId);
  if (actor.role === "risk_owner" && reviewers.length) heading.append(button("Registrar risco", () => openOperationalForm("Registrar risco", base, [
    { name: "title", label: "Título" }, { name: "description", label: "Descrição" },
    { name: "likelihood", label: "Probabilidade (1 a 5)", options: { type: "number", min: 1, max: 5 } },
    { name: "impact", label: "Impacto (1 a 5)", options: { type: "number", min: 1, max: 5 } },
    { name: "reviewerId", label: "Responsável pela revisão", options: { choices: reviewers.map(person => [person.id, person.name]) } },
  ])));
  const statuses = { OPEN: "Aberto", MITIGATING: "Em mitigação", CLOSED: "Encerrado" };
  const labels = { create: "Registro", mitigate: "Registrar mitigação", review: "Revisar", close: "Encerrar", reopen: "Reabrir" };
  const decision = { approve: "Aprovada", changes_requested: "Revisão solicitada" };
  const personName = id => personas.find(person => person.id === id)?.name ?? id;
  function riskRow(risk, historical) {
    const path = `${base}/${encodeURIComponent(risk.id)}`;
    const actions = element("div", undefined, "filter");
    const dossier = element("a", historical ? "Baixar dossiê atual do risco" : "Baixar dossiê do risco em JSON", "secondary");
    dossier.href = `${path}/export`;
    const identity = element("details");
    identity.append(element("summary", "UUID do risco"), element("p", risk.id));
    const cells = [risk.title, risk.description, `${risk.likelihood} × ${risk.impact} = ${risk.score}`, statuses[risk.status],
      `${personName(risk.ownerId)} / ${personName(risk.reviewerId)}`, risk.mitigation || "—", decision[risk.reviewDecision] ?? "—", actions];
    if (historical) {
      actions.append(dossier, identity);
      return cells;
    }
    actions.append(historyControl(element, api, path, "risk", value => makeTable(["Evento", "Quando", "Responsável"],
      value.history.map(event => [labels[event.action] ?? event.action, activityDate(event.occurredAt),
        personas.find(person => person.id === event.actorId)?.name ?? event.actorId]))));
    actions.append(dossier, identity, renderControlChecks(risk, `${path}/control-checks`, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
    const keys = [];
    if (actor.role === "risk_owner" && actor.id === risk.ownerId && risk.status !== "CLOSED") keys.push("mitigate");
    if (actor.role === "risk_reviewer" && actor.id === risk.reviewerId) {
      if (risk.status === "MITIGATING") {
        keys.push("review");
        if (risk.reviewDecision === "approve") keys.push("close");
      } else if (risk.status === "CLOSED") keys.push("reopen");
    }
    for (const action of keys) {
      const fields = action === "mitigate" ? [{ name: "mitigation", label: "Medida de mitigação" }] : [{ name: "note", label: "Parecer" }];
      if (action === "review") fields.unshift({ name: "decision", label: "Decisão", options: { choices: Object.entries(decision) } });
      actions.append(button(labels[action], () => openOperationalForm(labels[action], `${path}/actions/${action}`, fields, "", { version: risk.version })));
    }
    return cells;
  }
  const filters = element("form", undefined, "filter");
  const search = element("button", "Consultar riscos", "secondary");
  search.type = "submit";
  filters.append(field("status", "Situação do risco", { choices: [["", "Todas"], ...Object.entries(statuses)], optional: true }),
    field("asOf", "Situação até (UTC)", { type: "date", optional: true }),
    field("review", "Parecer da mitigação", { optional: true, choices: [["", "Todos"], ["PENDING", "Aguardando parecer"],
      ["APPROVED", "Aprovada"], ["CHANGES_REQUESTED", "Ajustes solicitados"]] }),
    field("minScore", "Pontuação mínima", { optional: true, type: "number", min: 1, max: 25 }),
    field("maxScore", "Pontuação máxima", { optional: true, type: "number", min: 1, max: 25 }),
    field("title", "Trecho do título", { optional: true, maxLength: 160 }),
    field("ownerId", "Identificador do responsável", { optional: true, maxLength: 160 }),
    field("reviewerId", "Identificador do revisor", { optional: true, maxLength: 160 }),
    field("matrix", "Matriz de probabilidade e impacto", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar"]] }),
    field("riskId", "UUID do risco", { optional: true, maxLength: 36 }), search);
  const output = element("div");
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const download = element("a", "Baixar esta página de riscos em JSON", "secondary");
  const next = button("Próxima página", () => {
    const query = new URLSearchParams(activeQuery);
    query.set("cursor", nextCursor);
    void load(query);
  });
  let activeQuery = new URLSearchParams();
  let nextCursor = null;
  function renderPage(page, query) {
    const rows = page.risks.map(risk => riskRow(risk, Boolean(page.asOf)));
    output.replaceChildren(rows.length ? makeTable(["Risco", "Descrição", "Avaliação", "Situação", "Responsável e revisor", "Mitigação", "Parecer", "Ações"], rows)
      : element("p", "Nenhum risco neste recorte da filial.", "empty"));
    if (page.matrix?.length) {
      const scale = [1, 2, 3, 4, 5];
      const counts = new Map(page.matrix.map(({ likelihood, impact, count }) => [`${likelihood}:${impact}`, count]));
      output.prepend(element("h3", "Matriz de riscos do recorte"), makeTable(["Probabilidade", ...scale.map(impact => `Impacto ${impact}`)],
        scale.map(likelihood => [likelihood, ...scale.map(impact => counts.get(`${likelihood}:${impact}`) ?? "0")])));
    }
    if (page.asOf) output.prepend(element("p", `Situação dos riscos até ${page.asOf} (UTC).`));
    activeQuery = query;
    nextCursor = page.nextCursor;
    next.hidden = !nextCursor;
    download.href = query.size ? `${base}/export?${query}` : `${base}/export`;
  }
  async function load(query) {
    if (search.disabled) return;
    search.disabled = next.disabled = true;
    feedback.textContent = "Consultando riscos…";
    try {
      const page = await api(query.size ? `${base}?${query}` : base);
      renderPage(page, query);
      feedback.textContent = page.total === undefined ? "Consulta concluída." : `${page.total} risco(s) no recorte.`;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      search.disabled = next.disabled = false;
    }
  }
  filters.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(params);
  });
  renderPage(data, activeQuery);
  container.replaceChildren(heading, filters, feedback, output, download, next);
}

function renderControlChecks(risk, path, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const details = element("details");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const statuses = { PENDING: "Em revisão", APPROVED: "Aprovado", CHANGES_REQUESTED: "Ajustes solicitados" };
  const outcomes = { EFFECTIVE: "Eficaz", INEFFECTIVE: "Ineficaz" };
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar testes", "secondary");
  submit.type = "submit";
  form.append(field("period", "Competência", { type: "month", optional: true }),
    field("status", "Situação da revisão", { optional: true, choices: [["", "Todas"], ...Object.entries(statuses)] }), submit);
  details.append(element("summary", "Testes de eficácia"), form, output);
  async function load() {
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    const query = params.size ? `?${params}` : "";
    submit.disabled = true;
    output.textContent = "Consultando os testes do controle…";
    try {
      const { checks, truncated } = await api(`${path}${query}`);
      output.replaceChildren();
      if (actor.role === "risk_owner" && actor.id === risk.ownerId) output.append(button("Registrar teste de eficácia", () => openOperationalForm(
        "Registrar teste de eficácia", path, [
          { name: "controlCode", label: "Código do controle", options: { maxLength: 60 } },
          { name: "period", label: "Competência", options: { type: "month" } },
          { name: "sampleCount", label: "Itens avaliados", options: { type: "number", min: 1, max: 1000000 } },
          { name: "passedCount", label: "Itens conformes", options: { type: "number", min: 0 } },
          { name: "method", label: "Método de verificação", options: { multiline: true, maxLength: 1000 } },
          { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } },
        ], "Use os itens da mesma amostra e competência.")));
      const rows = checks.map(check => {
        const actions = element("div", undefined, "filter");
        const checkPath = `${path}/${encodeURIComponent(check.id)}`;
        const dossier = element("a", "Baixar dossiê da revisão", "secondary");
        dossier.href = `${checkPath}/export`;
        actions.append(dossier);
        if (actor.role === "risk_reviewer" && actor.id === risk.reviewerId && check.createdBy !== actor.id && check.status === "PENDING") {
          for (const [decision, label] of [["approve", "Aprovar teste"], ["changes_requested", "Solicitar ajustes"]]) actions.append(button(label,
            () => openOperationalForm(label, `${checkPath}/review`,
              [{ name: "note", label: "Parecer", options: { maxLength: 800 } }], "", { decision })));
        }
        return [check.controlCode, check.period, check.revision, `${check.passedCount} / ${check.sampleCount}`, outcomes[check.outcome],
          check.method, check.evidenceReference, activityDate(check.createdAt), statuses[check.status], check.reviewNote ?? "—", actions];
      });
      output.append(rows.length ? makeTable(["Controle", "Competência", "Revisão", "Conformes / avaliados", "Resultado", "Método", "Evidência",
        "Data", "Situação", "Parecer", "Ações"], rows) : element("p", "Nenhum teste de eficácia neste recorte."));
      if (truncated) output.append(element("p", "Exibindo os testes mais recentes."));
      details.dataset.loaded = "true";
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  details.addEventListener("toggle", () => { if (details.open && !details.dataset.loaded) void load(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load();
  });
  return details;
}
