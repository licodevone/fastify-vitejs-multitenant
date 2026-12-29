function meanTransit(total, delivered) {
  const count = BigInt(delivered);
  if (!count) return '—';
  const seconds = (BigInt(total) / count + 500000n) / 1000000n;
  const hours = seconds / 3600n;
  const minutes = seconds % 3600n / 60n;
  return `${hours} h ${minutes} min ${seconds % 60n} s`;
}

const path = '/api/transport/carrier-performance';
const dispatchStatuses = {
  NO_PROMISE: 'Sem prazo registrado',
  ON_TIME_DELIVERED: 'Entregue no prazo',
  LATE_DELIVERED: 'Entregue em atraso',
  PENDING_WITHIN_PROMISE: 'Em trânsito no prazo',
  PENDING_LATE: 'Em trânsito em atraso',
};
const occurrenceTypes = { DELAY: 'Atraso', DAMAGE: 'Avaria', DELIVERY_ATTEMPT: 'Tentativa de entrega', OTHER: 'Outra ocorrência' };

function renderCarrierDispatches(carrier, dates, { api, element, field, makeTable, activityDate }) {
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar despachos', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação no corte', { choices: [['', 'Todas'], ...Object.entries(dispatchStatuses)], optional: true }),
    field('occurrenceType', 'Ocorrência até o corte', { choices: [['', 'Todas'], ['NONE', 'Sem ocorrências'],
      ...Object.entries(occurrenceTypes)], optional: true }),
    field('occurrenceFrom', 'Ocorrência a partir de (UTC)', { type: 'date', optional: true }),
    field('occurrenceTo', 'Ocorrência até (UTC)', { type: 'date', optional: true }),
    field('minDaysFromPromise', 'Dias em relação ao prazo, mínimo', { type: 'number', step: 1, optional: true }),
    field('maxDaysFromPromise', 'Dias em relação ao prazo, máximo', { type: 'number', step: 1, optional: true }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const dispatchPath = `${path}/${encodeURIComponent(carrier.carrierId)}/dispatches`;
  let loaded = false;

  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    result.textContent = 'Consultando despachos…';
    try {
      const { dispatches, nextCursor, statusCounts, filteredCount } = await api(`${dispatchPath}?${params}`);
      result.replaceChildren(makeTable(['Situação no período', 'Despachos'],
        Object.entries(dispatchStatuses).map(([status, label]) => [label, statusCounts[status]])),
      element('p', `${filteredCount} despachos no recorte selecionado.`), dispatches.length
        ? makeTable(['Registro de transporte', 'Venda', 'Expedição', 'Despacho', 'Prazo', 'Entrega até o corte',
          'Dias em relação ao prazo', 'Situação', 'Ocorrências até o corte', 'Última ocorrência até o corte'],
          dispatches.map(row => [row.transportId, row.saleId, row.shipmentId, activityDate(row.dispatchedAt),
            row.promisedDeliveryOn ?? '—', row.deliveredAt ? activityDate(row.deliveredAt) : '—',
            row.daysFromPromise === null ? '—' : row.daysFromPromise > 0 ? `+${row.daysFromPromise}` : String(row.daysFromPromise),
            dispatchStatuses[row.status], row.occurrenceCount, row.latestOccurrence
              ? `${occurrenceTypes[row.latestOccurrence.type]} · ${activityDate(row.latestOccurrence.occurredAt)}` : '—']))
        : element('p', 'Nenhum despacho para esta situação no período.'));
      const download = element('a', 'Baixar despachos em JSON', 'secondary');
      download.href = `${dispatchPath}/export?${params}`;
      result.append(download);
      if (nextCursor) {
        const next = element('button', 'Próximos despachos', 'secondary');
        next.type = 'button';
        const nextParams = new URLSearchParams(params);
        nextParams.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextParams));
        result.append(next);
      }
      loaded = true;
    } catch (error) {
      result.textContent = error.message;
      loaded = false;
    } finally { submit.disabled = false; }
  }

  function loadSelection() {
    const params = new URLSearchParams(dates);
    params.set('occurrenceDetail', '1');
    for (const [name, value] of new FormData(form)) if (value) params.set(name, value);
    void load(params);
  }
  form.addEventListener('submit', event => { event.preventDefault(); loadSelection(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) loadSelection(); });
  details.append(element('summary', 'Despachos'), form, result);
  return details;
}

export function renderCarrierPerformance({ api, element, field, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar desempenho', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Despachos a partir de', { type: 'date', optional: true }),
    field('to', 'Despachos até', { type: 'date', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando desempenho…';
    const params = new URLSearchParams({ deliveryTiming: '1' });
    for (const [name, value] of new FormData(form)) if (value) params.set(name, value);
    try {
      const { from, to, timeZone, carriers, truncated } = await api(`${path}?${params}`);
      output.replaceChildren(element('p', `Despachos de ${from} a ${to} · ${timeZone}`), carriers.length
        ? makeTable(['Transportadora', 'Despachos', 'Entregas até o corte', 'Em trânsito', 'Sem prazo', 'Entregas antecipadas',
          'Entregas no dia prometido', 'Entregues em atraso', 'Maior atraso (dias)', 'Dias de atraso acumulados',
          'Em trânsito no prazo', 'Em trânsito em atraso', 'Tempo médio de entrega', 'Detalhe'],
          carriers.map(row => [row.carrierName, row.dispatched, row.delivered, row.inProgress, row.withoutPromise,
            row.promiseTiming.earlyDelivered, row.promiseTiming.onPromiseDayDelivered, row.lateDelivered,
            row.promiseTiming.maximumLateDays ?? '—', row.promiseTiming.totalLateDays, row.pendingWithinPromise, row.pendingLate,
            meanTransit(row.totalTransitMicroseconds, row.delivered),
            renderCarrierDispatches(row, { from, to }, { api, element, field, makeTable, activityDate })]))
        : element('p', 'Nenhum despacho registrado no período.'));
      if (truncated) output.append(element('p', 'Exibindo as primeiras 100 transportadoras por nome.'));
      const download = element('a', 'Baixar desempenho em JSON', 'secondary');
      download.href = `${path}/export?${new URLSearchParams({ from, to, deliveryTiming: '1' })}`;
      download.download = 'desempenho-transportadoras.json';
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Desempenho das transportadoras'),
    element('p', 'Atrasos são calculados a partir da entrega prometida. O tempo médio usa as entregas registradas até a data de corte.'), form, output);
  return section;
}
