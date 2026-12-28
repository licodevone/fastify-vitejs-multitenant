export function renderProjectIndirectCosts(project, {
  actor, api, element, field, button, makeTable, openOperationalForm, currentAccountingMonth, renderPostingPreview, activityDate,
}) {
  const path = `/api/projects/${encodeURIComponent(project.id)}/indirect-costs`;
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar custos', 'secondary');
  submit.type = 'submit';
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  form.append(field('period', 'Competência inicial ou única', { type: 'month', optional: true }),
    field('toPeriod', 'Competência final', { type: 'month', optional: true }),
    field('status', 'Situação', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const quantity = value => new Intl.NumberFormat('pt-BR').format(BigInt(value));
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };

  function renderPostings(cost) {
    const postingPath = `${path}/${encodeURIComponent(cost.id)}/postings`;
    const panel = element('details');
    const history = element('div');
    history.setAttribute('aria-live', 'polite');
    const postingStatuses = { PENDING: 'Em revisão', APPROVED: 'Efetivada', REJECTED: 'Rejeitada' };
    panel.append(element('summary', 'Propostas contábeis'), history);
    panel.addEventListener('toggle', async () => {
      if (!panel.open || panel.dataset.loading || panel.dataset.loaded) return;
      panel.dataset.loading = 'true';
      history.textContent = 'Consultando propostas…';
      try {
        const { postings, truncated } = await api(postingPath);
        const rows = postings.map(posting => {
          const actions = element('div', undefined, 'filter');
          if (actor.role === 'controller' && posting.status === 'PENDING' && posting.createdBy !== actor.id) {
            for (const [decision, label] of [['approve', 'Efetivar no razão'], ['reject', 'Rejeitar proposta']]) {
              actions.append(button(label, () => openOperationalForm(label,
                `${postingPath}/${encodeURIComponent(posting.id)}/review`, [reason],
                'A aprovação registra as partidas na competência original do custo.', { decision })));
            }
          }
          return [postingStatuses[posting.status], posting.debitAccount, posting.creditAccount,
            `${posting.createdBy} · ${activityDate(posting.createdAt)}`, posting.reason,
            posting.reviewedBy ? `${posting.reviewedBy} · ${activityDate(posting.reviewedAt)}` : '—',
            posting.reviewReason ?? '—', posting.postedEntryId ?? '—', actions];
        });
        history.replaceChildren(rows.length ? makeTable(['Situação', 'Débito', 'Crédito', 'Proponente', 'Justificativa',
          'Revisor', 'Parecer', 'ID no razão', 'Ações'], rows) : element('p', 'Nenhuma proposta registrada.'));
        if (truncated) history.append(element('p', 'Exibindo as 100 propostas mais recentes.'));
        if (actor.role === 'controller' && BigInt(cost.amountMinor) <= BigInt(Number.MAX_SAFE_INTEGER)
            && postings.every(posting => posting.status === 'REJECTED')) {
          history.append(button('Propor contabilização', () => openOperationalForm('Propor contabilização do custo', postingPath, [
            { name: 'debitAccount', label: 'Conta de despesa', options: { maxLength: 40 } },
            { name: 'creditAccount', label: 'Conta de passivo', options: { maxLength: 40 } }, reason,
          ], 'A proposta exige revisão por outra pessoa da controladoria.')));
        }
        panel.dataset.loaded = 'true';
      } catch (error) { history.textContent = error.message; }
      finally { delete panel.dataset.loading; }
    });
    return panel;
  }

  function selectedCosts() {
    const params = new URLSearchParams(new FormData(form));
    for (const name of ['period', 'toPeriod', 'status', 'asOf']) if (!params.get(name)) params.delete(name);
    params.set('limit', '50');
    return params;
  }

  async function load(params = selectedCosts()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando custos indiretos…';
    try {
      const query = `?${params}`;
      const { costs, approvedTotals, total, nextCursor, asOf } = await api(`${path}${query}`);
      if (register) register.hidden = Boolean(asOf);
      const rows = costs.map(cost => {
        const actions = element('div', undefined, 'filter');
        if (!asOf && actor.role === 'controller' && cost.status === 'PENDING' && cost.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} custo indireto`, `${path}/${encodeURIComponent(cost.id)}/review`, [reason], '', { decision })));
        }
        if (!asOf && actor.role === 'controller' && cost.status === 'APPROVED') {
          actions.append(renderPostingPreview(`${path}/${encodeURIComponent(cost.id)}/posting-preview`, {
            fixedPeriod: cost.period,
            debitLabel: 'Conta de despesa',
            creditLabel: 'Conta de passivo',
            filename: 'previa-contabil-custo-indireto-projeto.json',
          }));
        }
        if (!asOf && cost.status === 'APPROVED') actions.append(renderPostings(cost));
        const row = [cost.period, cost.evidenceReference, cost.currency, quantity(cost.amountMinor), statuses[cost.status],
          cost.reviewReason ?? cost.reason];
        return asOf ? row : [...row, actions];
      });
      const columns = ['Competência', 'Evidência', 'Moeda', 'Valor em unidades mínimas', 'Situação', 'Justificativa'];
      if (!asOf) columns.push('Ações');
      output.replaceChildren(rows.length ? makeTable(columns, rows)
        : element('p', 'Nenhum custo indireto registrado no recorte.'));
      if (asOf) output.prepend(element('p', `Custos e pareceres registrados até o fim de ${asOf} (UTC).`));
      if (approvedTotals.length) output.append(element('h4', 'Totais aprovados no período consultado'), makeTable(['Moeda', 'Total em unidades mínimas'],
        approvedTotals.map(total => [total.currency, quantity(total.amountMinor)])));
      output.append(element('p', `${total} custos indiretos no recorte.`));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (params.has('cursor')) output.append(button('Primeira página', () => visit()));
      if (nextCursor) output.append(button('Próxima página', () => visit(nextCursor)));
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
  const register = actor.role === 'project_manager' ? button('Registrar custo indireto', () => openOperationalForm(
    'Registrar custo indireto', path, [
      { name: 'period', label: 'Competência', options: { type: 'month', value: currentAccountingMonth() } },
      { name: 'currency', label: 'Código da moeda', options: { maxLength: 3, value: project.currency } },
      { name: 'amountMinor', label: 'Valor em unidades mínimas', options: { inputMode: 'numeric', maxLength: 26 } },
      { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 120 } }, reason,
    ], 'Informe um inteiro na unidade mínima da moeda. Em BRL, R$ 150,00 corresponde a 15000.')) : null;
  if (register) details.append(register);
  details.append(output);
  return details;
}
