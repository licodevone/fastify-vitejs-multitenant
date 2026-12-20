export function renderMaintenancePartPostingPreview(order, { api, element, makeTable }) {
  const details = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = {
    DIVERGENT: 'Divergência com o estoque', BASIS_STALE: 'Base aprovada desatualizada', NO_NET_CONSUMPTION: 'Sem consumo líquido',
    NO_COST_BASIS: 'Sem base aprovada', ZERO_COST: 'Base com custo zero', MAPPING_REQUIRED: 'Mapeamento contábil pendente',
    MAPPED: 'Contas mapeadas', MAPPING_INVALID: 'Contas do mapeamento indisponíveis',
  };
  const sides = { DEBIT: 'Débito', CREDIT: 'Crédito' };
  const roles = { MAINTENANCE_EXPENSE: 'Despesa de manutenção', INVENTORY_VALUATION: 'Valor do estoque' };
  const periodStatuses = { OPEN: 'Período aberto', CLOSED: 'Período fechado', UNREGISTERED: 'Período sem registro',
    ORDER_NOT_COMPLETED: 'Aguardando a conclusão da ordem', POLICY_MISSING: 'Política contábil da empresa ausente' };
  let loaded = false;
  let loading = false;
  details.append(element('summary', 'Prévia contábil das peças'), output);
  details.addEventListener('toggle', async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando prévia…';
    try {
      const { accountingPeriod, rows } = await api(`/api/maintenance/orders/${encodeURIComponent(order.id)}/part-posting-preview`);
      const heading = accountingPeriod.period
        ? `Competência ${accountingPeriod.period} · Conclusão em ${accountingPeriod.date} · ${accountingPeriod.timeZone} · ${periodStatuses[accountingPeriod.status]}`
        : `Competência pendente · ${periodStatuses[accountingPeriod.status]}`;
      output.replaceChildren(element('p', heading), rows.length ? makeTable(['SKU', 'Consumo', 'Estorno', 'Líquido', 'Base aprovada', 'Situação', 'Partidas indicativas'], rows.map(row => {
        const basis = row.basis ? `${row.basis.evidenceReference} · ${row.basis.netQuantity} un. · ${row.basis.costMinor} ${row.basis.currency} em unidades mínimas` : '—';
        const entries = row.candidateLines.length ? makeTable(['Partida', 'Natureza indicativa', 'Conta', 'Valor em unidades mínimas'],
          row.candidateLines.map(line => [sides[line.side], roles[line.role], line.account ?? '—', `${line.amountMinor} ${row.basis.currency}`])) : '—';
        return [row.sku, row.consumedQuantity, row.reversedQuantity, row.netQuantity, basis, statuses[row.status], entries];
      })) : element('p', 'Nenhum consumo de peça foi registrado nesta ordem.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}
