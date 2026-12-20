const select = (id) => document.getElementById(id);
const state = { actor: null, personas: [], purchases: [], selected: null, command: null, loading: true };
const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const money = (minor = 0) => currency.format(minor / 100);
const roleLabels = {
  requester: "Solicitação",
  approver: "Aprovação",
  warehouse: "Almoxarifado",
  accounts: "Contas a pagar",
  treasury: "Tesouraria",
  controller: "Controladoria",
};
const statusLabels = {
  draft: "Rascunho", submitted: "Em aprovação", approved: "Aprovada",
  cancelled: "Cancelada", partially_received: "Recebida em parte", received: "Recebida",
  invoiced: "Documento registrado", blocked: "Com divergência", paid: "Paga",
  reconciled: "Conciliada", reversed: "Estornada",
};
const actionLabels = {
  create: "Nova compra", submit: "Enviar para aprovação", approve: "Aprovar",
  receive: "Registrar recebimento", invoice: "Registrar nota", resolve: "Resolver divergência",
  pay: "Registrar pagamento", reconcile: "Conciliar pagamento",
  reverse: "Estornar registro", cancel: "Cancelar pedido",
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className = "secondary") {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function feedback(message = "", error = false) {
  const node = select("feedback");
  node.textContent = message;
  node.classList.toggle("error", error);
}

async function api(path, body, key) {
  const options = {};
  if (body !== undefined) {
    options.method = "POST";
    options.body = JSON.stringify(body);
    options.headers = { "Content-Type": "application/json" };
    if (key) options.headers["Idempotency-Key"] = key;
  }
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "A operação não pôde ser concluída.");
  return result;
}

function applySession(session) {
  state.actor = session.actor;
  state.personas = session.personas || [];
  select("persona-area").hidden = !state.personas.length;
  const profiles = state.personas.map((person) => {
    const option = element("option", `${person.name} · ${roleLabels[person.role] ?? person.role} · ${person.branchName ?? person.branchId}`);
    option.value = person.id;
    return option;
  });
  select("persona").replaceChildren(...profiles);
  select("persona").value = state.actor.id;
  select("scope").textContent = [state.actor.companyName ?? state.actor.companyId, state.actor.branchName ?? state.actor.branchId].filter(Boolean).join(" / ");
  select("create").hidden = state.actor.role !== "requester";
}

function statusText(status) {
  return statusLabels[status] ?? status ?? "—";
}

function supplierName(purchase) {
  return typeof purchase.supplier === "string" ? purchase.supplier : purchase.supplier?.name ?? "—";
}

function purchaseNumber(purchase) {
  return purchase.number ?? purchase.id.slice(0, 8).toUpperCase();
}

function total(purchase) {
  return purchase.totalMinor ?? purchase.items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0);
}

function summary() {
  const cards = [
    ["Pedidos na filial", state.purchases.length],
    ["Aguardando aprovação", state.purchases.filter(({ status }) => status === "submitted").length],
    ["Valor dos pedidos ativos", money(state.purchases.filter(({ status }) => status !== "cancelled").reduce((sum, item) => sum + total(item), 0))],
  ];
  select("summary").replaceChildren(...cards.map(([label, value]) => {
    const card = element("div", undefined, "metric");
    card.append(element("span", label), element("strong", value));
    return card;
  }));
  select("summary").hidden = state.loading;
}

function renderList() {
  const query = select("search").value.trim().toLocaleLowerCase("pt-BR");
  const filtered = state.purchases.filter((purchase) => [purchaseNumber(purchase), supplierName(purchase)]
    .some((value) => String(value).toLocaleLowerCase("pt-BR").includes(query)));

  const rows = filtered.map((purchase) => {
    const open = button(purchaseNumber(purchase), () => openPurchase(purchase.id), "table-button");
    if (state.selected?.id === purchase.id) open.setAttribute("aria-current", "true");
    const row = element("tr");
    const identifier = element("th");
    identifier.scope = "row";
    identifier.append(open);
    const status = element("td");
    status.append(element("span", statusText(purchase.status), "status"));
    row.append(identifier, element("td", supplierName(purchase)),
      element("td", purchase.branchName ?? purchase.branchId), status, element("td", money(total(purchase)), "numeric"));
    return row;
  });

  const empty = select("empty");
  empty.hidden = rows.length > 0;
  empty.textContent = state.loading ? "Carregando pedidos…" :
    query ? "Nenhum pedido corresponde à busca." : "Nenhum pedido disponível neste perfil.";
  select("purchase-rows").replaceChildren(...rows);
}

function activityDate(value) {
  const date = new Date(value);
  return Number.isNaN(+date) ? "" : dateTime.format(date);
}

function renderTimeline(purchase) {
  const section = element("section");
  section.append(element("h3", "Histórico"));
  const entries = purchase.timeline ?? [];
  if (!entries.length) {
    section.append(element("p", "O pedido ainda não registrou eventos."));
    return section;
  }
  const timeline = element("ol", undefined, "timeline");
  [...entries].reverse().forEach((entry) => {
    const event = element("li");
    const name = entry.actorName ?? entry.actorId ?? entry.actor?.name;
    event.append(element("strong", actionLabels[entry.action] ?? entry.action ?? entry.type),
      element("small", [activityDate(entry.at ?? entry.createdAt), name].filter(Boolean).join(" · ")));
    if (entry.note) event.append(element("small", entry.note));
    timeline.append(event);
  });
  section.append(timeline);
  return section;
}

function makeTable(headers, values) {
  const frame = element("div", undefined, "table-frame");
  const table = element("table");
  const head = table.createTHead();
  const header = head.insertRow();
  for (const title of headers) {
    const cell = element("th", title);
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  for (const line of values) {
    const row = body.insertRow();
    for (const value of line) row.append(element("td", value));
  }
  frame.append(table);
  return frame;
}

function renderDetail(focus = false) {
  const detail = select("detail");
  const purchase = state.selected;
  detail.hidden = !purchase;
  if (!purchase) {
    detail.replaceChildren();
    return;
  }

  const heading = element("div", undefined, "panel-head");
  const title = element("h2", `Pedido ${purchaseNumber(purchase)} · ${supplierName(purchase)}`);
  title.id = "detail-title";
  title.tabIndex = -1;
  heading.append(title, element("span", statusText(purchase.status), "status"));

  const body = element("div", undefined, "detail-body");
  const records = element("section");
  records.append(element("h3", "Itens do pedido"), makeTable(["Item", "Quantidade", "Valor unitário"], purchase.items.map((item) => [
    item.description ?? item.sku ?? item.id, item.quantity, money(item.unitPriceMinor),
  ])));
  appendOperationalRecords(records, purchase);
  body.append(records, renderTimeline(purchase));

  const actions = element("div", undefined, "actions");
  actions.append(...availableActions(purchase).map((action) =>
    button(actionLabels[action], () => openCommand(action, purchase))));
  actions.hidden = !actions.children.length;
  detail.replaceChildren(heading, body, actions);
  if (focus) title.focus();
}

async function openPurchase(id) {
  const actorId = state.actor.id;
  try {
    const result = await api(`/api/purchases/${encodeURIComponent(id)}`);
    if (actorId !== state.actor.id) return;
    state.selected = result.purchase;
    feedback();
    renderList();
    renderDetail(true);
  } catch (error) {
    if (actorId === state.actor.id) feedback(error.message, true);
  }
}

async function reloadPurchases() {
  const actorId = state.actor.id;
  state.loading = true;
  renderList();
  try {
    const result = await api("/api/purchases");
    if (actorId === state.actor.id) state.purchases = result.purchases;
  } finally {
    if (actorId === state.actor.id) {
      state.loading = false;
      summary();
      renderList();
    }
  }
}

function stableKey(command, payload) {
  const serialized = JSON.stringify(payload);
  if (command.serialized !== serialized) {
    command.key = crypto.randomUUID();
    command.serialized = serialized;
  }
  return command.key;
}

function openCommand(action, purchase = null) {
  state.command = { action, purchase };
  select("command-title").textContent = actionLabels[action];
  select("command-error").textContent = "";
  select("command-fields").replaceChildren(...commandFields(action, purchase));
  select("command-dialog").showModal();
}

async function submitCommand(event) {
  event.preventDefault();
  const command = state.command;
  const controls = ["submit-command", "cancel-dialog", "close-dialog"].map(select);
  const errorNode = select("command-error");
  controls.forEach((control) => { control.disabled = true; });
  try {
    errorNode.textContent = "";
    const payload = commandPayload(command.action, select("command-form"));
    const path = command.purchase ?
      `/api/purchases/${encodeURIComponent(command.purchase.id)}/actions/${command.action}` : "/api/purchases";
    const result = await api(path, payload, stableKey(command, payload));
    state.selected = result.purchase;
    const existing = state.purchases.findIndex((item) => item.id === result.purchase.id);
    if (existing === -1) state.purchases.unshift(result.purchase);
    else state.purchases[existing] = result.purchase;
    select("command-dialog").close();
    feedback("Operação registrada.");
    summary();
    renderList();
    renderDetail(true);
  } catch (error) {
    errorNode.textContent = error.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
}

select("search").addEventListener("input", renderList);
select("create").addEventListener("click", () => openCommand("create"));
select("close-dialog").addEventListener("click", () => select("command-dialog").close());
select("cancel-dialog").addEventListener("click", () => select("command-dialog").close());
select("command-dialog").addEventListener("cancel", (event) => {
  if (select("submit-command").disabled) event.preventDefault();
});
select("command-form").addEventListener("submit", submitCommand);
select("persona").addEventListener("change", async (event) => {
  const before = state.actor.id;
  const control = event.currentTarget;
  control.disabled = true;
  try {
    await api("/api/session", { personaId: control.value });
    state.selected = null;
    state.purchases = [];
    renderDetail();
    renderList();
    const session = await api("/api/session");
    applySession(session);
    await reloadPurchases();
    feedback("Perfil alterado.");
  } catch (error) {
    control.value = state.actor?.id ?? before;
    feedback(error.message, true);
  } finally {
    control.disabled = false;
  }
});

try {
  feedback("Carregando espaço de trabalho…");
  applySession(await api("/api/session"));
  await reloadPurchases();
  feedback();
} catch (error) {
  state.loading = false;
  renderList();
  feedback(error.message, true);
}
