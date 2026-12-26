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
  panel.append(element('summary', 'Cobertura de endereços padrão'), form, output,
    renderStockCountLocationReview({ api, element, field, makeTable }));
  return panel;
}

function renderStockCountLocationReview({ api, element, field, makeTable }) {
  const path = '/api/stock/locations/count-review';
  const statuses = { UNCHANGED: 'Mantido', CHANGED: 'Revisão mudou', ASSIGNED_AFTER_OPENING: 'Atribuído após a abertura',
    UNASSIGNED: 'Sem endereço padrão' };
  const results = { UNCOUNTED: 'Ainda não contada', MATCH: 'Sem diferença', SHORTAGE: 'Falta', SURPLUS: 'Sobra' };
  const panel = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar contagens', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 120 }),
    field('openingLocationCode', 'Código do endereço na abertura', { optional: true, maxLength: 80 }),
    field('currentLocationCode', 'Código do endereço atual', { optional: true, maxLength: 80 }),
    field('status', 'Situação do endereço', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }),
    field('countResult', 'Resultado da contagem', { optional: true, choices: [['', 'Todos'], ...Object.entries(results)] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  const address = location => location ? `${location.locationCode} · ${location.zone} · revisão ${location.revision}` : '—';
  async function load(params = new URLSearchParams([...new FormData(form)]
    .map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Conferindo endereços das contagens…';
    try {
      const { summary, counts, nextCursor } = await api(params.size ? `${path}?${params}` : path);
      output.replaceChildren();
      if (summary.length) output.append(makeTable(['Situação do endereço', 'Contagens no recorte'],
        summary.map(row => [statuses[row.status], row.count])));
      output.append(counts.length ? makeTable(['Contagem', 'SKU', 'Etapa', 'Endereço na abertura', 'Endereço atual',
        'Conferência do endereço', 'Saldo na abertura', 'Quantidade contada', 'Diferença', 'Resultado da contagem'],
        counts.map(row => [row.countId, row.sku, row.countStatus === 'OPEN' ? 'Aberta' : 'Em revisão',
          address(row.openingAddress), address(row.currentAddress), statuses[row.status], row.expectedOnHand,
          row.countedQuantity ?? '—', row.varianceQuantity ?? '—', results[row.countResult]]))
        : element('p', 'Nenhuma contagem ativa neste recorte.'));
      const controls = element('div', undefined, 'filter');
      if (params.has('afterSku')) {
        const first = element('button', 'Primeira página', 'secondary');
        first.type = 'button';
        first.addEventListener('click', () => {
          const next = new URLSearchParams(params);
          next.delete('afterSku');
          void load(next);
        });
        controls.append(first);
      }
      if (nextCursor) {
        const more = element('button', 'Próximas contagens', 'secondary');
        more.type = 'button';
        more.addEventListener('click', () => {
          const next = new URLSearchParams(params);
          next.set('afterSku', nextCursor);
          void load(next);
        });
        controls.append(more);
      }
      const download = element('a', 'Baixar conferência em JSON', 'secondary');
      const query = new URLSearchParams(params);
      query.set('download', '1');
      download.href = `${path}?${query}`;
      controls.append(download);
      output.append(controls);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Conferir endereços de contagens ativas'),
    element('p', 'Os endereços são referências do SKU. As quantidades e diferenças correspondem à contagem da filial.'), form, output);
  return panel;
}
