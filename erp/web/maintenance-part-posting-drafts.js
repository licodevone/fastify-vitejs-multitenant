const states = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
const number = new Intl.NumberFormat('pt-BR');
const basePath = '/api/maintenance/part-posting-drafts';
const pathFor = orderId => `/api/maintenance/orders/${encodeURIComponent(orderId)}/part-posting-drafts`;
const formatQuantity = value => number.format(BigInt(value));

function renderDraftTable(drafts, { actor, element, button, makeTable, openOperationalForm, activityDate }) {
  if (!drafts.length) return element('p', 'Nenhuma proposta contábil de peças neste recorte.');
  return makeTable(['Ordem', 'Peça', 'Data contábil', 'Partidas propostas', 'Histórico', 'Situação', 'Ações'], drafts.map(draft => {
    const { accountingPeriod, row } = draft.snapshot;
    const actions = element('div', undefined, 'filter');
    if (actor.role === 'controller' && draft.status === 'PENDING' && draft.createdBy !== actor.id) {
      const decisions = draft.current === false ? [['reject', 'Rejeitar']] : [['approve', 'Aprovar'], ['reject', 'Rejeitar']];
      for (const [decision, label] of decisions) {
        actions.append(button(label, () => openOperationalForm(`${label} proposta contábil`,
          `${pathFor(draft.orderId)}/${encodeURIComponent(draft.id)}/review`, [reason],
          decision === 'approve' ? 'A aprovação registra as partidas propostas para a ordem.' : '', { decision })));
      }
    }
    const lines = element('ul');
    for (const line of row.candidateLines) {
      const side = line.side === 'DEBIT' ? 'Débito' : 'Crédito';
      lines.append(element('li', `${side} ${line.account} · ${row.basis.currency} ${formatQuantity(line.amountMinor)}`));
    }
    const history = element('details');
    history.append(element('summary', row.basis.evidenceReference),
      element('p', `${draft.createdBy} · ${activityDate(draft.createdAt)} · ${draft.reason}`));
    if (draft.reviewedAt) history.append(element('p', `${draft.reviewedBy} · ${activityDate(draft.reviewedAt)} · ${draft.reviewReason}`));
    const status = draft.current === false && draft.status !== 'REJECTED' ? `${states[draft.status]} · Dados desatualizados` : states[draft.status];
    return [draft.orderId.slice(0, 8).toUpperCase(), `${draft.sku} · ${formatQuantity(row.netQuantity)}`,
      accountingPeriod.date, lines, history, status, actions];
  }));
}

function renderPanel(order, options) {
  const { actor, api, element, button, openOperationalForm } = options;
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', order ? 'Propostas contábeis de peças' : 'Propostas contábeis de peças pendentes'), output);
  let loading = false;

  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    output.textContent = 'Consultando propostas contábeis…';
    try {
      const path = order ? pathFor(order.id) : basePath;
      const { drafts, truncated, eligibleRows = [] } = await api(path);
      output.replaceChildren();
      if (actor.role === 'maintenance_planner' && eligibleRows.length) {
        const choices = eligibleRows.map(row => [row.sku, `${row.sku} · ${formatQuantity(row.netQuantity)} unidades · ${row.currency} ${formatQuantity(row.costMinor)}`]);
        output.append(button('Propor partidas', () => openOperationalForm('Propor partidas contábeis de peças', path, [
          { name: 'sku', label: 'SKU, quantidade e custo', options: { choices } }, reason,
        ], 'A proposta congela a base de custo, o mapeamento e a data contábil para revisão independente.')));
      }
      output.append(renderDraftTable(drafts, options));
      if (drafts.length) output.append(element('p', 'Valores em unidades monetárias mínimas. As partidas propostas aguardam uma etapa própria para lançamento no razão.'));
      if (truncated) output.append(element('p', 'A consulta exibe até 100 registros.'));
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}

export const renderMaintenancePartPostingDrafts = (order, options) => renderPanel(order, options);
export const renderMaintenancePartPostingDraftQueue = options => renderPanel(null, options);
