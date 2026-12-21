export function renderProjectBudgetRevisions(project, { actor, api, element, button, makeTable, openOperationalForm, accountingMoney, activityDate }) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/budget-revisions`;
  const block = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const integer = new Intl.NumberFormat('pt-BR');
  const reasonField = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;

  async function load() {
    if (!block.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando o orçamento…';
    try {
      const { budget, revisions, truncated } = await api(path);
      const format = amount => budget.currency === 'BRL' ? accountingMoney(amount, budget.currency) : integer.format(BigInt(amount));
      const formatLabel = budget.currency === 'BRL' ? budget.currency : `${budget.currency} · unidades monetárias mínimas`;
      output.replaceChildren(makeTable(['Moeda', 'Orçamento original', 'Orçamento vigente'],
        [[formatLabel, format(budget.originalAmountMinor), format(budget.amountMinor)]]));
      if (actor.role === 'project_manager' && !revisions.some(row => row.status === 'PENDING')) {
        output.append(button('Propor revisão do orçamento', () => openOperationalForm('Propor revisão do orçamento', path, [
          { name: 'amountMinor', label: `Novo orçamento em unidades mínimas (${budget.currency})`, options: { inputMode: 'numeric', maxLength: 16 } },
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reasonField,
        ], 'Informe o novo valor total do orçamento. A alteração entra em vigor após aprovação independente.')));
      }
      const rows = revisions.map(row => {
        const actions = element('div', undefined, 'filter');
        if (actor.role === 'controller' && row.status === 'PENDING' && row.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
            actions.append(button(label, () => openOperationalForm(`${label} revisão orçamentária`, `${path}/${encodeURIComponent(row.id)}/review`,
              [reasonField], '', { decision })));
          }
        }
        return [activityDate(row.createdAt), format(row.previousAmountMinor), format(row.proposedAmountMinor), row.evidenceReference,
          row.reason, statuses[row.status], row.reviewReason ?? '—', actions];
      });
      output.append(rows.length ? makeTable(['Solicitação', 'Orçamento anterior', 'Orçamento proposto', 'Evidência',
        'Justificativa', 'Situação', 'Parecer', 'Ações'], rows) : element('p', 'Nenhuma revisão orçamentária registrada.'));
      if (truncated) output.append(element('p', 'Exibindo as revisões mais recentes.'));
      const download = element('a', 'Baixar revisões do orçamento em JSON', 'secondary');
      download.href = `${path}/export`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  }

  block.append(element('summary', 'Revisões do orçamento'), output);
  block.addEventListener('toggle', () => { void load(); });
  return block;
}
