const summaryPath = '/api/quality/supplier-corrective-actions/summary';

export function renderSupplierCorrectiveActionSummary({ api, element, field, makeTable }) {
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ações', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 120 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ações corretivas…';
    try {
      const sku = new FormData(form).get('sku').trim();
      const query = sku ? `?${new URLSearchParams({ sku })}` : '';
      const { businessDate, rows, truncated } = await api(`${summaryPath}${query}`);
      output.replaceChildren(element('p', `Data operacional da filial ${businessDate}.`));
      const download = element('a', 'Baixar resumo em CSV', 'secondary');
      download.href = `${summaryPath}/export${query}`;
      download.download = 'acoes-corretivas-por-fornecedor.csv';
      output.append(download);
      if (rows.length) {
        output.append(makeTable([
          'Fornecedor no pedido', 'SKU', 'Retenções com rejeição', 'Reincidências', 'Amostras rejeitadas', 'Amostras sem ação',
          'Ações abertas', 'Vencidas', 'Vencem hoje', 'Sem prazo', 'Fechadas', 'Prazo mais antigo em aberto',
        ], rows.map(row => [row.supplierName ?? 'Fornecedor sem identificação', row.sku, row.rejectedHolds, row.repeatRejections,
          row.rejectedSamples, row.samplesWithoutAction, row.openActions, row.overdueActions, row.dueTodayActions,
          row.noDeadlineActions, row.closedActions, row.nextDueOn ?? '—'])));
      } else {
        output.append(element('p', 'Nenhuma amostra rejeitada para os filtros informados.'));
      }
      if (truncated) output.append(element('p', 'Exibindo até 100 combinações de fornecedor e SKU. Use o filtro de SKU para refinar a consulta.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Ações corretivas por fornecedor e SKU'),
    element('p', 'Cada retenção adicional com amostra rejeitada conta como uma reincidência no mesmo fornecedor e SKU.'), form, output);
  return panel;
}
