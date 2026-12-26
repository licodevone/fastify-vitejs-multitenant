export function renderCustodyIssueReversals({ api, actor, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = '/api/stock/transferred-lots/issue-reversals';
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em análise', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar estornos', 'secondary');
  submit.type = 'submit';
  filters.append(field('status', 'Situação do estorno', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }), submit);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;

  async function load() {
    if (!panel.open || loading) return;
    const status = new FormData(filters).get('status');
    const query = status ? `?${new URLSearchParams({ status })}` : '';
    loading = true;
    submit.disabled = true;
    output.textContent = 'Consultando estornos de baixa…';
    try {
      const { reversals, eligibleIssues, truncated } = await api(base + query);
      const tools = element('div', undefined, 'filter');
      if (actor.role === 'warehouse' && eligibleIssues.length) {
        tools.append(button('Solicitar estorno integral', () => openOperationalForm('Solicitar estorno da baixa', base, [
          { name: 'issueId', label: 'Baixa aprovada', options: { choices: eligibleIssues.map(issue => [issue.issueId,
            `${issue.sku} · ${issue.lotCode} · ${issue.quantity} · ${issue.evidenceReference}`]) } },
          { name: 'evidenceReference', label: 'Referência da conferência do retorno físico', options: { maxLength: 160 } }, reason,
        ], 'A aprovação devolve todas as unidades da baixa ao estoque protegido da filial.')));
      }
      const rows = reversals.map(reversal => {
        const actions = element('div', undefined, 'filter');
        const dossier = element('a', 'Baixar dossiê do estorno em JSON', 'secondary');
        dossier.href = `${base}/${encodeURIComponent(reversal.id)}/export`;
        actions.append(dossier);
        if (actor.role === 'controller' && reversal.status === 'PENDING' && reversal.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} estorno de baixa`, `${base}/${encodeURIComponent(reversal.id)}/review`, [reason], '', { decision })));
        }
        return [reversal.sku, reversal.lotCode, reversal.issueId, reversal.quantity, reversal.evidenceReference,
          statuses[reversal.status], activityDate(reversal.reviewedAt ?? reversal.createdAt), reversal.reviewReason ?? reversal.reason, actions];
      });
      output.replaceChildren(tools, rows.length ? makeTable(['SKU', 'Lote', 'Baixa', 'Quantidade', 'Evidência', 'Situação', 'Data', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhum estorno encontrado neste recorte da filial.'));
      if (truncated) output.append(element('p', 'A consulta exibe até 100 estornos e até 100 baixas elegíveis.'));
      const download = element('a', 'Baixar este recorte de estornos em JSON', 'secondary');
      download.href = `${base}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally {
      loading = false;
      submit.disabled = false;
    }
  }

  panel.append(element('summary', 'Estornos de baixas em custódia'), filters, output);
  panel.addEventListener('toggle', () => { if (!loaded) void load(); });
  filters.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });
  return panel;
}
