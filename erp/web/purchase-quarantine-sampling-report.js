export function renderPurchaseQuarantineSamplingReport({ api, element, field, makeTable }) {
  const base = '/api/quality/purchase-quarantine/sampling-report';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar evidências', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { optional: true, maxLength: 120 }),
    field('asOf', 'Pareceres até (UTC)', { optional: true, type: 'date' }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando evidências de amostragem…';
    try {
      const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
      const query = params.size ? `?${params}` : '';
      const { rows, truncated, asOf } = await api(`${base}${query}`);
      output.replaceChildren(rows.length ? makeTable([
        'Fornecedor', 'SKU', 'Retenções avaliadas', 'Unidades examinadas', 'Unidades com defeito', 'Dentro do limite',
        'Fora do limite', 'Aprovadas', 'Rejeitadas', 'Reinspeções revisadas', 'Histórico de amostras fora do limite',
      ], rows.map(row => [row.supplierName ?? 'Fornecedor sem identificação', row.sku, row.reviewedHolds, row.sampleSize,
        row.defectiveCount, row.withinLimitHolds, row.outsideLimitHolds, row.approvedHolds, row.rejectedHolds,
        row.reinspectionCount, row.outsideLimitAttempts])) : element('p', 'Nenhuma amostra revisada para os filtros informados.'));
      if (asOf) output.prepend(element('p', `Evidências revisadas até o fim de ${asOf} (UTC).`));
      if (truncated) output.append(element('p', 'Exibindo até 100 combinações de fornecedor e SKU. Use o filtro de SKU para refinar a consulta.'));
      const download = element('a', 'Baixar evidências de amostragem em JSON', 'secondary');
      download.href = `${base}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Amostragem por fornecedor e SKU'),
    element('p', 'As quantidades e decisões usam a última amostra revisada de cada retenção. As duas últimas colunas mostram tentativas do histórico.'), form, output);
  return panel;
}
