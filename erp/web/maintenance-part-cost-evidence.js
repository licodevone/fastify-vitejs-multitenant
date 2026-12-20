export function renderMaintenancePartCostEvidence(order, { api, element, makeTable }) {
  const section = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const statuses = { DIVERGENT: 'Movimento ou quantidade divergente', NO_COST_BASIS: 'Base de custo pendente',
    NO_NET_CONSUMPTION: 'Sem consumo líquido' };
  let loading = false;
  let loaded = false;
  section.addEventListener('toggle', async () => {
    if (!section.open || loading || loaded) return;
    loading = true;
    result.textContent = 'Consultando consumo e estornos…';
    try {
      const { rows } = await api(`/api/maintenance/orders/${encodeURIComponent(order.id)}/part-cost-evidence`);
      result.replaceChildren(rows.length ? makeTable(['SKU', 'Consumido', 'Estornado', 'Líquido',
        'Divergências de consumo', 'Divergências de estorno', 'Situação'], rows.map(row => [row.sku, row.consumedQuantity,
        row.reversedQuantity, row.netQuantity, row.consumptionMismatches, row.reversalMismatches, statuses[row.status]]))
        : element('p', 'Nenhuma peça consumida nesta ordem.'));
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  section.append(element('summary', 'Conferência para custeio de peças'), result);
  return section;
}
