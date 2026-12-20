const states = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
const basisLabels = { CURRENT: 'Quantidade vigente', STALE: 'Quantidade alterada', DIVERGENT: 'Movimento divergente' };
const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
const number = new Intl.NumberFormat('pt-BR');
const pathFor = orderId => `/api/maintenance/orders/${encodeURIComponent(orderId)}/part-cost-basis`;

function renderEntries(entries, { actor, element, button, makeTable, openOperationalForm, activityDate }) {
  if (!entries.length) return element('p', 'Nenhuma base de custo registrada neste recorte.');
  return makeTable(['Ordem', 'SKU', 'Quantidade apurada', 'Moeda', 'Custo unitário', 'Custo total', 'Evidência', 'Revisão', 'Vigência', 'Ações'], entries.map(row => {
    const actions = element('div', undefined, 'filter');
    if (actor.role === 'controller' && row.status === 'PENDING' && row.createdBy !== actor.id) {
      const decisions = row.basisStatus && row.basisStatus !== 'CURRENT' ? [['reject', 'Rejeitar']]
        : [['approve', 'Aprovar'], ['reject', 'Rejeitar']];
      for (const [decision, label] of decisions) actions.append(button(label, () => openOperationalForm(
        `${label} base de custo`, `${pathFor(row.orderId)}/${encodeURIComponent(row.id)}/review`, [reason], '', { decision })));
    }
    const evidence = element('details');
    evidence.append(element('summary', row.evidenceReference), element('p', `${row.createdBy} · ${activityDate(row.createdAt)} · ${row.reason}`));
    if (row.reviewedAt) evidence.append(element('p', `${row.reviewedBy} · ${activityDate(row.reviewedAt)} · ${row.reviewReason}`));
    return [row.orderId.slice(0, 8).toUpperCase(), row.sku, number.format(BigInt(row.netQuantity)), row.currency,
      number.format(BigInt(row.unitCostMinor)), number.format(BigInt(row.costMinor)), evidence,
      states[row.status], basisLabels[row.basisStatus] ?? '—', actions];
  }));
}

function renderPanel(order, options) {
  const { api, actor, element, button, openOperationalForm } = options;
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', order ? 'Base interna de custo de peças' : 'Bases de custo de peças pendentes'), output);
  let loading = false;

  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    output.textContent = 'Consultando bases de custo…';
    try {
      const path = order ? pathFor(order.id) : '/api/maintenance/part-cost-basis';
      const { entries, truncated, eligibleRows = [] } = await api(path);
      output.replaceChildren();
      if (actor.role === 'maintenance_planner' && eligibleRows.length) output.append(button('Propor base de custo', () => openOperationalForm(
        'Propor base de custo de peças', path, [
          { name: 'sku', label: 'SKU e quantidade líquida', options: { choices: eligibleRows.map(row => [row.sku, `${row.sku} · ${row.netQuantity}`]) } },
          { name: 'currency', label: 'Código da moeda', options: { value: 'BRL', maxLength: 3 } },
          { name: 'unitCostMinor', label: 'Custo unitário em unidades monetárias mínimas', options: { inputMode: 'numeric', maxLength: 26 } },
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reason,
        ], 'A proposta congela a quantidade líquida conciliada da ordem concluída.')));
      output.append(renderEntries(entries, options));
      if (entries.length) output.append(element('p', 'Os valores estão em unidades monetárias mínimas e servem à apuração interna.'));
      if (truncated) output.append(element('p', 'A consulta exibe até 100 registros.'));
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}

export const renderMaintenancePartCostBasis = (order, options) => renderPanel(order, options);
export const renderMaintenancePartCostBasisQueue = options => renderPanel(null, options);
