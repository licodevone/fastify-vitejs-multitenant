export function renderProjectBudgetRevisions(project, { actor, api, element, field, button, makeTable, openOperationalForm, accountingMoney, activityDate }) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/budget-revisions`;
  const block = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar revisões', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação da revisão', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }), submit);
  const integer = new Intl.NumberFormat('pt-BR');
  const reasonField = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  async function load(status = '', cursor) {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = new URLSearchParams({ limit: '50' });
    if (status) params.set('status', status);
    if (cursor) params.set('cursor', cursor);
    const query = `?${params}`;
    output.textContent = 'Consultando o orçamento…';
    try {
      const [report, pending] = await Promise.all([
        api(`${path}${query}`),
        actor.role === 'project_manager' && (status !== 'PENDING' || cursor) ? api(`${path}?status=PENDING`) : null,
      ]);
      const { budget, revisions, total, nextCursor } = report;
      const format = amount => budget.currency === 'BRL' ? accountingMoney(amount, budget.currency) : integer.format(BigInt(amount));
      const formatLabel = budget.currency === 'BRL' ? budget.currency : `${budget.currency} · unidades monetárias mínimas`;
      output.replaceChildren(makeTable(['Moeda', 'Orçamento original', 'Orçamento vigente'],
        [[formatLabel, format(budget.originalAmountMinor), format(budget.amountMinor)]]));
      if (actor.role === 'project_manager' && !(pending ?? report).revisions.length) {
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
        'Justificativa', 'Situação', 'Parecer', 'Ações'], rows) : element('p', 'Nenhuma revisão orçamentária neste recorte.'));
      output.append(element('p', `${total} revisões no recorte.`));
      const download = element('a', 'Baixar revisões do orçamento em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      output.append(download);
      if (cursor) output.append(button('Primeira página', () => void load(status)));
      if (nextCursor) output.append(button('Próxima página', () => void load(status, nextCursor)));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void load(new FormData(form).get('status'));
  });
  block.append(element('summary', 'Revisões do orçamento'), form, output);
  block.addEventListener('toggle', () => { if (block.open && !loaded) void load(); });
  return block;
}
