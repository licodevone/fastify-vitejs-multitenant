const states = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
const valuationStates = { UNDECLARED: 'Sem declaração', ...states };
const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
const number = new Intl.NumberFormat('pt-BR');
const basePath = '/api/maintenance/part-posting-drafts';
const pathFor = orderId => `/api/maintenance/orders/${encodeURIComponent(orderId)}/part-posting-drafts`;
const formatQuantity = value => number.format(BigInt(value));
const periodStates = { OPEN: 'Aberta', CLOSED: 'Fechada', UNREGISTERED: 'Sem cadastro',
  ORDER_NOT_COMPLETED: 'Ordem não concluída', POLICY_MISSING: 'Sem política contábil' };
const evidenceStates = { MAPPED: 'Conciliada e mapeada', DIVERGENT: 'Movimentos divergentes', BASIS_STALE: 'Base de custo defasada',
  NO_NET_CONSUMPTION: 'Sem consumo líquido', NO_COST_BASIS: 'Sem base de custo', ZERO_COST: 'Custo zero',
  MAPPING_REQUIRED: 'Sem mapeamento', MAPPING_INVALID: 'Mapeamento inválido' };
const readinessBlockers = {
  PERIOD_NOT_OPEN: 'A competência contábil precisa estar aberta.',
  EVIDENCE_CHANGED: 'A competência ou a evidência da peça mudou desde a aprovação.',
  NO_INVENTORY_VALUATION_LINK: 'A base de custo precisa de vínculo com a valoração oficial de estoque.',
};
const valuationFields = { companyId: 'Empresa', branchId: 'Filial', orderId: 'Ordem', sku: 'SKU da peça', currency: 'Moeda',
  period: 'Competência', netQuantity: 'Consumo líquido', costMinor: 'Custo total', basisEvidenceReference: 'Referência da base',
  validity: 'Vigência na data contábil', currentEvidence: 'Evidência vigente' };

function renderDraftTable(drafts, options) {
  const { actor, element, button, makeTable, openOperationalForm, activityDate, inspect, historical = false } = options;
  if (!drafts.length) return element('p', 'Nenhuma proposta contábil de peças neste recorte.');
  return makeTable(['Ordem', 'Peça', 'Data contábil', 'Partidas propostas', 'Histórico', 'Situação',
    ...(inspect ? ['Última declaração'] : []), ...(historical ? [] : ['Ações'])], drafts.map(draft => {
    const { accountingPeriod, row } = draft.snapshot;
    const actions = element('div', undefined, 'filter');
    if (!historical && inspect && draft.status !== 'REJECTED') {
      const link = button('Conferir proposta', () => inspect(draft.orderId, draft.id));
      link.setAttribute('aria-label', `Conferir proposta de ${draft.sku} na ordem ${draft.orderId}`);
      actions.append(link);
    } else if (!historical && actor.role === 'controller' && draft.status === 'PENDING' && draft.createdBy !== actor.id) {
      const decisions = draft.current === false ? [['reject', 'Rejeitar']] : [['approve', 'Aprovar'], ['reject', 'Rejeitar']];
      for (const [decision, label] of decisions) {
        actions.append(button(label, () => openOperationalForm(`${label} proposta contábil`,
          `${pathFor(draft.orderId)}/${encodeURIComponent(draft.id)}/review`, [reason],
          decision === 'approve' ? 'A aprovação registra as partidas propostas para a ordem.' : '', { decision })));
      }
    }
    if (!inspect && draft.status === 'APPROVED' && ['maintenance_planner', 'controller'].includes(actor.role)) {
      actions.append(renderValuationDeclarations(draft, options));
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
    const freshness = draft.current === true ? ' · Evidência vigente'
      : draft.current === false ? ' · Dados desatualizados' : ' · Vigência a conferir';
    const status = states[draft.status] + (historical || draft.status === 'REJECTED' ? '' : freshness);
    return [draft.orderId.slice(0, 8).toUpperCase(), `${draft.sku} · ${formatQuantity(row.netQuantity)}`,
      accountingPeriod.date, lines, history, status, ...(inspect ? [valuationStates[draft.valuationStatus]] : []), ...(historical ? [] : [actions])];
  }));
}

function renderValuationDeclarations(draft, { actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${pathFor(draft.orderId)}/${encodeURIComponent(draft.id)}/valuation-declarations`;
  const panel = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Declarações de valoração'), output);
  panel.addEventListener('toggle', async () => {
    if (!panel.open || panel.dataset.loading) return;
    panel.dataset.loading = 'true';
    output.textContent = 'Consultando declarações…';
    try {
      const { declarations, truncated } = await api(path);
      output.replaceChildren();
      if (actor.role === 'maintenance_planner' && !declarations.some(row => row.status !== 'REJECTED')) {
        output.append(button('Registrar declaração', () => openOperationalForm('Registrar conferência de valoração', path, [
          { name: 'valuationReference', label: 'Referência externa da valoração', options: { maxLength: 160 } },
          { name: 'sku', label: 'SKU da peça', options: { maxLength: 120 } },
          { name: 'currency', label: 'Moeda', options: { minLength: 3, maxLength: 3 } },
          { name: 'period', label: 'Competência', options: { type: 'month' } },
          { name: 'netQuantity', label: 'Quantidade líquida inteira', options: { inputMode: 'numeric', maxLength: 40 } },
          { name: 'costMinor', label: 'Custo total em unidades monetárias mínimas', options: { inputMode: 'numeric', maxLength: 40 } },
          { name: 'basisEvidenceReference', label: 'Referência da base documental', options: { maxLength: 160 } },
          { name: 'validFrom', label: 'Início da vigência', options: { type: 'date' } },
          { name: 'validThrough', label: 'Fim da vigência', options: { type: 'date', optional: true } }, reason,
        ], 'Informe os dados do documento de valoração para revisão independente.')));
      }
      if (declarations.length) {
        output.append(makeTable(['Referência', 'Valor declarado', 'Divergências no registro', 'Histórico', 'Situação', 'Ações'], declarations.map(row => {
          const actions = element('div', undefined, 'filter');
          if (actor.role === 'controller' && row.status === 'PENDING' && row.createdBy !== actor.id) {
            const decisions = row.differences.length ? [['reject', 'Rejeitar']] : [['approve', 'Aprovar'], ['reject', 'Rejeitar']];
            for (const [decision, label] of decisions) {
              actions.append(button(label, () => openOperationalForm(`${label} declaração de valoração`,
                `${path}/${encodeURIComponent(row.id)}/review`, [reason], '', { decision })));
            }
          }
          const history = element('details');
          history.append(element('summary', 'Ver autoria e decisão'),
            element('p', `${row.createdBy} · ${activityDate(row.createdAt)} · ${row.reason}`));
          if (row.reviewedAt) history.append(element('p', `${row.reviewedBy} · ${activityDate(row.reviewedAt)} · ${row.reviewReason}`));
          return [row.valuation.valuationReference, `${row.valuation.currency} ${formatQuantity(row.valuation.costMinor)}`,
            row.differences.map(key => valuationFields[key]).join(', ') || '—', history, states[row.status], actions];
        })));
        const download = element('a', 'Baixar declarações em JSON', 'secondary');
        download.href = `${path}/export`;
        output.append(download);
      } else output.append(element('p', 'Nenhuma declaração registrada para a proposta.'));
      if (truncated) output.append(element('p', 'Exibindo até 100 declarações recentes.'));
    } catch (error) { output.textContent = error.message; }
    finally { delete panel.dataset.loading; }
  });
  return panel;
}

function compareEvidence(saved, current, makeTable) {
  const period = ({ date, timeZone, status }) => [date, timeZone, periodStates[status]].filter(Boolean).join(' · ');
  const details = evidence => {
    const { row } = evidence;
    return [period(evidence.accountingPeriod), row ? evidenceStates[row.status] : 'Evidência da peça ausente',
      row ? formatQuantity(row.netQuantity) : '—',
      row?.basis ? `${row.basis.evidenceReference} · ${row.basis.currency} ${formatQuantity(row.basis.costMinor)}` : '—',
      row?.mapping ? `${row.mapping.debitAccount} / ${row.mapping.creditAccount}` : '—'];
  };
  const savedFields = details(saved);
  const currentFields = details(current);
  return makeTable(['Evidência', 'Na proposta', 'Na consulta'], [
    'Competência', 'Conferência da peça', 'Consumo líquido', 'Base e custo em unidades monetárias mínimas', 'Contas de débito e crédito',
  ].map((label, index) => [label, savedFields[index], currentFields[index]]));
}

function renderPostingReadiness(readiness, exportPath, element) {
  const section = element('section');
  const blockers = element('ul');
  for (const code of readiness.blockers) blockers.append(element('li', readinessBlockers[code] ?? code));
  const download = element('a', 'Baixar diagnóstico em JSON', 'secondary');
  download.href = exportPath;
  download.download = 'prontidao-contabil-pecas.json';
  section.append(element('h4', 'Prontidão para lançamento'),
    element('p', `Lançamento bloqueado. Base manual · ${readiness.costSource.evidenceReference}`), blockers, download);
  return section;
}

function renderValuationScenario(draft, options) {
  const { actor, api, element } = options;
  const { accountingPeriod, row } = draft.snapshot;
  const panel = element('details');
  const form = element('form');
  const label = element('label', 'Cenário em JSON');
  const input = element('textarea');
  input.name = 'valuation';
  input.required = true;
  input.rows = 14;
  input.maxLength = 5000;
  input.value = JSON.stringify({
    companyId: actor.companyId, branchId: actor.branchId, orderId: draft.orderId,
    sku: draft.sku, currency: row.basis.currency, period: accountingPeriod.period,
    netQuantity: row.netQuantity, costMinor: row.basis.costMinor, basisEvidenceReference: row.basis.evidenceReference,
    valuationReference: 'EXEMPLO-SINTETICO', validFrom: accountingPeriod.date, validThrough: null,
  }, null, 2);
  label.append(input);
  const submit = element('button', 'Comparar cenário', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  form.append(label, submit, output);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    let valuation;
    try { valuation = JSON.parse(input.value); }
    catch { output.textContent = 'Informe um cenário em JSON válido.'; return; }
    submit.disabled = true;
    input.disabled = true;
    output.textContent = 'Comparando cenário…';
    try {
      const path = `${pathFor(draft.orderId)}/${encodeURIComponent(draft.id)}/valuation-comparison`;
      const report = await api(path, { valuation });
      output.replaceChildren(element('p', report.status === 'MATCHED' ? 'O cenário confere com a proposta.' : 'Há divergências no cenário.'));
      if (report.differences.length) {
        const differences = element('ul');
        differences.append(...report.differences.map(code => element('li', valuationFields[code] ?? code)));
        output.append(differences);
      }
    } catch (error) { output.textContent = error.message; }
    finally { input.disabled = false; submit.disabled = false; }
  });
  input.addEventListener('input', () => output.replaceChildren());
  panel.append(element('summary', 'Comparar cenário de valoração'),
    element('p', 'Edite o exemplo ou cole um cenário de teste. O lançamento permanece bloqueado até existir vínculo com a valoração oficial.'), form);
  return panel;
}

function renderOrderLookup(options) {
  const { api, element, makeTable } = options;
  const container = element('section');
  const form = element('form', undefined, 'filter');
  const label = element('label', 'Identificador completo da ordem');
  const input = element('input');
  input.type = 'text';
  input.required = true;
  input.maxLength = 36;
  label.append(input);
  const search = element('button', 'Consultar histórico', 'secondary');
  search.type = 'submit';
  form.append(label, search);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let version = 0;
  const inspect = async (orderId, draftId) => {
    const request = ++version;
    input.value = orderId;
    output.textContent = 'Consultando a ordem…';
    try {
      const query = draftId ? `?draftId=${encodeURIComponent(draftId)}` : '';
      const { drafts, truncated, selectedDraft, currentEvidence, postingReadiness } = await api(pathFor(orderId) + query);
      if (request !== version) return;
      const heading = element('h3', `Propostas da ordem ${orderId}`);
      heading.tabIndex = -1;
      output.replaceChildren(heading);
      if (selectedDraft) {
        output.append(element('h4', 'Proposta consultada'),
          compareEvidence(selectedDraft.snapshot, currentEvidence, makeTable),
          renderDraftTable([selectedDraft], options));
        if (postingReadiness) output.append(renderPostingReadiness(postingReadiness, `${pathFor(orderId)}/posting-readiness/export${query}`, element),
          renderValuationScenario(selectedDraft, options));
        output.append(element('h4', 'Demais propostas da ordem'));
      }
      output.append(renderDraftTable(drafts.filter(draft => draft.id !== selectedDraft?.id), { ...options, inspect }));
      if (truncated) output.append(element('p', 'O histórico exibe até 100 propostas recentes e inclui a proposta selecionada.'));
      heading.focus();
    } catch (error) {
      if (request === version) output.textContent = error.message;
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    void inspect(input.value.trim());
  });
  container.append(form, output);
  return { container, inspect };
}

function renderPanel(order, options) {
  const { actor, api, element, button, field, openOperationalForm } = options;
  const panel = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', order ? 'Propostas contábeis de peças' : 'Fila de propostas contábeis de peças'));
  let loading = false;
  let selection = new URLSearchParams({ status: 'PENDING', valuationStatus: 'ALL', limit: '100' });
  const lookup = order ? null : renderOrderLookup(options);

  async function load(params = selection) {
    if (loading) return;
    loading = true;
    output.textContent = 'Consultando propostas contábeis…';
    try {
      const path = order ? pathFor(order.id) : basePath;
      const query = order ? '' : `?${params}`;
      const { drafts, truncated, filteredCount, nextCursor, eligibleRows = [] } = await api(path + query);
      selection = params;
      output.replaceChildren();
      if (actor.role === 'maintenance_planner' && eligibleRows.length) {
        const choices = eligibleRows.map(row => [row.sku, `${row.sku} · ${formatQuantity(row.netQuantity)} unidades · ${row.currency} ${formatQuantity(row.costMinor)}`]);
        output.append(button('Propor partidas', () => openOperationalForm('Propor partidas contábeis de peças', path, [
          { name: 'sku', label: 'SKU, quantidade e custo', options: { choices } }, reason,
        ], 'A proposta congela a base de custo, o mapeamento e a data contábil para revisão independente.')));
      }
      const cutoff = lookup && params.get('asOf');
      if (cutoff) output.append(element('p', `Situação ao fim de ${cutoff} em UTC.`));
      output.append(renderDraftTable(drafts, lookup ? { ...options, inspect: lookup.inspect, historical: Boolean(cutoff) } : options));
      if (drafts.length) output.append(element('p', 'Valores em unidades monetárias mínimas. As partidas propostas aguardam uma etapa própria para lançamento no razão.'));
      if (order && truncated) output.append(element('p', 'A consulta exibe até 100 registros.'));
      if (lookup) {
        const navigation = element('div', undefined, 'filter');
        if (params.has('cursor')) {
          const first = new URLSearchParams(params);
          first.delete('cursor');
          navigation.append(button('Primeira página', () => load(first)));
        }
        if (nextCursor) {
          const next = new URLSearchParams(params);
          next.set('cursor', nextCursor);
          navigation.append(button('Próximas propostas', () => load(next)));
        }
        const download = element('a', 'Baixar página de propostas em JSON', 'secondary');
        download.href = `${path}/export${query}`;
        navigation.append(download);
        output.append(element('p', `${filteredCount} proposta(s) no recorte.`), navigation);
      }
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  }
  if (lookup) {
    const filters = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar propostas', 'secondary');
    submit.type = 'submit';
    filters.append(field('status', 'Situação da proposta', { choices: [...Object.entries(states), ['ALL', 'Todas']] }),
      field('valuationStatus', 'Situação da declaração de valoração', { choices: [['ALL', 'Todas'], ...Object.entries(valuationStates)] }),
      field('orderId', 'UUID da ordem', { optional: true, maxLength: 36 }),
      field('sku', 'SKU completo', { optional: true, maxLength: 120 }),
      field('period', 'Competência contábil', { type: 'month', optional: true }),
      field('currency', 'Moeda do custo', { optional: true, maxLength: 3 }),
      field('minCostMinor', 'Custo mínimo em unidades monetárias mínimas', { optional: true, maxLength: 40, inputMode: 'numeric' }),
      field('maxCostMinor', 'Custo máximo em unidades monetárias mínimas', { optional: true, maxLength: 40, inputMode: 'numeric' }),
      field('asOf', 'Data de corte em UTC', { type: 'date', optional: true }), submit);
    filters.addEventListener('submit', async event => {
      event.preventDefault();
      if (loading) return;
      const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      if (params.has('currency')) params.set('currency', params.get('currency').toUpperCase());
      params.set('limit', '100');
      submit.disabled = true;
      try { await load(params); } finally { submit.disabled = false; }
    });
    panel.append(filters);
  }
  panel.append(output);
  if (lookup) panel.append(lookup.container);
  panel.addEventListener('toggle', () => {
    if (panel.open) void load();
  });
  return panel;
}

export const renderMaintenancePartPostingDrafts = (order, options) => renderPanel(order, options);
export const renderMaintenancePartPostingDraftQueue = options => renderPanel(null, options);
