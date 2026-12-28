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

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = 'Consultando atribuições da filial…';
    try {
      const params = new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
      const teamId = params.get('teamId');
      params.set('includePlanned', '1');
      const { asOf, teams, totals, plannedThrough } = await api(`${path}?${params}`);
      if (!teamId) {
        filters.replaceChildren(field('teamId', 'Equipe', { optional: true,
          choices: [['', 'Todas as equipes'], ...teams.map(team => [team.teamId, team.name])] }),
        field('asOf', 'Data de referência (em branco, hoje)', { type: 'date', optional: true, value: params.get('asOf') ?? '' }),
        field('plannedThrough', 'Data final do planejamento', { type: 'date', optional: true, value: params.get('plannedThrough') ?? '' }), submit);
        filters.hidden = false;
      }
      const metrics = row => [row.positionCount, row.positionsWithAssignment, row.positionsWithoutAssignment,
        ...(plannedThrough ? [row.positionsStartingThrough, row.positionsStartingAfter] : [row.positionsWithoutAssignmentWithFuture]),
        row.positionsWithoutAssignmentWithoutFuture, row.assignedCollaborators];
      const rows = teams.map(team => [team.name, ...metrics(team)]);
      if (!teamId && teams.length) rows.unshift(['Total da filial', ...metrics(totals)]);
      status.textContent = `Atribuições vigentes em ${asOf}, na estrutura atual de equipes e posições.`;
      content.replaceChildren(teams.length ? makeTable([
        'Equipe', 'Posições cadastradas', 'Com atribuição vigente', 'Sem atribuição vigente',
        ...(plannedThrough ? [`Primeira atribuição até ${plannedThrough}`, 'Primeira atribuição após o horizonte'] : ['Sem vigência e com atribuição futura']),
        'Sem vigência e sem atribuição futura', 'Colaboradores atribuídos',
      ], rows)
        : element('p', teamId ? 'Nenhuma equipe encontrada neste recorte.' : 'Nenhuma equipe cadastrada nesta filial.'));
      const download = element('a', 'Baixar atribuições em JSON', 'secondary');
      params.set('asOf', asOf);
      download.href = `${path}/export?${params}`;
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
    void load();
  });
  section.addEventListener('toggle', () => {
    if (section.open) void load();
  });

  return section;
}

export function renderHrStaffingMovements({ api, element, field, makeTable }, teams) {
  const path = '/api/hr/staffing-movements';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar movimentações', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial', { type: 'date' }), field('to', 'Data final', { type: 'date' }),
    field('teamId', 'Equipe', { optional: true, choices: [['', 'Todas as equipes'], ...teams.map(team => [team.id, team.name])] }),
    field('monthly', 'Detalhamento', { optional: true, choices: [['', 'Por equipe'], ['1', 'Por equipe e por mês']] }),
    field('transferRoutes', 'Origem e destino das transferências', { optional: true, choices: [['', 'Omitir'], ['1', 'Mostrar']] }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    submit.disabled = true;
    result.textContent = 'Consultando movimentações de lotação…';
    try {
      const report = await api(`${path}?${params}`);
      const counts = row => [row.starts, row.ends, row.transfersIn, row.transfersOut, row.internalTransfers];
      const headers = ['Inícios de lotação', 'Encerramentos', 'Transferências recebidas', 'Transferências enviadas', 'Transferências internas'];
      const download = element('a', 'Baixar movimentações em JSON', 'secondary');
      download.href = `${path}?${params}&download=1`;
      result.replaceChildren(report.teams.length ? makeTable(
        ['Equipe', ...headers],
        [['Total do recorte', ...counts(report.totals)], ...report.teams.map(row => [row.name, ...counts(row)])])
        : element('p', 'Nenhuma movimentação neste período.'));
      if (report.months?.length) result.append(makeTable(['Mês de vigência', ...headers], report.months.map(row => [row.month, ...counts(row)])));
      if (report.routes) result.append(report.routes.length
        ? makeTable(['Equipe de origem', 'Equipe de destino', 'Transferências'],
          report.routes.map(row => [row.originName, row.destinationName, row.count]))
        : element('p', 'Nenhuma transferência no período selecionado.'));
      result.append(download);
    } catch (error) {
      result.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  section.append(element('summary', 'Movimentações de lotação por equipe'),
    element('p', 'A consulta usa as datas de vigência registradas, inclusive movimentações futuras dentro do período.'), form, result);
  return section;
}

export function renderHrStaffingHistory({ api, element, field, makeTable }, teams) {
  const path = '/api/hr/staffing-history';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar histórico', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial', { type: 'date' }), field('to', 'Data final', { type: 'date' }),
    field('teamId', 'Equipe', { optional: true, choices: [['', 'Todas as equipes'], ...teams.map(team => [team.id, team.name])] }), submit);
  const status = element('p');
  status.setAttribute('role', 'status');
  const result = element('div');

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    submit.disabled = true;
    status.textContent = 'Consultando histórico de lotação…';
    result.replaceChildren();
    try {
      const report = await api(`${path}?${params}`);
      const download = element('a', 'Baixar histórico em JSON', 'secondary');
      download.href = `${path}?${params}&download=1`;
      result.append(makeTable(['Data de referência', 'Posições cadastradas', 'Com atribuição', 'Sem atribuição', 'Colaboradores atribuídos'],
        report.months.map(row => [row.asOf, row.positionCount, row.positionsWithAssignment, row.positionsWithoutAssignment, row.assignedCollaborators])), download);
      const selectedTeam = teams.find(team => team.id === report.filters.teamId);
      status.textContent = `${report.months.length} competências · ${selectedTeam?.name ?? 'Total da filial'}`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  section.append(element('summary', 'Histórico mensal de lotação'),
    element('p', 'O histórico usa as atribuições registradas e a estrutura atual. Cada linha mostra o último dia do mês ou a data final da consulta.'), form, status, result);
  return section;
}

export function renderHrStaffingComparison({ api, element, field, makeTable }, teams) {
  const path = '/api/hr/staffing-comparison';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Comparar lotação', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial', { type: 'date' }), field('to', 'Data final', { type: 'date' }),
    field('teamId', 'Equipe', { optional: true, choices: [['', 'Todas as equipes'], ...teams.map(team => [team.id, team.name])] }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    submit.disabled = true;
    result.textContent = 'Comparando a lotação nas duas datas…';
    params.set('compareCollaborators', '1');
    try {
      const { filters, teams: results, totals } = await api(`${path}?${params}`);
      const comparisons = [{ name: 'Total do recorte', ...totals }, ...results];
      const rows = comparisons.map(row => [
        row.name, row.positionCount, row.assignedBefore, row.assignedAfter, row.gainedAssignments,
        row.lostAssignments, row.increasedAssignments, row.decreasedAssignments, row.unchangedCount,
      ]);
      const download = element('a', 'Baixar comparação em JSON', 'secondary');
      download.href = `${path}?${params}&download=1`;
      result.replaceChildren(makeTable(['Equipe', 'Posições cadastradas', `Com atribuição em ${filters.from}`,
        `Com atribuição em ${filters.to}`, 'Passaram a ter atribuição', 'Deixaram de ter atribuição',
        'Aumentaram a lotação', 'Reduziram a lotação', 'Mesma contagem'], rows),
      element('h4', 'Colaboradores com atribuição nas datas comparadas'),
      makeTable(['Equipe', `Somente em ${filters.from}`, `Somente em ${filters.to}`, 'Nas duas datas'],
        comparisons.map(({ name, collaborators }) => [name, collaborators.onlyBefore, collaborators.onlyAfter, collaborators.bothDates])), download);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element('summary', 'Comparar lotação entre datas'),
    element('p', 'Compara a quantidade de atribuições registradas por posição na estrutura atual. Trocas com a mesma contagem aparecem como contagem igual.'), form, result);
  return section;
}
