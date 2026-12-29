export function renderAccessReviews(container, { actor, grants, registry, personas, roleLabels, api, element, field, button, makeTable, openOperationalForm, money }) {
  const base = "/api/access-review/reviews";
  const header = element("div", undefined, "panel-head");
  header.append(element("h2", "Revisão de acessos da filial"));
  const personLabel = id => personas.find(person => person.id === id)?.name ?? id;
  const roleLabel = role => roleLabels[role] ?? role;
  const canReview = ["access_review_reviewer", "risk_reviewer"].includes(actor.role);
  const reviewable = grants.filter(grant => grant.personaId !== actor.id);
  if (actor.role === "access_review_requester" && reviewable.length) header.append(button("Solicitar revisão",
    () => openOperationalForm("Solicitar revisão de acesso", base, [
      { name: "personaId", label: "Perfil da filial", options: { choices: reviewable.map(grant => [
        grant.personaId, `${personLabel(grant.personaId)} · ${roleLabel(grant.role)}`,
      ]) } },
      { name: "reference", label: "Referência" }, { name: "reason", label: "Motivo da solicitação" },
    ])));
  const decisionLabels = { retain: "Manter acesso", remove: "Remover acesso", investigate: "Investigar acesso" };
  const comparisonLabels = { MATCHED: "A concessão corresponde ao catálogo atual", CHANGED: "A concessão difere do catálogo atual",
    UNAVAILABLE: "Concessão ausente no catálogo atual da filial" };
  const reviewRow = (review, asOf) => {
    const historical = Boolean(asOf);
    const controls = element("div", undefined, "filter");
    if (!historical && canReview && review.status === "PENDING" &&
        review.createdBy !== actor.id && review.grant.personaId !== actor.id) {
      controls.append(button("Registrar decisão", () => openOperationalForm("Registrar decisão sobre acesso", `${base}/${encodeURIComponent(review.id)}/decision`, [
        { name: "decision", label: "Decisão", options: { choices: Object.entries(decisionLabels) } },
        { name: "reason", label: "Justificativa" },
      ], "O parecer fica no histórico. A lista de perfis continua a ser administrada separadamente.")));
    }
    if (review.decision === "remove") {
      if (review.removalRecordedAt) {
        controls.append(element("p", `Evidência declarada em ${new Date(review.removalRecordedAt).toLocaleDateString("pt-BR", { timeZone: "UTC" })} UTC`));
        if (review.removalVerifiedAt) {
          controls.append(element("p", `Evidência conferida em ${new Date(review.removalVerifiedAt).toLocaleDateString("pt-BR", { timeZone: "UTC" })} UTC`));
        } else {
          controls.append(element("p", "Aguardando conferência independente"));
          if (review.verificationAction?.allowed) {
            controls.append(button("Conferir evidência de retirada", () => openOperationalForm("Conferir evidência de retirada",
              `${base}/${encodeURIComponent(review.id)}/removal-evidence/verification`, [
                { name: "note", label: "Nota de conferência", options: { maxLength: 500 } },
              ], "Consulte a referência no dossiê da revisão e registre o que foi conferido.")));
          } else if (!historical && review.verificationAction?.blocker === "ACCESS_REMOVAL_VERIFICATION_SEGREGATION") {
            controls.append(element("p", "A conferência exige uma pessoa distinta do titular, do autor do parecer e de quem registrou a evidência."));
          }
        }
      } else {
        controls.append(element("p", "Aguardando registro da evidência de retirada"));
        if (review.evidenceAction?.allowed) {
          controls.append(button("Registrar evidência de retirada", () => openOperationalForm("Registrar evidência de retirada",
            `${base}/${encodeURIComponent(review.id)}/removal-evidence`, [
              { name: "reference", label: "Referência da evidência externa", options: { maxLength: 120 } },
            ], "Informe a referência que documenta a retirada no sistema responsável.")));
        } else if (review.evidenceAction?.blocker === "ACCESS_REMOVAL_SEGREGATION") {
          controls.append(element("p", "O registro exige uma pessoa distinta do titular e de quem emitiu o parecer."));
        }
      }
    }
    const download = element("a", historical ? "Baixar dossiê no corte em JSON" : "Baixar dossiê em JSON", "secondary");
    const dossierQuery = new URLSearchParams({ ...(asOf ? { asOf } : {}),
      ...(review.decision === "remove" ? { evidenceAction: "1", verificationAction: "1" } : {}) });
    download.href = `${base}/${encodeURIComponent(review.id)}/export${dossierQuery.size ? `?${dossierQuery}` : ""}`;
    download.download = "dossie-revisao-acesso.json";
    download.setAttribute("aria-label", `Baixar dossiê da revisão ${review.reference} em JSON${asOf ? ` até ${asOf}` : ""}`);
    controls.append(download);
    const comparison = element("details");
    const comparisonOutput = element("div");
    comparisonOutput.setAttribute("aria-live", "polite");
    comparison.append(element("summary", "Comparar concessão"), comparisonOutput);
    comparison.addEventListener("toggle", async () => {
      if (!comparison.open || comparison.dataset.loading) return;
      comparison.dataset.loading = "true";
      comparisonOutput.textContent = "Consultando catálogo atual…";
      const path = `${base}/${encodeURIComponent(review.id)}/comparison`;
      const query = new URLSearchParams({ includePrevious: "1", ...(asOf ? { asOf } : {}) });
      try {
        const { comparisonStatus, recordedGrant, currentGrant, decisionHistory } = await api(`${path}?${query}`);
        const grantRow = (label, grant) => [label, grant ? roleLabel(grant.role) : "—",
          grant?.approvalLimitMinor == null ? "—" : money(grant.approvalLimitMinor)];
        const report = element("a", "Baixar comparação em JSON", "secondary");
        report.href = `${path}/export?${query}`;
        const date = value => new Date(value).toLocaleDateString("pt-BR", { timeZone: "UTC" });
        const previous = decisionHistory.previousDecision;
        comparisonOutput.replaceChildren(element("p", comparisonLabels[comparisonStatus]),
          makeTable(["Concessão", "Papel", "Alçada de aprovação"], [grantRow("Registrada", recordedGrant), grantRow("Atual", currentGrant)]),
          makeTable(["Parecer", "Decisão"], [
            ["Anterior à abertura", previous ? `${decisionLabels[previous.decision]} · ${date(previous.decidedAt)} UTC` : "Sem parecer anterior"],
            [asOf ? `Nesta revisão até ${asOf} (UTC)` : "Nesta revisão", decisionLabels[decisionHistory.currentDecision] ?? "Pendente"],
          ]),
          report);
      } catch (error) { comparisonOutput.textContent = error.message; }
      finally { delete comparison.dataset.loading; }
    });
    controls.append(comparison);
    const decision = review.decision ? `${decisionLabels[review.decision] ?? review.decision} · ${personLabel(review.decidedBy)} · ${review.decisionReason}` : "Pendente";
    return [review.reference, personLabel(review.grant.personaId), roleLabel(review.grant.role), personLabel(review.createdBy), review.reason, decision, controls];
  };
  const snapshot = element("details", undefined, "accounting-section");
  snapshot.append(element("summary", "Perfis de demonstração da filial"), makeTable(["Perfil", "Papel", "Alçada de aprovação"],
    grants.map(grant => [personLabel(grant.personaId), roleLabel(grant.role), grant.approvalLimitMinor != null ? money(grant.approvalLimitMinor) : "—"])));
  const coverage = element("details", undefined, "accounting-section");
  const coverageOutput = element("div");
  const coveragePath = "/api/access-review/coverage";
  coverageOutput.setAttribute("aria-live", "polite");
  coverage.append(element("summary", "Cobertura das revisões de acesso"), coverageOutput);
  coverage.addEventListener("toggle", async () => {
    if (!coverage.open || coverage.dataset.loading) return;
    coverage.dataset.loading = "true";
    coverageOutput.textContent = "Consultando a cobertura do catálogo…";
    try {
      const report = await api(coveragePath);
      const { totals } = report;
      const link = (id, label) => {
        const download = element("a", label, "secondary");
        download.href = `${base}/${encodeURIComponent(id)}/export`;
        return download;
      };
      const download = element("a", "Baixar cobertura em JSON", "secondary");
      download.href = `${coveragePath}?download=1`;
      coverageOutput.replaceChildren(makeTable(["Sem decisão", "Decisão para a concessão atual", "Concessão alterada desde a decisão", "Revisões pendentes"],
        [[totals.withoutDecision, totals.matchingDecision, totals.changedGrant, totals.pending]]),
      report.coverage.length ? makeTable(["Perfil", "Papel atual", "Última decisão", "Conferência", "Revisão pendente"],
        report.coverage.map(({ grant, latestDecision, pendingReviewId, changedFields }) => [
          personLabel(grant.personaId), roleLabel(grant.role),
          latestDecision ? link(latestDecision.reviewId, decisionLabels[latestDecision.decision]) : "—",
          latestDecision ? changedFields.map(key => key === "role" ? "Papel alterado" : "Alçada alterada").join(", ") || "Concessão correspondente"
            : "Sem decisão registrada",
          pendingReviewId ? link(pendingReviewId, "Baixar dossiê pendente") : "—",
        ])) : element("p", "Nenhuma concessão cadastrada para esta filial."), download);
    } catch (error) { coverageOutput.textContent = error.message; }
    finally { delete coverage.dataset.loading; }
  });
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar revisões", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da revisão", { optional: true, choices: [["", "Todas"], ["PENDING", "Pendentes"], ["REVIEWED", "Revisadas"]] }),
    field("decision", "Parecer", { optional: true, choices: [["", "Todos"], ...Object.entries(decisionLabels)] }),
    field("removalEvidence", "Evidência das retiradas recomendadas", { optional: true,
      choices: [["", "Qualquer revisão"], ["ALL", "Todas as recomendações de retirada"],
        ["PENDING", "Sem evidência registrada"], ["RECORDED", "Com evidência registrada"],
        ["AWAITING_VERIFICATION", "Aguardando conferência"], ["VERIFIED", "Evidência conferida"]] }),
    field("id", "UUID da revisão", { optional: true, maxLength: 36 }),
    field("openedFrom", "Abertas a partir de (UTC)", { optional: true, type: "date" }),
    field("openedTo", "Abertas até (UTC)", { optional: true, type: "date" }),
    field("decidedFrom", "Parecer a partir de (UTC)", { optional: true, type: "date" }),
    field("decidedTo", "Parecer até (UTC)", { optional: true, type: "date" }),
    field("evidenceRecordedFrom", "Evidência de retirada registrada a partir de (UTC)", { optional: true, type: "date" }),
    field("evidenceRecordedTo", "Evidência de retirada registrada até (UTC)", { optional: true, type: "date" }),
    field("verifiedFrom", "Conferência da retirada a partir de (UTC)", { optional: true, type: "date" }),
    field("verifiedTo", "Conferência da retirada até (UTC)", { optional: true, type: "date" }),
    field("asOf", "Situação ao fim de (UTC)", { optional: true, type: "date" }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const output = element("div");
  function show({ reviews, total, nextCursor, removalSummary, asOf }, params) {
    const download = element("a", "Baixar resumo desta página em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    output.replaceChildren(reviews.length
      ? makeTable(["Referência", "Perfil", "Papel", "Solicitante", "Motivo", "Parecer", "Ações"], reviews.map(review => reviewRow(review, asOf)))
      : element("p", "Nenhuma revisão neste recorte da filial."), download);
    notice.textContent = `${total} revisões no recorte.`;
    if (asOf) notice.textContent += ` Situação ao fim de ${asOf} (UTC).`;
    if (removalSummary) {
      notice.textContent += ` Entre as recomendações de retirada que atendem aos demais filtros, ${removalSummary.pending} aguardam evidência e ${removalSummary.recorded} têm evidência registrada.`;
    }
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
    notice.textContent = "Consultando revisões…";
    try {
      show(await api(`${base}?${params}&evidenceAction=1&verificationAction=1`), params);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set("limit", "50");
    void load(params);
  });
  show(registry, new URLSearchParams({ limit: "50" }));
  container.replaceChildren(header, form, notice, output,
    renderAccessFollowUp({ api, element, button, field, makeTable, personLabel, roleLabel, decisionLabels, base, grants }),
    renderAccessCutComparison({ api, element, field, makeTable, personLabel, roleLabel, decisionLabels, grants }), coverage, snapshot);
}

function renderAccessCutComparison({ api, element, field, makeTable, personLabel, roleLabel, decisionLabels, grants }) {
  const endpoint = "/api/access-review/coverage/comparison";
  const labels = { decision: "Último parecer", pending: "Revisão pendente", evidence: "Evidência de retirada", verification: "Conferência" };
  const panel = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Comparar datas de corte", "secondary");
  submit.type = "submit";
  form.append(field("from", "Primeira data de corte (UTC)", { type: "date" }),
    field("to", "Segunda data de corte (UTC)", { type: "date" }),
    field("personaId", "Perfil", { optional: true, choices: [["", "Todos"], ...grants.map(({ personaId }) => [personaId, personLabel(personaId)])
      .sort((left, right) => left[1].localeCompare(right[1], "pt-BR"))] }),
    field("stage", "Etapa da transição", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const dateLabel = value => value ? new Date(value).toLocaleString("pt-BR", { timeZone: "UTC" }) : "—";
  const stageValue = (snapshot, stage) => {
    if (stage === "decision") return snapshot.latestDecision
      ? `${decisionLabels[snapshot.latestDecision.decision]} · ${dateLabel(snapshot.latestDecision.decidedAt)}` : "—";
    if (stage === "pending") return dateLabel(snapshot.pendingOpenedAt);
    return dateLabel(stage === "evidence" ? snapshot.removalRecordedAt : snapshot.removalVerifiedAt);
  };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    const query = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    output.textContent = "Comparando a trilha de revisões…";
    try {
      const report = await api(`${endpoint}?${query}`);
      output.replaceChildren(element("p",
        `${report.summary.changed} de ${report.summary.grants} concessões no recorte tiveram mudança entre os cortes.`),
        makeTable(["Etapa", "Concessões com mudança"], Object.entries(labels).map(([key, label]) => [label, report.summary.byStage[key]])));
      if (report.filters.stage) output.append(element("p",
        `${report.summary.matching} concessão(ões) com mudança em ${labels[report.filters.stage].toLocaleLowerCase("pt-BR")}.`));
      if (report.entries.length) output.append(makeTable(["Perfil", "Papel", "Etapa", "Primeiro corte", "Segundo corte"],
        report.entries.flatMap(({ grant, changedStages, before, after }) =>
          changedStages.filter(stage => !report.filters.stage || report.filters.stage === stage)
            .map(stage => [personLabel(grant.personaId), roleLabel(grant.role), labels[stage],
            stageValue(before, stage), stageValue(after, stage)]))));
      else output.append(element("p", "Nenhuma transição corresponde aos filtros."));
      const download = element("a", "Baixar comparação em JSON", "secondary");
      download.href = `${endpoint}?${query}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  panel.append(element("summary", "Comparar revisões entre datas de corte"), form, output);
  return panel;
}

function renderAccessFollowUp({ api, element, button, field, makeTable, personLabel, roleLabel, decisionLabels, base, grants }) {
  const path = "/api/access-review/coverage/follow-up";
  const labels = { REMOVAL_RECOMMENDED: "Retirada recomendada", INVESTIGATION_RECOMMENDED: "Investigação recomendada",
    GRANT_CHANGED: "Concessão alterada", WITHOUT_DECISION: "Sem decisão", REVIEW_AGE: "Idade mínima atingida",
    PENDING_REVIEW: "Revisão pendente" };
  const changedFieldLabels = { role: "Papel", approvalLimitMinor: "Alçada" };
  const section = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar acompanhamento", "secondary");
  submit.type = "submit";
  const roles = [...new Set(grants.map(grant => grant.role))].map(role => [role, roleLabel(role)])
    .sort((left, right) => left[1].localeCompare(right[1], "pt-BR"));
  form.append(field("asOf", "Data de corte (UTC)", { type: "date", optional: true }),
    field("minimumAge", "Idade mínima da decisão em dias completos", { type: "number", min: 0, max: 3650, value: 90 }),
    field("minimumPendingAge", "Idade mínima da revisão pendente em dias completos", { type: "number", min: 0, max: 3650, optional: true }),
    field("reason", "Motivo do acompanhamento", { optional: true, choices: [["", "Todos"], ...Object.entries(labels)] }),
    field("grantRole", "Papel vigente", { optional: true, choices: [["", "Todos"], ...roles] }),
    field("changedField", "Campo alterado", { optional: true, choices: [["", "Todos"], ...Object.entries(changedFieldLabels)] }),
    field("latestDecision", "Última decisão", { optional: true, choices: [["", "Todas"], ["NONE", "Sem decisão"], ...Object.entries(decisionLabels)] }),
    field("latestRemovalEvidence", "Evidência do último parecer de retirada", { optional: true,
      choices: [["", "Qualquer parecer"], ["ALL", "Todas as retiradas recomendadas"], ["PENDING", "Sem evidência"],
        ["RECORDED", "Com evidência"], ["OVERDUE", "Sem evidência no prazo"],
        ["RECORDED_ON_TIME", "Evidência entregue no prazo"], ["RECORDED_LATE", "Evidência entregue fora do prazo"],
        ["AWAITING_VERIFICATION", "Aguardando conferência"], ["VERIFIED", "Evidência conferida"],
        ["VERIFICATION_OVERDUE", "Conferência em atraso"], ["VERIFIED_ON_TIME", "Conferida no prazo"],
        ["VERIFIED_LATE", "Conferida fora do prazo"]] }),
    field("removalDeadlineDays", "Prazo da evidência em dias completos", { type: "number", min: 0, max: 3650, optional: true }),
    field("removalByRole", "Retiradas por papel", { optional: true, choices: [["", "Omitir"], ["1", "Mostrar"]] }),
    field("verificationDeadlineDays", "Prazo da conferência em dias completos", { type: "number", min: 0, max: 3650, optional: true }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const output = element("div");
  const docket = (id, label, personaId, asOf) => {
    const link = element("a", label);
    link.href = `${base}/${encodeURIComponent(id)}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ""}`;
    link.setAttribute("aria-label", `${label} para ${personLabel(personaId)}, baixar dossiê em JSON`);
    return link;
  };
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = "Consultando concessões da filial…";
    output.replaceChildren();
    try {
      const { summary, entries, nextCursor, filters } = await api(`${path}?${params}`);
      notice.textContent = `${summary.matching} concessões no recorte. ${summary.followUp} de ${summary.grants} concessões da filial exigem acompanhamento.`;
      if (filters.asOf) {
        notice.textContent += ` Eventos e dossiês até ${filters.asOf} (UTC), para as concessões do cadastro atual.`;
      }
      const evidenceColumns = summary.removalSummary ? ["Evidência de retirada", "Dias decorridos", "Conferência"] : [];
      const showRemovalTimeliness = summary.removalSummary?.recordedOnTime !== undefined;
      const showVerificationTime = filters.verificationDeadlineDays !== undefined;
      if (showRemovalTimeliness) evidenceColumns.splice(2, 0, "Pontualidade da entrega");
      if (showVerificationTime) evidenceColumns.push("Dias para conferência", "Pontualidade");
      const download = element("a", "Baixar acompanhamento em JSON", "secondary");
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(makeTable(["Motivo", "Concessões na filial"],
        Object.entries(labels).map(([code, label]) => [label, summary.byReason[code]])),
      entries.length ? makeTable(["Perfil", "Papel", "Motivos", "Campos alterados", "Dias desde a decisão", "Última decisão", "Dias em revisão",
        "Revisão pendente", ...evidenceColumns],
        entries.map(({ grant, reasons, changedFields, decisionAgeDays, latestDecision, pendingReviewId, pendingAgeDays, removalFollowUp }) => [
          personLabel(grant.personaId), roleLabel(grant.role), reasons.map(code => labels[code]).join(", "),
          changedFields.map(field => changedFieldLabels[field]).join(", ") || "—", decisionAgeDays ?? "—",
          latestDecision ? docket(latestDecision.reviewId, decisionLabels[latestDecision.decision], grant.personaId, filters.asOf) : "—",
          pendingAgeDays ?? "—", pendingReviewId ? docket(pendingReviewId, "Revisão pendente", grant.personaId, filters.asOf) : "—",
          ...(removalFollowUp ? [removalFollowUp.status === "RECORDED" ? "Registrada" : removalFollowUp.overdue ? "Em atraso" : "Pendente",
            removalFollowUp.elapsedDays,
            ...(showRemovalTimeliness ? [
              { RECORDED_ON_TIME: "No prazo", RECORDED_LATE: "Fora do prazo" }[removalFollowUp.removalTimeliness] ?? "—",
            ] : []), removalFollowUp.verifiedAt
              ? new Date(removalFollowUp.verifiedAt).toLocaleDateString("pt-BR", { timeZone: "UTC" })
              : removalFollowUp.verificationOverdue ? "Em atraso" : removalFollowUp.verificationStatus === "AWAITING_VERIFICATION" ? "Pendente" : "—",
            ...(showVerificationTime ? [removalFollowUp.verificationElapsedDays ?? "—",
              { VERIFIED_ON_TIME: "No prazo", VERIFIED_LATE: "Fora do prazo" }[removalFollowUp.verificationTimeliness] ?? "—"] : [])] : []),
        ])) : element("p", "Nenhuma concessão corresponde ao recorte."), download);
      if (summary.removalSummary) {
        const deadline = filters.removalDeadlineDays;
        const removalCounts = row => [row.pending, row.recorded, row.awaitingVerification, row.verified, ...(deadline === null ? [] : [row.overdue]),
          ...(showRemovalTimeliness ? [row.recordedOnTime, row.recordedLate] : []),
          ...(showVerificationTime ? [row.verificationOverdue, row.verifiedOnTime, row.verifiedLate] : [])];
        const roles = summary.removalByRole;
        output.prepend(makeTable([...(roles ? ["Papel"] : []), "Evidência pendente", "Evidência registrada", "Aguardando conferência", "Evidência conferida",
          ...(deadline === null ? [] : [`Evidências pendentes há pelo menos ${deadline} dias`]),
          ...(showRemovalTimeliness ? ["Entregues no prazo", "Entregues fora do prazo"] : []),
          ...(showVerificationTime ? [`Conferências pendentes há pelo menos ${filters.verificationDeadlineDays} dias`,
            "Conferidas no prazo", "Conferidas fora do prazo"] : [])],
          roles ? [["Total do recorte", ...removalCounts(summary.removalSummary)],
            ...roles.map(row => [roleLabel(row.role), ...removalCounts(row)])] : [removalCounts(summary.removalSummary)]));
      }
      if (summary.byChangedField) {
        output.prepend(makeTable(["Campo alterado", "Concessões na filial"],
          Object.entries(changedFieldLabels).map(([field, label]) => [label, summary.byChangedField[field]])));
      }
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set("cursor", cursor);
        else page.delete("cursor");
        void load(page);
      };
      if (params.has("cursor")) output.append(button("Primeira página", () => visit()));
      if (nextCursor) output.append(button("Próxima página", () => visit(nextCursor)));
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value !== ""));
    params.set("limit", "50");
    if (params.has("removalDeadlineDays")) params.set("removalTimeliness", "1");
    void load(params);
  });
  section.append(element("summary", "Acompanhamento das revisões de acesso"), form, notice, output);
  return section;
}

export function renderCommercialContacts(registry, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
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
    })) : element("p", "Nenhum contato encontrado nesta consulta.");
  }
  let cursor = registry.nextCursor;
  let applied = new URLSearchParams();
  const form = element("form", undefined, "filter");
  const label = element("label", "Situação do contato", "field");
  const select = element("select");
  for (const [value, caption] of [["ALL", "Todos"], ["ACTIVE", "Ativos"], ["INACTIVE", "Inativos"]]) {
    const option = element("option", caption);
    option.value = value;
    select.append(option);
  }
  label.append(select);
  const submit = element("button", "Consultar contatos", "secondary");
  submit.type = "submit";
  select.name = "status";
  form.append(label, field("name", "Trecho do nome profissional", { optional: true, maxLength: 120 }),
    field("partnerId", "UUID do cliente", { optional: true, maxLength: 36 }), submit);
  const more = button("Carregar mais contatos", () => load(true));
  function renderPage(contacts, params) {
    const page = element("div");
    const download = element("a", "Baixar metadados desta página em JSON", "secondary");
    download.href = `${base}/export${params.size ? `?${params}` : ""}`;
    page.append(render(contacts), download);
    return page;
  }
  async function load(append) {
    const params = append ? new URLSearchParams(applied) : new URLSearchParams([["limit", "50"],
      ...[...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value)]);
    if (append) params.set("cursor", cursor);
    more.disabled = select.disabled = submit.disabled = true;
    status.textContent = "Consultando contatos…";
    try {
      const page = await api(`${base}?${params}`);
      if (append && page.contacts.length) result.append(renderPage(page.contacts, params));
      if (!append) result.replaceChildren(renderPage(page.contacts, params));
      applied = new URLSearchParams(params);
      applied.delete("cursor");
      cursor = page.nextCursor;
      more.hidden = !cursor;
      status.textContent = page.total === undefined ? `${page.contacts.length} contato(s) nesta página.`
        : `${page.total} contatos no recorte. ${page.contacts.length} nesta página.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      more.disabled = select.disabled = submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!submit.disabled) void load(false);
  });
  more.hidden = !cursor;
  result.append(renderPage(registry.contacts, new URLSearchParams()));
  section.append(header, form, status, result, more);
  return section;
}

export function renderCommercialQuotations(registry, opportunities, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney }) {
  const base = "/api/crm/quotations";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  const status = { DRAFT: "Rascunho", SUBMITTED: "Em revisão", APPROVED: "Aprovada", REJECTED: "Rejeitada" };
  const labels = { revise: "Revisar", submit: "Enviar para revisão", approve: "Aprovar", reject: "Rejeitar" };
  const reason = { name: "reason", label: "Justificativa" };
  const available = opportunities.filter(item => ["OPEN", "QUALIFIED", "PROPOSAL"].includes(item.status)
    && !registry.quotations.some(quote => quote.opportunityId === item.id));
  const linesField = quote => ({
    name: "lines", label: "Itens em JSON", jsonArray: true, options: { multiline: true, maxLength: 30000,
      value: quote ? JSON.stringify(quote.lines.map(({ sku, quantity, unitPriceMinor }) => ({ sku, quantity, unitPriceMinor })), null, 2) : "",
      placeholder: '[{"sku":"ITEM-01","quantity":2,"unitPriceMinor":1500}]' },
  });
  header.append(element("h3", "Cotações comerciais"));
  if (actor.role === "crm_agent" && available.length) header.append(button("Criar cotação", () => openOperationalForm("Criar cotação", base, [
    { name: "opportunityId", label: "Oportunidade", options: { choices: available.map(item => [item.id, `${item.title} · ${item.partnerName}`]) } },
    linesField(), reason,
  ], "Informe SKU, quantidade inteira e preço unitário em unidades monetárias mínimas para cada item.")));
  const renderRow = quote => {
    const workspace = element("div", undefined, "filter");
    const path = `${base}/${encodeURIComponent(quote.id)}`;
    const opportunity = opportunities.find(item => item.id === quote.opportunityId);
    const details = element("details");
    details.append(element("summary", "Itens e histórico"), makeTable(["SKU", "Quantidade", "Preço unitário"], quote.lines.map(line => [
      line.sku, line.quantity, accountingMoney(line.unitPriceMinor, quote.currency),
    ])));
    const history = element("div");
    details.append(history);
    details.addEventListener("toggle", async () => {
      if (!details.open || details.dataset.loaded) return;
      history.textContent = "Carregando histórico…";
      try {
        const { quotation } = await api(path);
        history.replaceChildren(element("h4", "Histórico de decisões"), makeTable(["Revisão", "Ação", "Justificativa"], quotation.history.map(event => [
          event.revision, labels[event.action] ?? "Cadastro", event.reason,
        ])), element("h4", "Versões de preços"), makeTable(["Revisão", "Total", "Itens", "Dossiê"],
          quotation.revisions.map(revision => {
            const prices = element("details");
            prices.append(element("summary", "Ver itens"), makeTable(["SKU", "Quantidade", "Preço unitário"],
              revision.lines.map(line => [line.sku, line.quantity, accountingMoney(line.unitPriceMinor, quote.currency)])));
            const dossier = element("a", `Baixar revisão ${revision.revision} em JSON`);
            dossier.href = `${path}/revisions/${revision.revision}/export`;
            return [revision.revision, accountingMoney(revision.totalMinor, quote.currency), prices, dossier];
          })));
        if (quotation.historyTruncated || quotation.revisionsTruncated) history.append(element("p", "Exibindo os registros mais recentes."));
        details.dataset.loaded = "true";
      } catch (error) { history.textContent = error.message; }
    });
    const active = opportunity && ["OPEN", "QUALIFIED", "PROPOSAL"].includes(opportunity.status);
    const actions = [];
    if (actor.role === "crm_agent" && active && quote.status !== "SUBMITTED") {
      actions.push("revise");
      if (quote.status === "DRAFT") actions.push("submit");
    }
    if (actor.role === "crm_manager" && quote.status === "SUBMITTED") {
      if (active) actions.push("approve");
      actions.push("reject");
    }
    for (const action of actions) workspace.append(button(labels[action], () => openOperationalForm(`${labels[action]} cotação`,
      `${path}/actions/${action}`, action === "revise" ? [linesField(quote), reason] : [reason], "", { version: quote.version })));
    return [opportunity?.title ?? quote.opportunityId, quote.partnerName, quote.revision, status[quote.status],
      accountingMoney(quote.totalMinor, quote.currency), details, workspace];
  };
  const output = element("div");
  const notice = element("p");
  notice.setAttribute("role", "status");
  function show({ quotations, truncated }, query = "") {
    output.replaceChildren(quotations.length
      ? makeTable(["Oportunidade", "Cliente", "Revisão", "Situação", "Total", "Detalhes", "Ações"], quotations.map(renderRow))
      : element("p", "Nenhuma cotação neste recorte da filial."));
    if (truncated) output.append(element("p", "Exibindo as cotações mais recentes."));
    const download = element("a", "Baixar este recorte de cotações em JSON", "secondary");
    download.href = `${base}/export${query}`;
    output.append(download);
  }
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar cotações", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da cotação", { optional: true, choices: [["", "Todas"], ...Object.entries(status)] }), submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const selected = new FormData(form).get("status");
    const query = selected ? `?${new URLSearchParams({ status: selected })}` : "";
    submit.disabled = true;
    notice.textContent = "Consultando cotações…";
    try {
      show(await api(base + query), query);
      notice.textContent = "";
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  show(registry);
  section.append(header, form, notice, output);
  return section;
}

export function renderQuotationsForSale(registry, { api, element, field, button, makeTable, accountingMoney, openOperationalForm, purchaseNumber }) {
  const path = "/api/crm/quotations/sale-readiness";
  const details = element("details", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Consultar cotações", "secondary");
  submit.type = "submit";
  const labels = { READY: "Pronta", BLOCKED: "Com pendências", CONVERTED: "Convertida" };
  const blockers = { OPPORTUNITY_LOST: "Oportunidade perdida", OPPORTUNITY_ALREADY_LINKED: "Oportunidade vinculada a pedido",
    CUSTOMER_UNAVAILABLE: "Cliente indisponível", AMOUNT_UNSUPPORTED: "Preço não positivo ou total acima do limite",
    PRODUCT_UNAVAILABLE: "Produtos indisponíveis" };
  form.append(field("status", "Prontidão para venda", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("partnerId", "UUID do cliente", { optional: true, maxLength: 36 }),
    field("opportunityId", "UUID da oportunidade", { optional: true, maxLength: 36 }), submit);
  function show(report) {
    const rows = report.quotations.map(quote => {
      let action = quote.blockers.map(code => code === "PRODUCT_UNAVAILABLE"
        ? `${blockers[code]} (${quote.unavailableSkus.join(", ")})` : blockers[code]).join(" · ");
      if (quote.conversion) action = `Venda ${purchaseNumber({ id: quote.conversion.salesOrderId })}`;
      if (quote.readinessStatus === "READY") action = button("Criar rascunho", () => openOperationalForm("Criar venda a partir da cotação",
        `/api/crm/quotations/${encodeURIComponent(quote.id)}/sales-orders`, [{ name: "reason", label: "Justificativa" }],
        "O rascunho usa os itens e preços da versão aprovada e segue o fluxo normal da venda.", { version: quote.version }));
      return [quote.opportunityTitle ?? quote.opportunityId, quote.partnerName, quote.revision,
        accountingMoney(quote.totalMinor, quote.currency), labels[quote.readinessStatus], action];
    });
    const { ready, blocked, converted } = report.summary;
    output.replaceChildren(element("p", `${ready} prontas, ${blocked} com pendências e ${converted} convertidas.`),
      rows.length ? makeTable(["Oportunidade", "Cliente", "Revisão", "Total", "Prontidão", "Pendências ou venda"], rows)
        : element("p", "Nenhuma cotação neste recorte da filial."));
    if (report.filteredCount !== undefined) output.append(element("p", `${report.filteredCount} cotações no recorte.`));
    const page = new URLSearchParams(Object.entries(report.filters).filter(([, value]) => value !== null));
    const visit = cursor => {
      const next = new URLSearchParams(page);
      if (cursor) next.set("cursor", cursor);
      else next.delete("cursor");
      void load(next);
    };
    if (page.has("cursor")) output.append(button("Primeira página", () => visit()));
    if (report.nextCursor) output.append(button("Próxima página", () => visit(report.nextCursor)));
    const download = element("a", "Baixar prontidão para venda em JSON", "secondary");
    download.href = `${path}?${new URLSearchParams([...page, ["download", "1"]])}`;
    output.append(download);
  }
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = "Consultando cotações…";
    try { show(await api(`${path}?${query}`)); }
    catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selection = [...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value);
    void load(new URLSearchParams([...selection, ["limit", "50"]]));
  });
  show(registry);
  details.append(element("summary", "Prontidão de cotações para venda"), form, output);
  return details;
}

export function renderServiceTickets(registry, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate, purchaseNumber }) {
  const base = "/api/crm/service-tickets";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Atendimento comercial"));
  if (actor.role === "crm_agent") header.append(button("Abrir chamado", () => openOperationalForm("Abrir chamado de atendimento", base, [
    { name: "partnerId", customer: true },
    { name: "salesOrderId", serviceSale: true, options: { optional: true } },
    { name: "subject", label: "Assunto" },
    { name: "description", label: "Descrição", options: { multiline: true } },
  ])));
  const labels = { OPEN: "Aberto", IN_PROGRESS: "Em atendimento", RESOLVED: "Resolvido", CLOSED: "Encerrado" };
  const deadlineLabels = { ON_TRACK: "No prazo", OVERDUE: "Em atraso", MET: "Resolvido no prazo", MISSED: "Resolvido fora do prazo" };
  const actionLabels = { create: "Abertura", start: "Iniciar atendimento", resolve: "Registrar resolução", close: "Encerrar", reopen: "Reabrir" };
  function ticketRow(ticket) {
    const path = `${base}/${encodeURIComponent(ticket.id)}`;
    const detail = element("details");
    const history = element("div");
    detail.append(element("summary", "Descrição e histórico"), element("p", ticket.description), element("p", `UUID do chamado: ${ticket.id}`));
    if (ticket.salesOrderId) detail.append(element("p", `UUID do pedido de venda: ${ticket.salesOrderId}`));
    detail.append(history);
    detail.addEventListener("toggle", async () => {
      if (!detail.open || detail.dataset.loaded || detail.dataset.loading) return;
      detail.dataset.loading = "true";
      history.textContent = "Carregando histórico…";
      try {
        const { ticket: current } = await api(path);
        history.replaceChildren(makeTable(["Data", "Evento", "Situação", "Registro"], current.history.map(event => [
          activityDate(event.occurredAt), actionLabels[event.action] ?? event.action, labels[event.status], event.reason ?? "—",
        ])));
        if (current.historyTruncated) history.append(element("p", "Exibindo os eventos mais recentes."));
        const download = element("a", "Baixar histórico do atendimento em JSON", "secondary");
        download.href = `${path}/history/export`;
        const dossier = element("a", "Baixar dossiê do chamado em JSON", "secondary");
        dossier.href = `${path}/dossier/export`;
        const downloads = element("div", undefined, "filter");
        downloads.append(download, dossier);
        history.append(downloads, renderSlaCycles(path));
        detail.dataset.loaded = "true";
      } catch (error) { history.textContent = error.message; }
      finally { delete detail.dataset.loading; }
    });
    const actions = element("div", undefined, "filter");
    const available = actor.role === "crm_agent" ? { OPEN: ["start"], IN_PROGRESS: ["resolve"] }
      : { RESOLVED: ["close"], CLOSED: ["reopen"] };
    for (const action of available[ticket.status] ?? []) actions.append(button(actionLabels[action],
      () => openOperationalForm(actionLabels[action], `${path}/actions/${action}`, [{ name: "reason", label: "Registro do atendimento" }], "",
        { version: ticket.version })));
    actions.append(renderEscalations(`${path}/escalations`));
    const level = ticket.serviceLevel;
    return [ticket.subject, ticket.partnerName, ticket.salesOrderId ? purchaseNumber({ id: ticket.salesOrderId }) : "—", labels[ticket.status],
      level ? `${activityDate(level.dueAt)} · ${deadlineLabels[level.status]}` : "—", detail, actions];
  }
  const columns = ["Assunto", "Cliente", "Venda", "Situação", "Prazo de resolução", "Detalhes", "Ações"];
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar chamados", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação do chamado", { optional: true, choices: [["", "Todas"], ...Object.entries(labels)] }),
    field("ticketId", "UUID do chamado", { optional: true, maxLength: 36 }),
    field("salesOrderId", "UUID do pedido de venda", { optional: true, maxLength: 36 }),
    field("subject", "Trecho do assunto", { optional: true, maxLength: 160 }), submit);
  const notice = element("p");
  notice.setAttribute("role", "status");
  const results = element("div");
  const firstPage = () => new URLSearchParams({ limit: "50" });
  function show({ tickets, total, nextCursor }, params = firstPage()) {
    const rows = tickets.map(ticketRow);
    results.replaceChildren(rows.length ? makeTable(columns, rows) : element("p", "Nenhum chamado neste recorte da filial."));
    results.append(element("p", `${total} chamados no recorte.`));
    const download = element("a", "Baixar este recorte de chamados em JSON", "secondary");
    download.href = `${base}/export?${params}`;
    results.append(download);
    if (params.has("cursor")) results.append(button("Primeira página", () => {
      const first = new URLSearchParams(params);
      first.delete("cursor");
      void loadTickets(first);
    }));
    if (nextCursor) results.append(button("Próxima página", () => {
      const next = new URLSearchParams(params);
      next.set("cursor", nextCursor);
      void loadTickets(next);
    }));
  }
  async function loadTickets(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = "Consultando chamados…";
    try {
      show(await api(`${base}?${params}`), params);
      notice.textContent = "";
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const params = firstPage();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    void loadTickets(params);
  });
  show(registry);
  section.append(header, renderSlaQueue(), form, notice, results);
  return section;

  function renderSlaCycles(path) {
    const panel = element("details");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    panel.append(element("summary", "Ciclos de resolução e prazo"), output);
    const results = { ...deadlineLabels, NO_SLA: "Sem meta registrada", UNAVAILABLE: "Horário de resolução indisponível" };
    const sources = { TICKET_RESOLUTION: "Resolução do chamado", RESOLUTION_EVENT: "Evento de resolução" };
    panel.addEventListener("toggle", async () => {
      if (!panel.open || panel.dataset.loading || panel.dataset.loaded) return;
      panel.dataset.loading = "true";
      output.textContent = "Consultando ciclos de resolução…";
      try {
        const { dueAt, targetMinutes, policyVersion, cycleCount, cycles, truncated } = await api(`${path}/sla-cycles`);
        const format = value => value ? activityDate(value) : "—";
        output.replaceChildren(element("p", dueAt
          ? `Prazo original ${format(dueAt)} · Política v${policyVersion} · ${targetMinutes} minutos`
          : "Chamado sem meta de resolução registrada."),
        makeTable(["Ciclo (versão)", "Aberto em", "Resolvido em", "Encerrado em", "Resultado", "Fonte do horário de resolução"],
          cycles.map(row => [row.current ? `${row.version} · Atual` : row.version, format(row.openedAt), format(row.resolvedAt),
            format(row.closedAt), results[row.result], sources[row.resolutionSource] ?? "—"])));
        if (truncated) output.append(element("p", `Exibindo os ciclos mais recentes de um total de ${cycleCount}.`));
        const download = element("a", "Baixar ciclos de resolução em JSON", "secondary");
        download.href = `${path}/sla-cycles?download=1`;
        output.append(download);
        panel.dataset.loaded = "true";
      } catch (error) { output.textContent = error.message; }
      finally { delete panel.dataset.loading; }
    });
    return panel;
  }

  function renderEscalations(path) {
    const panel = element("details");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    panel.append(element("summary", "Escalonamento interno"), output);
    panel.addEventListener("toggle", async () => {
      if (!panel.open || panel.dataset.loaded || panel.dataset.loading) return;
      panel.dataset.loading = "true";
      output.textContent = "Consultando escalonamentos…";
      try {
        const { escalations, truncated, eligible } = await api(path);
        output.replaceChildren();
        if (eligible && actor.role === "crm_agent") output.append(button("Escalonar atendimento vencido", () => openOperationalForm(
          "Escalonar atendimento vencido", path, [
            { name: "evidenceReference", label: "Referência da evidência", options: { maxLength: 160 } },
            { name: "reason", label: "Motivo do escalonamento", options: { multiline: true, maxLength: 400 } },
          ], "O registro fica disponível à gerência na fila interna.")));
        const rows = escalations.map(row => [row.cycleVersion, activityDate(row.dueAt), activityDate(row.createdAt), row.evidenceReference, row.reason,
          row.status === "PENDING" ? "Aguardando ciência" : "Ciência registrada", row.note ?? "—",
          actor.role === "crm_manager" && row.status === "PENDING" && row.createdBy !== actor.id ? button("Registrar ciência", () => openOperationalForm(
            "Registrar ciência do escalonamento", `${path}/${encodeURIComponent(row.id)}/acknowledge`, [{ name: "note", label: "Parecer", options: { maxLength: 400 } }],
          )) : "—",
        ]);
        output.append(rows.length ? makeTable(["Ciclo", "Prazo", "Escalonado em", "Evidência", "Motivo", "Situação", "Parecer", "Ações"], rows)
          : element("p", "Nenhum escalonamento registrado."));
        if (truncated) output.append(element("p", "Exibindo os escalonamentos mais recentes."));
        panel.dataset.loaded = "true";
      } catch (error) { output.textContent = error.message; }
      finally { delete panel.dataset.loading; }
    });
    return panel;
  }

  function renderSlaQueue() {
    const queue = element("details", undefined, "accounting-section");
    const filters = element("form", undefined, "filter");
    const result = element("div");
    const submit = element("button", "Consultar fila", "secondary");
    submit.type = "submit";
    result.setAttribute("aria-live", "polite");
    const buckets = { OVERDUE: "Em atraso", DUE_SOON: "Próximos do vencimento", ON_TRACK: "No prazo", NO_SLA: "Sem meta", RESOLVED_LATE: "Resolvidos após o prazo" };
    filters.append(field("bucket", "Faixa de prazo", { choices: [["ALL", "Todas"], ...Object.entries(buckets)] }),
      field("soonMinutes", "Antecedência em minutos", { type: "number", min: 1, max: 10080, value: 1440 }),
      field("partnerId", "UUID do cliente", { maxLength: 36, optional: true }), submit);
    queue.append(element("summary", "Fila por prazo de atendimento"), filters, result);
    function selectedFilters() {
      const entries = [...new FormData(filters)].map(([key, input]) => [key, input.trim()]).filter(([, input]) => input);
      return new URLSearchParams(entries);
    }
    async function load(query = selectedFilters()) {
      if (submit.disabled) return;
      submit.disabled = true;
      result.textContent = "Consultando prazos de atendimento…";
      try {
        const { asOf, dueSoonThrough, counts, tickets, nextCursor } = await api(`${base}/sla-queue?${query}`);
        result.replaceChildren(element("p", `Consulta em ${activityDate(asOf)} · próximos vencimentos até ${activityDate(dueSoonThrough)}`),
          makeTable(Object.values(buckets), [Object.keys(buckets).map(key => counts[key])]),
          tickets.length ? makeTable(["Faixa", ...columns], tickets.map(ticket => [buckets[ticket.slaBucket], ...ticketRow(ticket)]))
            : element("p", "Nenhum chamado no recorte selecionado."));
        const download = element("a", "Baixar fila de prazos em JSON", "secondary");
        download.href = `${base}/sla-queue/export?${query}`;
        download.download = "fila-prazos-atendimento.json";
        const navigation = element("div", undefined, "filter");
        navigation.append(download);
        if (query.has("cursor")) {
          const first = new URLSearchParams(query);
          first.delete("cursor");
          navigation.append(button("Primeira página da fila", () => load(first)));
        }
        if (nextCursor) {
          const next = new URLSearchParams(query);
          next.set("cursor", nextCursor);
          navigation.append(button("Próxima página da fila", () => load(next)));
        }
        result.append(navigation);
        queue.dataset.loaded = "true";
      } catch (error) { result.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    filters.addEventListener("submit", event => { event.preventDefault(); void load(); });
    queue.addEventListener("toggle", () => { if (queue.open && !queue.dataset.loaded) void load(); });
    return queue;
  }
}

export function renderServiceLevelPolicies(registry, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = "/api/crm/service-levels";
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Níveis de serviço do atendimento"));
  const latest = registry.policies[0];
  if (actor.role === "crm_manager") header.append(button("Registrar meta", () => openOperationalForm("Registrar nova meta de resolução",
    base, [
      { name: "targetMinutes", label: "Prazo em minutos corridos", options: { type: "number", min: 1, value: latest?.targetMinutes } },
      { name: "reason", label: "Justificativa" },
    ], "A meta vale para chamados abertos a partir desta revisão. A contagem inclui fins de semana.", { version: latest?.version ?? 0 })));
  const form = element("form", undefined, "filter");
  const submit = element("button", "Consultar políticas", "secondary");
  submit.type = "submit";
  form.append(field("status", "Situação da política", { optional: true, choices: [
    ["", "Todas"], ["CURRENT", "Vigente"], ["HISTORICAL", "Históricas"],
  ] }), submit);
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const download = element("a", "Baixar políticas de atendimento em JSON", "secondary");
  function show({ policies, truncated }, query = "") {
    output.replaceChildren(policies.length
      ? makeTable(["Versão", "Prazo em minutos", "Registrada em", "Justificativa"], policies.map(policy => [
        policy.version, policy.targetMinutes, activityDate(policy.createdAt), policy.reason,
      ]))
      : element("p", "Nenhuma política de atendimento neste recorte."));
    if (truncated) output.append(element("p", "Exibindo as revisões mais recentes."));
    download.href = `${base}/export${query}`;
  }
  const notice = element("p");
  notice.setAttribute("role", "status");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const status = new FormData(form).get("status");
    const query = status ? `?${new URLSearchParams({ status })}` : "";
    submit.disabled = true;
    try {
      show(await api(base + query), query);
      notice.textContent = "";
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  show(registry);
  section.append(header, form, notice, output, download);
  return section;
}

export function renderCustomerPortalGrant(grant, { element, button, openOperationalForm, activityDate }) {
  const section = element("section", undefined, "accounting-section");
  const header = element("div", undefined, "panel-head");
  header.append(element("h3", "Acesso ao portal de demonstração"));
  const base = "/api/crm/customer-portal/grant";
  const version = grant?.version ?? 0;
  const reason = { name: "reason", label: "Justificativa" };
  header.append(button(grant?.active ? "Alterar cliente" : "Vincular cliente", () => openOperationalForm("Vincular perfil de demonstração",
    base, [{ name: "partnerId", customer: true }, reason], "O perfil da filial poderá consultar pedidos e chamados deste cliente.", { version })));
  if (grant?.active) header.append(button("Revogar acesso", () => openOperationalForm("Revogar acesso ao portal", base,
    [reason], "O perfil de demonstração perderá acesso aos dados deste cliente.", { version, partnerId: null })));
  section.append(header, element("p", grant?.active ? `${grant.partnerName} · versão ${grant.version}` : "Nenhum cliente vinculado ao perfil da filial."));
  if (grant?.changedAt) section.append(element("p", `${activityDate(grant.changedAt)} · ${grant.reason}`));
  return section;
}

export function renderCustomerPortal(container, data, options, cursors = {}) {
  const { api, element, makeTable, activityDate, accountingMoney, purchaseNumber, statusText } = options;
  const header = element("h2", data.customer?.name ?? "Portal do cliente");
  if (!data.customer) {
    container.replaceChildren(header, element("p", "O perfil de demonstração ainda não tem acesso a um cliente ativo nesta filial."));
    return;
  }
  const labels = { OPEN: "Aberto", IN_PROGRESS: "Em atendimento", RESOLVED: "Resolvido", CLOSED: "Encerrado" };
  const notice = element("p");
  notice.setAttribute("role", "status");
  const pageButtons = [];
  let loadingPage = false;
  async function loadPage(selection) {
    if (loadingPage) return;
    loadingPage = true;
    pageButtons.forEach(control => { control.disabled = true; });
    notice.textContent = "Consultando o portal…";
    try {
      const page = await api(`/api/customer-portal?${new URLSearchParams(selection)}`);
      if (container.firstElementChild !== header) return;
      renderCustomerPortal(container, page, options, selection);
      container.firstElementChild.tabIndex = -1;
      container.firstElementChild.focus();
    } catch (error) {
      notice.textContent = error.message;
      const reset = element("button", "Voltar ao início do portal", "secondary");
      reset.type = "button";
      reset.addEventListener("click", () => void loadPage({}));
      notice.append(" ", reset);
    } finally {
      loadingPage = false;
      pageButtons.forEach(control => { control.disabled = false; });
    }
  }
  function navigation(cursorName, nextCursor, subject) {
    const controls = element("div", undefined, "filter");
    function add(label, cursor) {
      const control = element("button", label, "secondary");
      control.type = "button";
      control.addEventListener("click", () => {
        const selection = { ...cursors };
        if (cursor) selection[cursorName] = cursor;
        else delete selection[cursorName];
        void loadPage(selection);
      });
      controls.append(control);
      pageButtons.push(control);
    }
    if (cursors[cursorName]) add(`Primeira página de ${subject}`);
    if (nextCursor) add(`Mais ${subject}`, nextCursor);
    return controls;
  }
  function shipmentDetails(orderId) {
    const details = element("details");
    const output = element("div");
    output.setAttribute("aria-live", "polite");
    details.append(element("summary", "Consultar expedição"), output);
    let loading = false;
    details.addEventListener("toggle", async () => {
      if (!details.open || loading) return;
      loading = true;
      output.textContent = "Consultando expedição…";
      try {
        const { order } = await api(`/api/customer-portal/orders/${encodeURIComponent(orderId)}`);
        output.replaceChildren(element("p", order.lastShipmentAt
          ? `Última expedição registrada em ${activityDate(order.lastShipmentAt)}.`
          : "Nenhuma expedição registrada."),
        order.items.length ? makeTable(["SKU", "Pedido", "Expedido", "A expedir"],
          order.items.map(row => [row.sku, row.orderedQuantity, row.shippedQuantity, row.pendingQuantity]))
          : element("p", "Nenhum item disponível para este pedido."));
      } catch (error) { output.textContent = error.message; }
      finally { loading = false; }
    });
    return details;
  }
  container.replaceChildren(header, element("h3", "Pedidos"),
    data.orders.length ? makeTable(["Pedido", "Situação", "Valor", "Atualizado em", "Expedição"], data.orders.map(order => [
      purchaseNumber(order), statusText(order.status), accountingMoney(order.totalMinor, order.currency), activityDate(order.updatedAt), shipmentDetails(order.id),
    ])) : element("p", "Nenhum pedido disponível."), navigation("ordersCursor", data.nextOrdersCursor, "pedidos"),
    element("h3", "Chamados"),
    data.tickets.length ? makeTable(["Assunto", "Pedido", "Situação", "Atualizado em", "Prazo de resolução"], data.tickets.map(ticket => [
      ticket.subject, ticket.salesOrderId ? purchaseNumber({ id: ticket.salesOrderId }) : "—", labels[ticket.status],
      activityDate(ticket.updatedAt), ticket.dueAt ? activityDate(ticket.dueAt) : "—",
    ])) : element("p", "Nenhum chamado disponível."), navigation("ticketsCursor", data.nextTicketsCursor, "chamados"), notice);
}
