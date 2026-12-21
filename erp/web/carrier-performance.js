function meanTransit(total, delivered) {
  const count = BigInt(delivered);
  if (!count) return '—';
  const seconds = (BigInt(total) / count + 500000n) / 1000000n;
  const hours = seconds / 3600n;
  const minutes = seconds % 3600n / 60n;
  return `${hours} h ${minutes} min ${seconds % 60n} s`;
}

const path = '/api/transport/carrier-performance';

export function renderCarrierPerformance({ api, element, field, makeTable }) {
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
    const params = new URLSearchParams();
    for (const [name, value] of new FormData(form)) if (value) params.set(name, value);
    try {
      const { from, to, timeZone, carriers, truncated } = await api(`${path}?${params}`);
      output.replaceChildren(element('p', `Despachos de ${from} a ${to} · ${timeZone}`), carriers.length
        ? makeTable(['Transportadora', 'Despachos', 'Entregas até o corte', 'Em trânsito', 'Sem prazo', 'Entregues no prazo',
          'Entregues em atraso', 'Em trânsito no prazo', 'Em trânsito em atraso', 'Tempo médio de entrega'],
          carriers.map(row => [row.carrierName, row.dispatched, row.delivered, row.inProgress, row.withoutPromise,
            row.onTimeDelivered, row.lateDelivered, row.pendingWithinPromise, row.pendingLate,
            meanTransit(row.totalTransitMicroseconds, row.delivered)]))
        : element('p', 'Nenhum despacho registrado no período.'));
      if (truncated) output.append(element('p', 'Exibindo as primeiras 100 transportadoras por nome.'));
      const download = element('a', 'Baixar desempenho em JSON', 'secondary');
      download.href = `${path}/export?${new URLSearchParams({ from, to })}`;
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
