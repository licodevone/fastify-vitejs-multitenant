export function renderProjectIndirectCosts(project, {
  actor, api, element, field, button, makeTable, openOperationalForm, currentAccountingMonth, renderPostingPreview,
}) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/indirect-costs`;
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar custos', 'secondary');
  submit.type = 'submit';
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  form.append(field('period', 'Competência inicial ou única', { type: 'month', optional: true }),
    field('toPeriod', 'Competência final', { type: 'month', optional: true }),
    field('status', 'Situação', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const quantity = value => new Intl.NumberFormat('pt-BR').format(BigInt(value));
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando custos indiretos…';
    try {
      const params = new URLSearchParams(new FormData(form));
      for (const name of ['period', 'toPeriod', 'status']) if (!params.get(name)) params.delete(name);
      const query = params.size ? `?${params}` : '';
      const { costs, approvedTotals, truncated } = await api(`${path}${query}`);
      const rows = costs.map(cost => {
        const actions = element('div', undefined, 'filter');
        if (actor.role === 'controller' && cost.status === 'PENDING' && cost.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} custo indireto`, `${path}/${encodeURIComponent(cost.id)}/review`, [reason], '', { decision })));
        }
        if (actor.role === 'controller' && cost.status === 'APPROVED') {
          actions.append(renderPostingPreview(`${path}/${encodeURIComponent(cost.id)}/posting-preview`, {
            fixedPeriod: cost.period,
            debitLabel: 'Conta de despesa',
            creditLabel: 'Conta de passivo',
            filename: 'previa-contabil-custo-indireto-projeto.json',
          }));
        }
        return [cost.period, cost.evidenceReference, cost.currency, quantity(cost.amountMinor), statuses[cost.status],
          cost.reviewReason ?? cost.reason, actions];
      });
      output.replaceChildren(rows.length ? makeTable(['Competência', 'Evidência', 'Moeda', 'Valor em unidades mínimas', 'Situação', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhum custo indireto registrado no recorte.'));
      if (approvedTotals.length) output.append(element('h4', 'Totais aprovados no período consultado'), makeTable(['Moeda', 'Total em unidades mínimas'],
        approvedTotals.map(total => [total.currency, quantity(total.amountMinor)])));
      if (truncated) output.append(element('p', 'A tabela exibe até 100 registros recentes para os filtros selecionados.'));
      const download = element('a', 'Baixar custos indiretos em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'custos-indiretos-projeto.json';
      output.append(download);
      details.dataset.loaded = 'true';
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  details.addEventListener('toggle', () => { if (details.open && !details.dataset.loaded) void load(); });
  details.append(element('summary', 'Custos indiretos'), form);
  if (actor.role === 'project_manager') details.append(button('Registrar custo indireto', () => openOperationalForm(
    'Registrar custo indireto', path, [
      { name: 'period', label: 'Competência', options: { type: 'month', value: currentAccountingMonth() } },
      { name: 'currency', label: 'Código da moeda', options: { maxLength: 3, value: project.currency } },
      { name: 'amountMinor', label: 'Valor em unidades mínimas', options: { inputMode: 'numeric', maxLength: 26 } },
      { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 120 } }, reason,
    ], 'Informe um inteiro na unidade mínima da moeda. Em BRL, R$ 150,00 corresponde a 15000.')));
  details.append(output);
  return details;
}
