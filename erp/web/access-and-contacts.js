export function renderAccessReviews(container, { actor, grants, registry, personas, roleLabels, element, button, makeTable, openOperationalForm, money }) {
  const base = "/api/access-review/reviews";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Revisão de acessos da filial"));
  const personLabel = id => personas.find(person => person.id === id)?.name ?? id;
  const roleLabel = role => roleLabels[role] ?? role;
  const reviewable = grants.filter(grant => grant.personaId !== actor.id);
  if (actor.role === "access_review_requester" && reviewable.length) header.append(button("Solicitar revisão",
    () => openOperationalForm("Solicitar revisão de acesso", base, [
      { name: "personaId", label: "Perfil da filial", options: { choices: reviewable.map(grant => [
        grant.personaId, `${personLabel(grant.personaId)} · ${roleLabel(grant.role)}`,
      ]) } },
      { name: "reference", label: "Referência" }, { name: "reason", label: "Motivo da solicitação" },
    ])));
  const decisionLabels = { retain: "Manter acesso", remove: "Remover acesso", investigate: "Investigar acesso" };
  const rows = registry.reviews.map(review => {
    const controls = element("div", undefined, "filter");
    if (["access_review_reviewer", "risk_reviewer"].includes(actor.role) && review.status === "PENDING" &&
        review.createdBy !== actor.id && review.grant.personaId !== actor.id) {
      controls.append(button("Registrar decisão", () => openOperationalForm("Registrar decisão sobre acesso", `${base}/${encodeURIComponent(review.id)}/decision`, [
        { name: "decision", label: "Decisão", options: { choices: Object.entries(decisionLabels) } },
        { name: "reason", label: "Justificativa" },
      ], "O parecer fica no histórico. A lista de perfis continua a ser administrada separadamente.")));
    }
    const decision = review.decision ? `${decisionLabels[review.decision] ?? review.decision} · ${personLabel(review.decidedBy)} · ${review.decisionReason}` : "Pendente";
    return [review.reference, personLabel(review.grant.personaId), roleLabel(review.grant.role), personLabel(review.createdBy), review.reason, decision, controls];
  });
  const snapshot = element("details", undefined, "accounting-section");
  snapshot.append(element("summary", "Perfis de demonstração da filial"), makeTable(["Perfil", "Papel", "Alçada de aprovação"],
    grants.map(grant => [personLabel(grant.personaId), roleLabel(grant.role), grant.approvalLimitMinor != null ? money(grant.approvalLimitMinor) : "—"])));
  container.replaceChildren(header, rows.length ? makeTable(["Referência", "Perfil", "Papel", "Solicitante", "Motivo", "Parecer", "Ações"], rows)
    : element("p", "Nenhuma revisão registrada nesta filial."), snapshot);
  if (registry.truncated) container.append(element("p", "Exibindo as revisões mais recentes."));
}

export function renderCommercialContacts(registry, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  const base = "/api/crm/contacts";
  header.append(element("h3", "Contatos comerciais"));
  function fields(contact) {
    return [
      { name: "name", label: "Nome", options: { value: contact?.name } },
      { name: "jobTitle", label: "Cargo", options: { value: contact?.jobTitle ?? "", optional: true } },
      { name: "workEmail", label: "E-mail corporativo", options: { value: contact?.workEmail ?? "", type: "email", optional: true } },
    ];
  }
  if (actor.role === "crm_agent") header.append(button("Novo contato", () => openOperationalForm("Cadastrar contato", base,
    [{ name: "partnerId", customer: true }, ...fields()])));
  const result = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  function render(contacts) {
    return contacts.length ? makeTable(["Contato", "Cliente", "Cargo", "E-mail corporativo", "Situação", "Ações"], contacts.map(contact => {
      const path = `${base}/${encodeURIComponent(contact.id)}`;
      const controls = element("div", undefined, "filter");
      const history = element("details");
      history.append(element("summary", "Histórico"));
      history.addEventListener("toggle", async () => {
        if (!history.open || history.dataset.loaded) return;
        const message = element("p", "Carregando histórico…");
        history.replaceChildren(history.firstChild, message);
        try {
          const { contact: detail } = await api(path);
          const labels = { create: "Cadastro", revise: "Revisão", deactivate: "Desativação", reactivate: "Reativação" };
          message.replaceWith(makeTable(["Versão", "Ação", "Data", "Justificativa"], detail.history.map(event => [
            event.version, labels[event.action] ?? event.action, activityDate(event.occurredAt), event.reason ?? "—",
          ])));
          if (detail.historyTruncated) history.append(element("p", "Exibindo os 100 eventos mais recentes."));
          history.dataset.loaded = "true";
        } catch (error) { message.textContent = error.message; }
      });
      controls.append(history);
      const reason = { name: "reason", label: "Justificativa" };
      if (actor.role === "crm_agent" && contact.active) controls.append(button("Revisar", () => openOperationalForm("Revisar contato", `${path}/actions/revise`,
        [...fields(contact), reason], "", { version: contact.version, jobTitle: null, workEmail: null })));
      if (actor.role === "crm_manager") {
        const [action, label] = contact.active ? ["deactivate", "Desativar"] : ["reactivate", "Reativar"];
        controls.append(button(label, () => openOperationalForm(`${label} contato`, `${path}/actions/${action}`,
          [reason], "", { version: contact.version })));
      }
      return [contact.name, contact.partnerName, contact.jobTitle ?? "—", contact.workEmail ?? "—", contact.active ? "Ativo" : "Inativo", controls];
    })) : element("p", "Nenhum contato registrado nesta filial.");
  }
  let cursor = registry.nextCursor;
  const more = button("Carregar mais contatos", async () => {
    more.disabled = true;
    try {
      const page = await api(`${base}?cursor=${encodeURIComponent(cursor)}`);
      result.append(render(page.contacts));
      cursor = page.nextCursor;
      more.hidden = !cursor;
      status.textContent = "";
    } catch (error) { status.textContent = error.message; }
    finally { more.disabled = false; }
  });
  more.hidden = !cursor;
  result.append(render(registry.contacts));
  section.append(header, result, more, status);
  return section;
}
