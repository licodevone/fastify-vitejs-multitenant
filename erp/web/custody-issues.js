export function renderCustodyIssues({ api, actor, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = '/api/stock/transferred-lots/issues';
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em análise', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar baixas', 'secondary');
  submit.type = 'submit';
  filters.append(field('status', 'Situação da baixa', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }), submit);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;

  async function load() {
    if (!panel.open || loading) return;
    const status = new FormData(filters).get('status');
    const query = status ? `?${new URLSearchParams({ status })}` : '';
    loading = true;
    submit.disabled = true;
    output.textContent = 'Consultando baixas de custódia…';
    try {
      const [{ issues, truncated }, { lots, truncated: lotsTruncated }] = await Promise.all([
        api(base + query), actor.role === 'warehouse' ? api('/api/stock/transferred-lots') : { lots: [] },
      ]);
      const candidates = lots.filter(lot => !lot.qualityHeld && !lot.expiredAtDestination);
      const tools = element('div', undefined, 'filter');
      if (candidates.length) tools.append(button('Solicitar baixa identificada', () => openOperationalForm('Solicitar baixa de lote em custódia', base, [
        { name: 'reportId', label: 'Lote em custódia', options: { choices: candidates.map(lot => [lot.reportId,
          `${lot.sku} · ${lot.lotCode} · origem ${lot.originBranchId} · saldo ${lot.quantity}`]) } },
        { name: 'quantity', label: 'Quantidade a baixar', options: { type: 'number', min: 1 } },
        { name: 'evidenceReference', label: 'Referência da conferência física', options: { maxLength: 160 } }, reason,
      ], 'A aprovação reduz o saldo físico e o saldo em custódia na filial de destino.')));
      else if (actor.role === 'warehouse') tools.append(element('p', 'Nenhum lote elegível entre os saldos em custódia consultados.'));
      const rows = issues.map(issue => {
        const actions = element('div', undefined, 'filter');
        if (actor.role === 'controller' && issue.status === 'PENDING' && issue.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} baixa de custódia`, `${base}/${encodeURIComponent(issue.id)}/review`,
              [reason], '', { decision })));
        }
        return [issue.sku, issue.lotCode, issue.originBranchId, issue.quantity, issue.evidenceReference,
          statuses[issue.status], activityDate(issue.reviewedAt ?? issue.createdAt), issue.reviewReason ?? issue.reason, actions];
      });
      output.replaceChildren(tools, rows.length ? makeTable(['SKU', 'Lote', 'Origem', 'Quantidade', 'Evidência', 'Situação', 'Data', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhuma baixa encontrada neste recorte da filial.'));
      if (truncated || lotsTruncated) output.append(element('p', 'A lista exibe até 100 solicitações e até 100 lotes.'));
      const download = element('a', 'Baixar baixas de custódia em JSON', 'secondary');
      download.href = `${base}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally {
      submit.disabled = false;
      loading = false;
    }
  }

  panel.append(element('summary', 'Baixas identificadas de lotes em custódia'), filters, output);
  panel.addEventListener('toggle', () => { if (!loaded) void load(); });
  filters.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });
  return panel;
}
