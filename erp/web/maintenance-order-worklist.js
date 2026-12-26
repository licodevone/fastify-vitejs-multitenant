const worklistPath = '/api/maintenance/orders/worklist';
const priorities = {
  ACTIVE_DOWNTIME: 'Ativo indisponível',
  IN_PROGRESS: 'Em andamento',
  REQUESTED: 'Solicitada',
};

export function renderMaintenanceOrderWorklist({ api, element, field, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ordens', 'secondary');
  submit.type = 'submit';
  form.append(field('assetCode', 'Código completo do ativo', { optional: true, maxLength: 60 }),
    field('type', 'Tipo', { optional: true, choices: [['', 'Todos'], ['corrective', 'Corretiva'], ['preventive', 'Preventiva']] }),
    field('priority', 'Situação da fila', { optional: true, choices: [['', 'Todas'], ...Object.entries(priorities)] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ordens abertas…';
    try {
      const { workOrders, nextCursor } = await api(`${worklistPath}?${query}`);
      output.replaceChildren(workOrders.length ? makeTable(['Ativo', 'Serviço', 'Tipo', 'Situação da fila', 'Solicitação', 'Início', 'Prazo cadastrado'],
        workOrders.map(row => [row.assetCode, row.summary, row.type === 'corrective' ? 'Corretiva' : 'Preventiva', priorities[row.priority],
          activityDate(row.requestedAt), row.startedAt ? activityDate(row.startedAt) : '—', row.dueAt ? activityDate(row.dueAt) : '—']))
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
