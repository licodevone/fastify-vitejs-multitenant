const states = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
const basisLabels = { CURRENT: 'Quantidade vigente', STALE: 'Quantidade alterada', DIVERGENT: 'Movimento divergente' };
const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
const number = new Intl.NumberFormat('pt-BR');
const pathFor = orderId => `/api/maintenance/orders/${encodeURIComponent(orderId)}/part-cost-basis`;

function renderEntries(entries, { actor, element, button, makeTable, openOperationalForm, activityDate }, historical) {
  if (!entries.length) return element('p', 'Nenhuma base de custo registrada neste recorte.');
  return makeTable(['Ordem', 'SKU', 'Quantidade apurada', 'Moeda', 'Custo unitário', 'Custo total', 'Evidência', 'Revisão', 'Vigência', 'Ações'], entries.map(row => {
    const actions = element('div', undefined, 'filter');
    if (!historical && actor.role === 'controller' && row.status === 'PENDING' && row.createdBy !== actor.id) {
      const decisions = row.basisStatus && row.basisStatus !== 'CURRENT' ? [['reject', 'Rejeitar']]
        : [['approve', 'Aprovar'], ['reject', 'Rejeitar']];
      for (const [decision, label] of decisions) actions.append(button(label, () => openOperationalForm(
        `${label} base de custo`, `${pathFor(row.orderId)}/${encodeURIComponent(row.id)}/review`, [reason], '', { decision })));
    }
    const evidence = element('details');
    evidence.append(element('summary', row.evidenceReference), element('p', `${row.createdBy} · ${activityDate(row.createdAt)} · ${row.reason}`));
    if (row.reviewedAt) evidence.append(element('p', `${row.reviewedBy} · ${activityDate(row.reviewedAt)} · ${row.reviewReason}`));
    return [row.orderId, row.sku, number.format(BigInt(row.netQuantity)), row.currency,
      number.format(BigInt(row.unitCostMinor)), number.format(BigInt(row.costMinor)), evidence,
      states[row.status], basisLabels[row.basisStatus] ?? '—', actions];
  }));
}

function renderPanel(order, options) {
  const { api, actor, element, button, openOperationalForm } = options;
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', order ? 'Base interna de custo de peças' : 'Fila de bases de custo de peças'));
  const path = order ? pathFor(order.id) : '/api/maintenance/part-cost-basis';
  let loading = false;
  let activeQuery = new URLSearchParams({ status: 'PENDING' });

  async function load(params = activeQuery) {
    if (loading) return;
    loading = true;
    output.textContent = 'Consultando bases de custo…';
    try {
      const query = order ? '' : `?${params}`;
      const { entries, truncated, nextCursor, asOf, eligibleRows = [] } = await api(path + query);
      activeQuery = params;
      output.replaceChildren();
      if (actor.role === 'maintenance_planner' && eligibleRows.length) output.append(button('Propor base de custo', () => openOperationalForm(
        'Propor base de custo de peças', path, [
          { name: 'sku', label: 'SKU e quantidade líquida', options: { choices: eligibleRows.map(row => [row.sku, `${row.sku} · ${row.netQuantity}`]) } },
          { name: 'currency', label: 'Código da moeda', options: { value: 'BRL', maxLength: 3 } },
          { name: 'unitCostMinor', label: 'Custo unitário em unidades monetárias mínimas', options: { inputMode: 'numeric', maxLength: 26 } },
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reason,
        ], 'A proposta congela a quantidade líquida conciliada da ordem concluída.')));
      if (asOf) output.append(element('p', `Consulta somente leitura ao fim de ${asOf} (UTC).`));
      output.append(renderEntries(entries, options, Boolean(asOf)));
      if (entries.length) output.append(element('p', 'Os valores estão em unidades monetárias mínimas e servem à apuração interna.'));
      if (order && truncated) output.append(element('p', 'A consulta exibe até 100 registros.'));
      if (!order) {
        const navigation = element('div', undefined, 'filter');
        if (params.has('cursor')) {
          const first = new URLSearchParams(params);
          first.delete('cursor');
          navigation.append(button('Primeira página', () => load(first)));
        }
        if (nextCursor) {
          const next = new URLSearchParams(params);
          next.set('cursor', nextCursor);
          navigation.append(button('Próximas bases', () => load(next)));
        }
        const download = element('a', 'Baixar página de bases de custo em JSON', 'secondary');
        download.href = `${path}/export${query}`;
        navigation.append(download);
        output.append(navigation);
      }
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  }
  if (!order) {
    const filters = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar bases', 'secondary');
    submit.type = 'submit';
    filters.append(options.field('status', 'Situação da base de custo', { choices: [...Object.entries(states), ['ALL', 'Todas']] }),
      options.field('orderId', 'UUID da ordem', { optional: true, maxLength: 36 }),
      options.field('sku', 'SKU completo', { optional: true, maxLength: 120 }),
      options.field('currency', 'Moeda', { optional: true, maxLength: 3 }),
      options.field('asOf', 'Data de corte em UTC', { type: 'date', optional: true }), submit);
    filters.addEventListener('submit', async event => {
      event.preventDefault();
      if (loading) return;
      const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      submit.disabled = true;
      try { await load(params); } finally { submit.disabled = false; }
    });
    panel.append(filters);
  }
  panel.append(output);
  panel.addEventListener('toggle', () => {
    if (panel.open) void load();
  });
  return panel;
}

export const renderMaintenancePartCostBasis = (order, options) => renderPanel(order, options);
export const renderMaintenancePartCostBasisQueue = options => renderPanel(null, options);
