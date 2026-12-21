const labels = { UNVERIFIED: 'Sem conferência', TRACKED: 'Conferido' };

export function renderProductionLotStockQueue({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar lotes', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 80 }),
    field('status', 'Situação da conferência', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando lotes da filial…';
    try {
      const params = new URLSearchParams();
      for (const [name, value] of new FormData(form)) {
        const filter = value.trim();
        if (filter) params.set(name, filter);
      }
      const { lots, truncated } = await api(`/api/stock/production-lots/queue?${params}`);
      output.replaceChildren(lots.length ? makeTable([
        'SKU', 'Lote', 'Quantidade produzida', 'Situação', 'Saldo atribuído', 'Reservado',
      ], lots.map(row => [row.sku, row.lotCode, row.producedQuantity, labels[row.status], row.quantity ?? '—', row.lotReserved ?? '—']))
        : element('p', 'Nenhum lote no recorte consultado.'));
      if (truncated) output.append(element('p', 'Exibindo os primeiros 100 lotes. Use os filtros para refinar a consulta.'));
      loaded = true;
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Fila de conferência de saldos por lote'), form, output);
  return section;
}
