const labels = { UNVERIFIED: 'Sem conferência', TRACKED: 'Conferido' };
const path = '/api/stock/production-lots/queue';

export function renderProductionLotStockQueue({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar lotes', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 80 }),
    field('lotCode', 'Código exato do lote', { optional: true, maxLength: 80 }),
    field('productionOrderId', 'UUID da ordem de produção', { optional: true, maxLength: 36 }),
    field('status', 'Situação da conferência', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('reversalStatus', 'Estorno da produção', { optional: true, choices: [['', 'Todos'], ['REVERSED', 'Estornados'],
      ['NOT_REVERSED', 'Sem estorno']] }), submit);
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
      const query = params.size ? `?${params}` : '';
      const { lots, truncated } = await api(`${path}${query}`);
      output.replaceChildren(lots.length ? makeTable([
        'SKU', 'Lote', 'Quantidade produzida', 'Conferência', 'Saldo atribuído', 'Reservado', 'Estorno da produção',
      ], lots.map(row => {
        const lot = element('details');
        lot.append(element('summary', row.lotCode), element('p', `Ordem de produção ${row.productionOrderId}`));
        return [row.sku, lot, row.producedQuantity, labels[row.status], row.quantity ?? '—', row.lotReserved ?? '—',
          row.outputReversal ? 'Estornado' : '—'];
      }))
        : element('p', 'Nenhum lote no recorte consultado.'));
      if (truncated) output.append(element('p', 'Exibindo os primeiros 100 lotes. Use os filtros para refinar a consulta.'));
      const download = element('a', 'Baixar este recorte em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      output.append(download);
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
