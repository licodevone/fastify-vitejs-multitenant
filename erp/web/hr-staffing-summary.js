export function renderHrStaffingSummary({ api, element, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const content = element('div');
  const status = element('p');
  status.setAttribute('role', 'status');
  section.append(element('summary', 'Atribuições vigentes por equipe'), status, content);

  section.addEventListener('toggle', async () => {
    if (!section.open || section.dataset.loading === 'true') return;
    section.dataset.loading = 'true';
    status.textContent = 'Consultando atribuições da filial…';
    try {
      const { asOf, teams, totals } = await api('/api/hr/staffing-summary');
      const metrics = row => [row.positionCount, row.positionsWithAssignment, row.positionsWithoutAssignment, row.assignedCollaborators];
      status.textContent = `Atribuições vigentes em ${asOf}.`;
      content.replaceChildren(teams.length ? makeTable([
        'Equipe', 'Posições cadastradas', 'Com atribuição vigente', 'Sem atribuição vigente', 'Colaboradores atribuídos',
      ], [['Total da filial', ...metrics(totals)], ...teams.map(team => [team.name, ...metrics(team)])])
        : element('p', 'Nenhuma equipe cadastrada nesta filial.'));
    } catch (error) {
      content.replaceChildren(element('p', error.message));
      status.textContent = 'A consulta de atribuições falhou.';
    } finally {
      delete section.dataset.loading;
    }
  });

  return section;
}
