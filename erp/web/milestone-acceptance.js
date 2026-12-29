export function renderMilestoneAcceptance(project, milestone, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/milestones/${encodeURIComponent(milestone.id)}/acceptances`;
  const details = element('details');
  const overview = element('summary', 'Consultar aceite');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  details.append(overview, output);
  const labels = { OPEN: 'Sem aceite', PENDING: 'Em análise', APPROVED: 'Aceito', REJECTED: 'Rejeitado' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loading = false;
  let loaded = false;

  details.addEventListener('toggle', async () => {
    if (!details.open || loading || loaded) return;
    loading = true;
    output.textContent = 'Consultando aceite…';
    try {
      const { status, requests, eligibleMeasurements, truncated } = await api(`${path}?reviewAction=1`);
      overview.textContent = labels[status];
      output.replaceChildren();
      if (actor.role === 'project_manager' && status === 'OPEN') {
        const fields = [
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reason,
        ];
        if (eligibleMeasurements.length) fields.unshift({ name: 'measurementId', label: 'Medição aprovada do marco', options: {
          optional: true, choices: [['', 'Sem vínculo com medição'], ...eligibleMeasurements.map(item => [item.id, item.reference])],
        } });
        output.append(button('Solicitar aceite', () => openOperationalForm(`Solicitar aceite de ${milestone.name}`, path, fields)));
      }
      const rows = requests.map(request => {
        const evidence = element('details');
        evidence.append(element('summary', request.evidenceReference), element('p', request.reason),
          element('p', `${request.createdBy} · ${activityDate(request.createdAt)}`));
        const review = request.reviewedAt ? element('details') : '—';
        if (request.reviewedAt) review.append(element('summary', `${request.reviewedBy} · ${activityDate(request.reviewedAt)}`),
          element('p', request.reviewReason));
        const actions = element('div', undefined, 'filter');
        const dossier = element('a', 'Baixar dossiê do aceite em JSON', 'secondary');
        const requestPath = `${path}/${encodeURIComponent(request.id)}`;
        dossier.href = `${requestPath}/export?reviewAction=1`;
        actions.append(dossier);
        if (request.reviewAction.allowed) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} aceite`, `${requestPath}/review`, [reason], '', { decision })));
        } else if (request.status === 'PENDING') {
          const message = request.reviewAction.blocker === 'PROJECT_MILESTONE_ACCEPTANCE_SEGREGATION'
            ? 'O aceite exige revisão por outra pessoa.'
            : 'O aceite aguarda revisão da controladoria.';
          actions.append(element('p', message));
        }
        return [labels[request.status], request.measurementReference ?? '—', evidence, review, actions];
      });
      output.append(rows.length ? makeTable(['Situação', 'Medição', 'Evidência', 'Revisão', 'Ações'], rows)
        : element('p', 'Nenhum pedido de aceite registrado.'));
      if (truncated) output.append(element('p', 'Exibindo os pedidos mais recentes.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}
