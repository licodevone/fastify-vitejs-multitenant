export function renderProjectMilestoneDeadlines({ api, element, field, makeTable, activityDate, projects }) {
  const section = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar marcos', 'secondary');
  submit.type = 'submit';
  const statuses = { OVERDUE: 'Prazo vencido', DUE_TODAY: 'Prazo de hoje', UPCOMING: 'Prazo futuro' };
  const acceptanceStatuses = { OPEN: 'Sem aceite', PENDING: 'Em análise', APPROVED: 'Aceito' };
  const decisions = { PENDING: 'Em análise', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const projectChoices = projects.map(project => [project.id, project.name]);
  filters.append(field('projectId', 'Projeto', { optional: true, choices: [['', 'Todos'], ...projectChoices] }),
    field('days', 'Dias à frente', { type: 'number', value: 30, min: 1, max: 180 }),
    field('status', 'Prazo', { choices: [['ALL', 'Todos'], ...Object.entries(statuses)] }),
    field('acceptance', 'Aceite', { choices: [['ALL', 'Todos'], ...Object.entries(acceptanceStatuses)] }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  let loaded = false;

  function evidenceDetail(title, evidence) {
    const detail = element('details');
    detail.append(element('summary', `${title} · ${evidence.reference}`),
      element('p', `${decisions[evidence.status]} · Medição de ${evidence.measuredOn} · Evidência ${evidence.evidenceReference}`));
    if (evidence.reviewedAt) detail.append(element('p',
      `Revisão por ${evidence.reviewedBy} em ${activityDate(evidence.reviewedAt)} · ${evidence.reviewReason}`));
    return detail;
  }

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = 'Consultando prazos…';
    try {
      const params = new URLSearchParams(new FormData(filters));
      if (!params.get('projectId')) params.delete('projectId');
      const { asOf, through, timeZone, milestones, projectSummary, truncated } = await api(`/api/projects/milestone-deadlines?${params}`);
      const rows = milestones.map(row => {
        const { pending, approved, rejected } = row.measurementCounts;
        const evidence = element('div');
        if (row.latestEvidence) evidence.append(evidenceDetail('Última medição', row.latestEvidence));
        if (row.latestApprovedEvidence && row.latestApprovedEvidence.id !== row.latestEvidence?.id) {
          evidence.append(evidenceDetail('Última aprovação', row.latestApprovedEvidence));
        }
        const acceptance = [acceptanceStatuses[row.acceptanceStatus], row.acceptedAt ? activityDate(row.acceptedAt) : null].filter(Boolean).join(' · ');
        return [row.projectName, row.name, row.dueOn, statuses[row.deadlineStatus], acceptance, pending, approved, rejected,
          evidence.childElementCount ? evidence : 'Sem medições'];
      });
      result.replaceChildren(element('p', `Data local ${asOf} · ${timeZone} · Prazos até ${through}`));
      if (projectSummary.length) {
        result.append(element('h3', 'Resumo de marcos por projeto'),
          makeTable(['Projeto', 'Sem solicitação de aceite', 'Aguardando aceite', 'Aceitos', 'Pendentes vencidos',
            'Pendentes com prazo hoje', 'Pendentes com prazo futuro'], projectSummary.map(project => [
            project.projectName, project.open, project.awaitingAcceptance, project.accepted, project.overdue,
            project.dueToday, project.upcoming,
          ])));
      }
      result.append(rows.length ? makeTable(['Projeto', 'Marco', 'Data limite', 'Prazo', 'Aceite', 'Medições em análise', 'Aprovadas', 'Rejeitadas', 'Evidências'], rows)
        : element('p', 'Nenhum marco no recorte.'));
      if (truncated) result.append(element('p', `Exibindo os primeiros ${rows.length} marcos por data. Use os filtros para refinar a consulta.`));
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Prazos dos marcos do portfólio'),
    element('p', 'O prazo segue a data local da filial. O aceite formal e as decisões sobre as medições aparecem em colunas próprias.'), filters, result);
  return section;
}
