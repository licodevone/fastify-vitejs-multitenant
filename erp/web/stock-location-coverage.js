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

  function readFilters() {
    return new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  }

  async function load(query = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando posições da filial…';
    try {
      const path = '/api/stock/locations/coverage';
      const filters = query.size ? `?${query}` : '';
      const { positions, summary, nextCursor } = await api(path + filters);
      output.replaceChildren(element('p', `Das ${summary.total} posições no recorte de SKU e zona, ${summary.assigned} têm endereço padrão e ${summary.unassigned} estão sem endereço padrão.`),
        positions.length ? makeTable(['SKU', 'Saldo na filial', 'Reservado na filial', 'Situação', 'Endereço padrão', 'Zona', 'Revisão'],
          positions.map(row => [row.sku, row.onHand, row.reserved, statusLabels[row.addressStatus],
            row.locationCode ? `${row.locationCode} · ${row.locationName}` : '—', row.zone ?? '—', row.revision ?? '—']))
          : element('p', 'Nenhuma posição atende aos filtros.'));
      const navigation = element('div', undefined, 'filter');
      if (query.has('afterSku')) {
        const first = element('button', 'Primeira página', 'secondary');
        first.type = 'button';
        const firstQuery = new URLSearchParams(query);
        firstQuery.delete('afterSku');
        first.addEventListener('click', () => void load(firstQuery));
        navigation.append(first);
      }
      if (nextCursor !== undefined) {
        const next = element('button', 'Próximas posições', 'secondary');
        next.type = 'button';
        const nextQuery = new URLSearchParams(query);
        nextQuery.set('afterSku', nextCursor);
        next.addEventListener('click', () => void load(nextQuery));
        navigation.append(next);
      }
      const download = element('a', 'Baixar página da cobertura em JSON', 'secondary');
      download.href = `${path}/export${filters}`;
      download.download = 'cobertura-enderecos-estoque.json';
      navigation.append(download);
      output.append(navigation);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Cobertura de endereços padrão'), form, output);
  return panel;
}
