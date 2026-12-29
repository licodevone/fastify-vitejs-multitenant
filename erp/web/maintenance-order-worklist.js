const worklistPath = '/api/maintenance/orders/worklist';
const priorities = {
  ACTIVE_DOWNTIME: 'Ativo indisponível',
  IN_PROGRESS: 'Em andamento',
  REQUESTED: 'Solicitada',
};
const deadlines = { OVERDUE: 'Vencida', SCHEDULED: 'Com prazo vigente', NO_DEADLINE: 'Sem prazo' };

export function renderMaintenanceOrderWorklist({ api, element, field, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ordens', 'secondary');
  submit.type = 'submit';
  form.append(field('assetCode', 'Código completo do ativo', { optional: true, maxLength: 60 }),
    field('type', 'Tipo', { optional: true, choices: [['', 'Todos'], ['corrective', 'Corretiva'], ['preventive', 'Preventiva']] }),
    field('priority', 'Situação da fila', { optional: true, choices: [['', 'Todas'], ...Object.entries(priorities)] }),
    field('requestedFrom', 'Solicitação inicial (UTC)', { optional: true, type: 'date' }),
    field('requestedTo', 'Solicitação final (UTC)', { optional: true, type: 'date' }),
    field('deadlineStatus', 'Situação do prazo', { optional: true, choices: [['', 'Todas'], ...Object.entries(deadlines)] }),
    field('minOverdueHours', 'Atraso mínimo em horas', { optional: true, type: 'number', min: 0, max: 2147483647 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ordens abertas…';
    try {
      const { workOrders, nextCursor, summary } = await api(`${worklistPath}?${query}`);
      const aging = query.has('minOverdueHours');
      output.replaceChildren();
      if (summary.length) output.append(makeTable(['Situação da fila', 'Ordens no recorte', 'Vencidas', 'Sem prazo', 'Solicitação mais antiga',
        ...(aging ? ['Maior atraso (h)'] : [])],
        summary.map(row => [priorities[row.priority], row.orderCount, row.overdueCount, row.noDeadlineCount,
          activityDate(row.oldestRequestedAt), ...(aging ? [row.maxOverdueHours] : [])])));
      output.append(workOrders.length ? makeTable(['Ativo', 'Serviço', 'Tipo', 'Situação da fila', 'Solicitação', 'Início', 'Prazo cadastrado', 'Prazo',
        ...(aging ? ['Atraso (h)'] : [])],
        workOrders.map(row => [row.assetCode, row.summary, row.type === 'corrective' ? 'Corretiva' : 'Preventiva', priorities[row.priority],
          activityDate(row.requestedAt), row.startedAt ? activityDate(row.startedAt) : '—', row.dueAt ? activityDate(row.dueAt) : '—',
          deadlines[row.deadlineStatus], ...(aging ? [row.overdueHours] : [])]))
        : element('p', 'Nenhuma ordem aberta neste recorte.'));
      const download = element('a', 'Baixar página em JSON', 'secondary');
      download.href = `${worklistPath}/export?${query}`;
      download.download = 'fila-ordens-manutencao.json';
      output.append(download);
      if (nextCursor) {
        const next = element('button', 'Próximas ordens', 'secondary');
        next.type = 'button';
        const nextQuery = new URLSearchParams(query);
        nextQuery.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextQuery));
        output.append(next);
      }
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  function queryForm() {
    return new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void load(queryForm());
  });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(queryForm()); });
  section.append(element('summary', 'Fila de ordens de manutenção abertas'), form, output);
  return section;
}

const downtimePath = '/api/maintenance/downtime';
const downtimeStates = { IN_PROGRESS: 'Em andamento', COMPLETED: 'Concluída', CANCELLED: 'Cancelada' };
const downtimeTimestamp = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'UTC' });

export function renderMaintenanceDowntime({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar indisponibilidade', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial (UTC)', { type: 'date' }), field('to', 'Data final (UTC)', { type: 'date' }),
    field('assetCode', 'Código completo do ativo', { optional: true, maxLength: 60 }),
    field('status', 'Situação na apuração', { optional: true, choices: [['', 'Todas'], ...Object.entries(downtimeStates)] }),
    field('minDurationMinutes', 'Duração mínima no recorte (minutos)', { optional: true, type: 'number', min: 0, max: 5256000 }),
    field('summarizeByAsset', 'Resumo por ativo', { optional: true, choices: [['', 'Ocultar'], ['1', 'Exibir']] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');

  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando intervalos…';
    try {
      const { filters, intervals, total, totalSeconds, assetSummary, nextCursor } = await api(`${downtimePath}?${query}`);
      const captured = new URLSearchParams(query);
      captured.set('observedAt', filters.observedAt);
      const download = element('a', 'Baixar página em JSON', 'secondary');
      const downloadQuery = new URLSearchParams(captured);
      downloadQuery.set('download', '1');
      download.href = `${downtimePath}?${downloadQuery}`;
      download.download = 'indisponibilidade-manutencao.json';
      output.replaceChildren(element('p', `${total} intervalo(s) no recorte · ${totalSeconds.replace('.', ',')} s de indisponibilidade ao todo`),
        element('p', `Apurado em ${downtimeTimestamp.format(new Date(filters.observedAt))} UTC`));
      if (assetSummary?.length) output.append(element('h4', 'Indisponibilidade por ativo'),
        makeTable(['Ativo', 'Intervalos', 'Indisponibilidade total (s)'], assetSummary.map(row =>
          [row.assetCode, row.intervalCount, row.totalSeconds.replace('.', ',')])));
      if (intervals.length) output.append(makeTable(['Ativo', 'Ordem', 'Situação na apuração', 'Início no recorte (UTC)', 'Fim no recorte (UTC)', 'Duração (s)'],
        intervals.map(row => [row.assetCode, row.id, downtimeStates[row.status], downtimeTimestamp.format(new Date(row.coveredFrom)),
          downtimeTimestamp.format(new Date(row.coveredTo)), row.durationSeconds.replace('.', ',')])));
      output.append(download);
      if (nextCursor) {
        const next = element('button', 'Próximos intervalos', 'secondary');
        next.type = 'button';
        const nextQuery = new URLSearchParams(captured);
        nextQuery.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextQuery));
        output.append(next);
      }
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(query);
  });
  section.append(element('summary', 'Histórico de indisponibilidade de equipamentos'), form, output);
  return section;
}
