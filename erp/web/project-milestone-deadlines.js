const deadlinesPath = '/api/projects/milestone-deadlines';

export function buildProjectLookup({ api, element, field, projects }) {
  const projectChoices = projects.map(project => [project.id, project.name]);
  const projectField = field('projectId', 'Projeto', { optional: true, choices: [['', 'Todos'], ...projectChoices] });
  const projectSelect = projectField.querySelector('select');
  const searchForm = element('form', undefined, 'filter');
  const searchButton = element('button', 'Buscar projetos', 'secondary');
  const searchMessage = element('p');
  searchMessage.setAttribute('role', 'status');
  searchButton.type = 'submit';
  searchForm.append(field('q', 'Nome ou código do projeto', { type: 'search', optional: true, maxLength: 120 }), searchButton);
  searchForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (searchButton.disabled) return;
    searchButton.disabled = true;
    searchMessage.textContent = 'Buscando projetos…';
    try {
      const query = new URLSearchParams(new FormData(searchForm));
      const { projects: matches, truncated } = await api(`${deadlinesPath}/projects?${query}`);
      const selected = projectSelect.selectedOptions[0];
      const options = [element('option', 'Todos')];
      options[0].value = '';
      if (selected?.value && !matches.some(project => project.id === selected.value)) options.push(selected);
      for (const project of matches) {
        const option = element('option', project.name);
        option.value = project.id;
        options.push(option);
      }
      const selectedId = selected?.value ?? '';
      projectSelect.replaceChildren(...options);
      projectSelect.value = selectedId;
      searchMessage.textContent = truncated ? 'Mais de 100 projetos encontrados. Refine o nome ou informe o código do projeto.'
        : matches.length ? `${matches.length} projeto(s) encontrado(s). Use o filtro Projeto para selecionar.`
          : 'Nenhum projeto encontrado.';
    } catch (error) { searchMessage.textContent = error.message; }
    finally { searchButton.disabled = false; }
  });
  return { searchForm, searchMessage, projectField };
}

export function renderProjectMilestoneDeadlines({ api, element, field, makeTable, activityDate, projects }) {
  const section = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar marcos', 'secondary');
  submit.type = 'submit';
  const statuses = { OVERDUE: 'Prazo vencido', DUE_TODAY: 'Prazo de hoje', UPCOMING: 'Prazo futuro' };
  const acceptanceStatuses = { OPEN: 'Sem aceite', PENDING: 'Em análise', APPROVED: 'Aceito' };
  const acceptanceTimings = { ON_TIME: 'Aceito no prazo', LATE: 'Aceito após o prazo' };
  const decisions = { PENDING: 'Em análise', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const { searchForm, searchMessage, projectField } = buildProjectLookup({ api, element, field, projects });
  filters.append(projectField,
    field('milestoneId', 'UUID do marco', { maxLength: 36, optional: true }),
    field('milestoneName', 'Trecho do nome do marco', { maxLength: 120, optional: true }),
    field('days', 'Dias à frente', { type: 'number', value: 30, min: 1, max: 180 }),
    field('status', 'Prazo', { choices: [['ALL', 'Todos'], ...Object.entries(statuses)] }),
    field('minOverdueDays', 'Mínimo de dias em atraso sem aceite', { type: 'number', min: 1, max: 3652058, optional: true }),
    field('approvedEvidence', 'Medição aprovada', { optional: true,
      choices: [['', 'Todas'], ['WITH_APPROVED', 'Com medição aprovada'], ['WITHOUT_APPROVED', 'Sem medição aprovada']] }),
    field('acceptance', 'Aceite', { choices: [['ALL', 'Todos'], ...Object.entries(acceptanceStatuses)] }),
    field('acceptanceTiming', 'Cumprimento do prazo de aceite', { optional: true,
      choices: [['', 'Qualquer marco'], ['ALL', 'Todos os aceitos'], ...Object.entries(acceptanceTimings)] }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  result.tabIndex = -1;
  let loaded = false;

  function evidenceDetail(title, evidence) {
    const detail = element('details');
    detail.append(element('summary', `${title} · ${evidence.reference}`),
      element('p', `${decisions[evidence.status]} · Medição de ${evidence.measuredOn} · Evidência ${evidence.evidenceReference}`));
    if (evidence.reviewedAt) detail.append(element('p',
      `Revisão por ${evidence.reviewedBy} em ${activityDate(evidence.reviewedAt)} · ${evidence.reviewReason}`));
    return detail;
  }

  function readFilters() {
    const params = new URLSearchParams(new FormData(filters));
    for (const key of ['projectId', 'milestoneId', 'milestoneName', 'approvedEvidence', 'minOverdueDays', 'acceptanceTiming']) {
      const value = params.get(key)?.trim();
      if (value) params.set(key, value);
      else params.delete(key);
    }
    return params;
  }

  function pageButton(label, selection, cursor) {
    const button = element('button', label, 'secondary');
    button.type = 'button';
    button.addEventListener('click', async () => {
      const page = new URLSearchParams(selection);
      if (cursor) page.set('cursor', cursor);
      else page.delete('cursor');
      await load(page);
      result.focus();
    });
    return button;
  }

  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = 'Consultando prazos…';
    try {
      const { asOf, through, timeZone, milestones, projectSummary, nextCursor } = await api(`${deadlinesPath}?${params}`);
      const rows = milestones.map(row => {
        const { pending, approved, rejected } = row.measurementCounts;
        const evidence = element('div');
        if (row.latestEvidence) evidence.append(evidenceDetail('Última medição', row.latestEvidence));
        if (row.latestApprovedEvidence && row.latestApprovedEvidence.id !== row.latestEvidence?.id) {
          evidence.append(evidenceDetail('Última aprovação', row.latestApprovedEvidence));
        }
        const acceptance = [acceptanceTimings[row.acceptanceTiming] ?? acceptanceStatuses[row.acceptanceStatus],
          row.acceptedAt ? activityDate(row.acceptedAt) : null].filter(Boolean).join(' · ');
        const milestone = element('details');
        milestone.append(element('summary', row.name), element('p', `UUID do marco: ${row.id}`));
        return [row.projectName, milestone, row.dueOn, statuses[row.deadlineStatus], acceptance, pending, approved, rejected,
          evidence.childElementCount ? evidence : 'Sem medições'];
      });
      result.replaceChildren(element('p', `Data local ${asOf} · ${timeZone} · Prazos até ${through}`));
      if (projectSummary.length) {
        result.append(element('h3', 'Resumo de marcos por projeto'),
          makeTable(['Projeto', 'Sem solicitação de aceite', 'Aguardando aceite', 'Aceitos', 'Pendentes vencidos',
            'Pendentes com prazo hoje', 'Pendentes com prazo futuro', ...(params.has('minOverdueDays') ? ['Maior atraso (dias)'] : [])], projectSummary.map(project => [
            project.projectName, project.open, project.awaitingAcceptance, project.accepted, project.overdue,
            project.dueToday, project.upcoming, ...(params.has('minOverdueDays') ? [project.maxOverdueDays] : []),
          ])));
      }
      result.append(rows.length ? makeTable(['Projeto', 'Marco', 'Data limite', 'Prazo', 'Aceite', 'Medições em análise', 'Aprovadas', 'Rejeitadas', 'Evidências'], rows)
        : element('p', 'Nenhum marco no recorte.'));
      const controls = element('div', undefined, 'filter');
      if (params.has('cursor')) controls.append(pageButton('Primeira página', params));
      if (nextCursor) controls.append(pageButton('Próxima página', params, nextCursor));
      const download = element('a', 'Baixar esta página de marcos em JSON', 'secondary');
      download.href = `${deadlinesPath}/export?${params}`;
      download.download = 'fila-marcos-projetos.json';
      controls.append(download);
      result.append(controls);
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Prazos dos marcos do portfólio'),
    element('p', 'O prazo segue a data local da filial. O aceite formal e as decisões sobre as medições aparecem em colunas próprias.'),
    searchForm, searchMessage, filters, result);
  return section;
}
