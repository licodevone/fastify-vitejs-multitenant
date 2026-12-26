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
    field('carrierId', 'UUID da transportadora', { optional: true, maxLength: 36 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  function shipmentEvidence(load) {
    const details = element('details');
    const evidence = element('div');
    evidence.setAttribute('aria-live', 'polite');
    const url = `${path}/${encodeURIComponent(load.id)}`;
    let loading = false;
    details.append(element('summary', 'Conferir embarques'), evidence);
    details.addEventListener('toggle', async () => {
      if (!details.open || loading) return;
      loading = true;
      evidence.textContent = 'Consultando embarques da carga…';
      try {
        const { asOf, timeZone, shipments } = await api(url);
        const download = element('a', 'Baixar prazos dos embarques em JSON', 'secondary');
        download.href = `${url}?download=1`;
        evidence.replaceChildren(element('p', `Data local ${asOf} · ${timeZone}`),
          shipments.length ? makeTable(['Expedição', 'Venda', 'Situação', 'Prazo prometido', 'Despacho local', 'Entrega local', 'Cumprimento'],
            shipments.map(row => [row.shipmentId, row.saleId, shipmentLabels[row.status], row.promisedDeliveryOn ?? '—',
              row.dispatchedOn ?? '—', row.deliveredOn ?? '—', shipmentDeadlineLabels[row.deadlineStatus]]))
            : element('p', 'Nenhum vínculo de embarque ativo nesta carga.'), download);
      } catch (error) { evidence.textContent = error.message; }
      finally { loading = false; }
    });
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
        deadlineLabels[row.deadlineStatus], row.pendingShipments, row.pendingWithoutPromise, shipmentEvidence(row)]);
      output.replaceChildren(element('p', `Data local ${asOf} · ${timeZone} · Prazos até ${through}`),
        rows.length ? makeTable(['Carga', 'Transportadora', 'Situação', 'Menor prazo pendente', 'Prazo',
          'Embarques pendentes', 'Pendentes sem prazo', 'Embarques'], rows) : element('p', 'Nenhuma carga no recorte.'));
      if (summary.length) output.prepend(makeTable(['Prazo no recorte', 'Cargas', 'Embarques pendentes', 'Embarques sem prazo'],
        summary.map(row => [deadlineLabels[row.deadlineStatus], row.loadCount, row.pendingShipments, row.pendingWithoutPromise])));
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
