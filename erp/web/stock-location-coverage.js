const statusLabels = { ASSIGNED: 'Com endereço padrão', UNASSIGNED: 'Sem endereço padrão' };

export function renderStockLocationCoverage({ api, element, field, makeTable }) {
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar posições', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 80 }),
    field('zone', 'Zona exata do endereço', { optional: true, maxLength: 80 }),
    field('status', 'Endereço padrão', { choices: [['', 'Todos'], ...Object.entries(statusLabels)], optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando posições da filial…';
    try {
      const query = new URLSearchParams();
      for (const [key, value] of new FormData(form)) {
        if (value.trim()) query.set(key, value.trim());
      }
      const path = '/api/stock/locations/coverage';
      const filters = query.size ? `?${query}` : '';
      const { positions, summary, truncated } = await api(path + filters);
      output.replaceChildren(element('p', `Das ${summary.total} posições no recorte de SKU e zona, ${summary.assigned} têm endereço padrão e ${summary.unassigned} estão sem endereço padrão.`),
        positions.length ? makeTable(['SKU', 'Saldo na filial', 'Reservado na filial', 'Situação', 'Endereço padrão', 'Zona', 'Revisão'],
          positions.map(row => [row.sku, row.onHand, row.reserved, statusLabels[row.addressStatus],
            row.locationCode ? `${row.locationCode} · ${row.locationName}` : '—', row.zone ?? '—', row.revision ?? '—']))
          : element('p', 'Nenhuma posição atende aos filtros.'));
      if (truncated) output.append(element('p', 'Exibindo até 100 posições. Use os filtros para reduzir o recorte.'));
      const download = element('a', 'Baixar cobertura em JSON', 'secondary');
      download.href = `${path}/export${filters}`;
      download.download = 'cobertura-enderecos-estoque.json';
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Cobertura de endereços padrão'), form, output);
  return panel;
}
