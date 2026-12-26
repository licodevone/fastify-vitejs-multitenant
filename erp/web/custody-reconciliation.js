export function renderCustodyReconciliation({ api, element, field, makeTable }) {
  const path = '/api/stock/transferred-lots/reconciliation';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir custódia', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = {
    RECEIPT_MISMATCH: 'Comprovante divergente', RECEIPT_OVERDRAWN: 'Baixas acima do comprovante',
    ALLOCATION_MISMATCH: 'Alocação divergente', MOVEMENT_MISMATCH: 'Movimento físico divergente',
    CUSTODY_BALANCE_MISMATCH: 'Saldo em custódia divergente', INSUFFICIENT_PHYSICAL: 'Físico livre abaixo do total protegido',
  };
  form.append(field('sku', 'SKU', { optional: true, maxLength: 80 }),
    field('status', 'Resultado da conferência', { optional: true, choices: [['', 'Todos'], ['MATCHED', 'Conferido'], ['DIVERGENT', 'Com divergências']] }),
    field('issue', 'Tipo de divergência', { optional: true, choices: [['', 'Todos'], ...Object.entries(labels)] }), submit);
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Conferindo custódia…';
    const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    const query = params.size ? `?${params}` : '';
    try {
      const { rows, truncated } = await api(path + query);
      output.replaceChildren(rows.length ? makeTable(['SKU', 'Recebido em custódia', 'Liberado', 'Baixa líquida', 'Estornado', 'Saldo em custódia',
        'Físico', 'Reservado', 'Proteção total do SKU', 'Conferência', 'Evidência'], rows.map(row => {
        const evidence = element('a', `Baixar conferência de ${row.sku} em JSON`);
        evidence.href = `${path}/export?${new URLSearchParams({ sku: row.sku })}`;
        return [row.sku, row.receivedQuantity, row.releasedQuantity, row.issuedQuantity, row.reversedQuantity,
          row.protectedQuantity, row.physicalQuantity, row.reservedQuantity, row.totalProtectedQuantity,
          row.issues.map(issue => labels[issue]).join(' · ') || 'Conferido', evidence];
      }))
        : element('p', 'Nenhum registro de custódia no recorte.'));
      if (truncated) output.append(element('p', 'Refine os filtros para consultar outros registros.'));
      const download = element('a', 'Baixar conciliação em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'conciliacao-lotes-custodia.json';
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Conciliação de lotes em custódia'), form, output);
  return panel;
}
