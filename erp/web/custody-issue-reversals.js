export function renderCustodyIssueReversals({ api, actor, element, button, makeTable, openOperationalForm, activityDate }) {
  const base = '/api/stock/transferred-lots/issue-reversals';
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em análise', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;

  async function load() {
    if (!panel.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando estornos de baixa…';
    try {
      const { reversals, eligibleIssues, truncated } = await api(base);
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
        if (actor.role === 'controller' && reversal.status === 'PENDING' && reversal.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} estorno de baixa`, `${base}/${encodeURIComponent(reversal.id)}/review`, [reason], '', { decision })));
        }
        return [reversal.sku, reversal.lotCode, reversal.issueId, reversal.quantity, reversal.evidenceReference,
          statuses[reversal.status], activityDate(reversal.reviewedAt ?? reversal.createdAt), reversal.reviewReason ?? reversal.reason, actions];
      });
      output.replaceChildren(tools, rows.length ? makeTable(['SKU', 'Lote', 'Baixa', 'Quantidade', 'Evidência', 'Situação', 'Data', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhum estorno solicitado nesta filial.'));
      if (truncated) output.append(element('p', 'A consulta exibe até 100 estornos e até 100 baixas elegíveis.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  }

  panel.append(element('summary', 'Estornos de baixas em custódia'), output);
  panel.addEventListener('toggle', () => { void load(); });
  return panel;
}
