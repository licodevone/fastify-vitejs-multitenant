export function renderHrStaffingSummary({ api, element, field, makeTable }) {
  const path = '/api/hr/staffing-summary';
  const section = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar atribuições', 'secondary');
  submit.type = 'submit';
  filters.hidden = true;
  const content = element('div');
  const status = element('p');
  status.setAttribute('role', 'status');
  section.append(element('summary', 'Atribuições vigentes por equipe'), filters, status, content);

  async function load(teamId) {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = 'Consultando atribuições da filial…';
    try {
      const query = teamId ? `?${new URLSearchParams({ teamId })}` : '';
      const { asOf, teams, totals } = await api(path + query);
      if (!teamId) {
        filters.replaceChildren(field('teamId', 'Equipe', { optional: true,
          choices: [['', 'Todas as equipes'], ...teams.map(team => [team.teamId, team.name])] }), submit);
        filters.hidden = teams.length === 0;
      }
      const metrics = row => [row.positionCount, row.positionsWithAssignment, row.positionsWithoutAssignment, row.assignedCollaborators];
      const rows = teams.map(team => [team.name, ...metrics(team)]);
      if (!teamId && teams.length) rows.unshift(['Total da filial', ...metrics(totals)]);
      status.textContent = `Atribuições vigentes em ${asOf}.`;
      content.replaceChildren(teams.length ? makeTable([
        'Equipe', 'Posições cadastradas', 'Com atribuição vigente', 'Sem atribuição vigente', 'Colaboradores atribuídos',
      ], rows)
        : element('p', teamId ? 'Nenhuma equipe encontrada neste recorte.' : 'Nenhuma equipe cadastrada nesta filial.'));
      const download = element('a', 'Baixar atribuições em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'atribuicoes-por-equipe.json';
      content.append(download);
    } catch (error) {
      content.replaceChildren(element('p', error.message));
      status.textContent = 'A consulta de atribuições falhou.';
    } finally {
      submit.disabled = false;
    }
  }

  filters.addEventListener('submit', event => {
    event.preventDefault();
    void load(new FormData(filters).get('teamId'));
  });
  section.addEventListener('toggle', () => {
    if (section.open) void load(new FormData(filters).get('teamId'));
  });

  return section;
}
