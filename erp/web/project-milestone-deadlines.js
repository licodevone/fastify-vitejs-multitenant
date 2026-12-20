export function renderProjectMilestoneDeadlines({ api, element, field, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar marcos', 'secondary');
  submit.type = 'submit';
  const statuses = { OVERDUE: 'Prazo vencido', DUE_TODAY: 'Prazo de hoje', UPCOMING: 'Prazo futuro' };
  const decisions = { PENDING: 'Em análise', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  filters.append(field('days', 'Dias à frente', { type: 'number', value: 30, min: 1, max: 180 }),
    field('status', 'Prazo', { choices: [['ALL', 'Todos'], ...Object.entries(statuses)] }), submit);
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
      const { asOf, through, timeZone, milestones, truncated } = await api(`/api/projects/milestone-deadlines?${params}`);
      const rows = milestones.map(row => {
        const { pending, approved, rejected } = row.measurementCounts;
        const evidence = element('div');
        if (row.latestEvidence) evidence.append(evidenceDetail('Última medição', row.latestEvidence));
        if (row.latestApprovedEvidence && row.latestApprovedEvidence.id !== row.latestEvidence?.id) {
          evidence.append(evidenceDetail('Última aprovação', row.latestApprovedEvidence));
        }
        return [row.projectName, row.name, row.dueOn, statuses[row.deadlineStatus], pending, approved, rejected,
          evidence.childElementCount ? evidence : 'Sem medições'];
      });
      result.replaceChildren(element('p', `Data local ${asOf} · ${timeZone} · Prazos até ${through}`),
        rows.length ? makeTable(['Projeto', 'Marco', 'Data limite', 'Prazo', 'Em análise', 'Aprovadas', 'Rejeitadas', 'Evidências'], rows)
          : element('p', 'Nenhum marco no recorte.'));
      if (truncated) result.append(element('p', `Exibindo os primeiros ${rows.length} marcos por data. Use o filtro de prazo para refinar a consulta.`));
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Prazos dos marcos do portfólio'),
    element('p', 'O prazo é calculado pela data local da filial. As aprovações se aplicam às medições registradas.'), filters, result);
  return section;
}
