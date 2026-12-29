const deadlineLabels = {
  OVERDUE: 'Em atraso', DUE_TODAY: 'Vence hoje', UPCOMING: 'Próxima', NO_DEADLINE: 'Sem prazo',
};
const loadLabels = { DRAFT: 'Rascunho', RELEASED: 'Liberada' };
const shipmentLabels = { READY: 'Aguardando despacho', DISPATCHED: 'Despachado', DELIVERED: 'Entregue' };
const shipmentDeadlineLabels = { ...deadlineLabels, ON_TIME_DELIVERED: 'Entregue no prazo', LATE_DELIVERED: 'Entregue com atraso' };
const path = '/api/transport/load-deadlines';

export function renderTransportLoadDeadlines({ api, element, field, button, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar cargas', 'secondary');
  submit.type = 'submit';
  filters.append(field('days', 'Dias à frente', { type: 'number', min: 1, max: 180, value: 30 }),
    field('status', 'Prazo', { choices: [['ALL', 'Todos'], ...Object.entries(deadlineLabels)] }),
    field('pendingStage', 'Fase de embarque pendente', { optional: true, choices: [['', 'Todas'],
      ['READY', 'Aguardando despacho'], ['DISPATCHED', 'Em trânsito']] }),
    field('promiseCoverage', 'Prazos dos embarques pendentes', { optional: true, choices: [['', 'Todas as coberturas'],
      ['COMPLETE', 'Todos com prazo'], ['PARTIAL', 'Alguns sem prazo'], ['MISSING', 'Todos sem prazo']] }),
    field('minimumOverdueShipments', 'Mínimo de embarques em atraso', { type: 'number', min: 1, max: 30, optional: true }),
    field('carrierId', 'UUID da transportadora', { optional: true, maxLength: 36 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  function shipmentEvidence(load) {
    const details = element('details');
    const evidence = element('div');
    evidence.setAttribute('aria-live', 'polite');
    const url = `${path}/${encodeURIComponent(load.id)}`;
    const form = element('form', undefined, 'filter');
    const consult = element('button', 'Consultar embarques', 'secondary');
    consult.type = 'submit';
    form.append(field('deadlineStatus', 'Cumprimento do prazo', { choices: [['ALL', 'Todos'], ...Object.entries(shipmentDeadlineLabels)] }),
      field('shipmentStatus', 'Situação do embarque', { optional: true, choices: [['', 'Todas'], ...Object.entries(shipmentLabels)] }),
      field('shipmentId', 'Identificador exato da expedição', { optional: true, maxLength: 120 }), consult);
    let initialized = false;
    async function fetchEvidence(params) {
      if (consult.disabled) return;
      consult.disabled = true;
      evidence.textContent = 'Consultando embarques da carga…';
      try {
        const { asOf, timeZone, shipments, summary, filteredCount, nextAfterPosition } = await api(`${url}?${params}`);
        const download = element('a', 'Baixar prazos dos embarques em JSON', 'secondary');
        const downloadParams = new URLSearchParams(params);
        downloadParams.set('download', '1');
        download.href = `${url}?${downloadParams}`;
        evidence.replaceChildren(element('p', `Data local ${asOf} · ${timeZone}`),
          element('p', `${filteredCount} embarque(s) no recorte.`));
        if (summary.length) evidence.append(makeTable(['Cumprimento na carga', 'Embarques'],
          summary.map(row => [shipmentDeadlineLabels[row.deadlineStatus], row.shipmentCount])));
        evidence.append(
          shipments.length ? makeTable(['Expedição', 'Venda', 'Situação', 'Prazo prometido', 'Despacho local', 'Entrega local', 'Cumprimento',
            'Diferença do prazo (dias)', 'Tempo em trânsito (min)'],
            shipments.map(row => [row.shipmentId, row.saleId, shipmentLabels[row.status], row.promisedDeliveryOn ?? '—',
              row.dispatchedOn ?? '—', row.deliveredOn ?? '—', shipmentDeadlineLabels[row.deadlineStatus], row.promiseVarianceDays ?? '—',
              row.transitMinutes ?? '—']))
            : element('p', 'Nenhum embarque nesta página.'), download);
        const visit = position => {
          const page = new URLSearchParams(params);
          if (position === null) page.delete('afterPosition');
          else page.set('afterPosition', position);
          void fetchEvidence(page);
        };
        if (params.has('afterPosition')) evidence.append(button('Primeira página de embarques', () => visit(null)));
        if (nextAfterPosition !== null) evidence.append(button('Próxima página de embarques', () => visit(nextAfterPosition)));
        initialized = true;
      } catch (error) { evidence.textContent = error.message; }
      finally { consult.disabled = false; }
    }
    const selected = () => {
      const params = new URLSearchParams({ limit: '10', timing: '1' });
      for (const [name, input] of new FormData(form)) {
        const value = input.trim();
        if (value) params.set(name, value);
      }
      return params;
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      void fetchEvidence(selected());
    });
    details.addEventListener('toggle', () => { if (details.open && !initialized) void fetchEvidence(selected()); });
    details.append(element('summary', 'Conferir embarques'), form, evidence);
    return details;
  }

  function selectedFilters() {
    return new URLSearchParams([...new FormData(filters)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
  }

  async function load(params = selectedFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando prazos das cargas…';
    try {
      const { asOf, through, timeZone, loads, summary, nextCursor } = await api(`${path}?${params}`);
      const rows = loads.map(row => [row.reference, row.carrierName, loadLabels[row.loadStatus], row.dueOn ?? '—',
        deadlineLabels[row.deadlineStatus], row.pendingReady, row.pendingDispatched, row.pendingOverdue,
        row.pendingWithoutPromise, shipmentEvidence(row)]);
      output.replaceChildren(element('p', `Data local ${asOf} · ${timeZone} · Prazos até ${through}`),
        rows.length ? makeTable(['Carga', 'Transportadora', 'Situação', 'Menor prazo pendente', 'Prazo',
          'Aguardando despacho', 'Em trânsito', 'Embarques em atraso', 'Pendentes sem prazo', 'Embarques'], rows)
          : element('p', 'Nenhuma carga no recorte.'));
      if (summary.length) output.prepend(makeTable(['Prazo no recorte', 'Cargas', 'Aguardando despacho', 'Em trânsito',
        'Embarques em atraso', 'Embarques sem prazo'],
        summary.map(row => [deadlineLabels[row.deadlineStatus], row.loadCount, row.pendingReady, row.pendingDispatched,
          row.pendingOverdue, row.pendingWithoutPromise])));
      const download = element('a', 'Baixar página de cargas em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'fila-prazos-cargas.json';
      output.append(download);
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (params.has('cursor')) output.append(button('Primeira página', () => visit(null)));
      if (nextCursor) output.append(button('Próxima página', () => visit(nextCursor)));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Prazos das cargas'),
    element('p', 'Cada carga aparece pelo menor prazo entre os embarques que aguardam entrega.'), filters, output);
  return section;
}
