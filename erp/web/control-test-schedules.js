const schedulePath = riskId => `/api/governance/risks/${encodeURIComponent(riskId)}/control-test-schedules`;

function scheduleDossier(element, schedule) {
  const download = element('a', 'Baixar dossiê da programação', 'secondary');
  download.href = `${schedulePath(schedule.riskId)}/${encodeURIComponent(schedule.id)}/export`;
  return download;
}

function renderOverdueSchedules({ api, element, field, makeTable }, fulfillment, risks) {
  const path = '/api/governance/control-test-schedules/overdue';
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const search = element('button', 'Consultar atrasos', 'secondary');
  search.type = 'submit';
  const riskFilter = field('riskId', 'Identificador do risco', { optional: true, maxLength: 36 });
  const riskSuggestions = element('datalist');
  riskSuggestions.id = 'overdue-control-risk-suggestions';
  for (const risk of risks) {
    const option = element('option', risk.title);
    option.value = risk.id;
    riskSuggestions.append(option);
  }
  riskFilter.querySelector('input').setAttribute('list', riskSuggestions.id);
  form.append(field('period', 'Competência', { type: 'month', optional: true }), field('status', 'Situação do teste', {
    optional: true, choices: [['', 'Todas'], ...['AWAITING_TEST', 'IN_REVIEW', 'REWORK'].map(status => [status, fulfillment[status]])],
  }), field('minOverdueDays', 'Mínimo de dias em atraso', { type: 'number', min: 1, max: 36500, optional: true }),
    riskFilter, riskSuggestions, search);
  let loaded = false;
  function readFilters() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('summary', '1');
    return params;
  }
  async function load(params = readFilters()) {
    if (search.disabled) return;
    search.disabled = true;
    output.textContent = 'Consultando atrasos…';
    try {
      const { asOf, timeZone, schedules, nextCursor, summary } = await api(`${path}?${params}`);
      const rows = schedules.map(row => [row.riskTitle, row.controlCode, row.period, row.dueOn, row.daysOverdue,
        fulfillment[row.fulfillment], scheduleDossier(element, row)]);
      output.replaceChildren(element('p', `${summary.total} programação(ões) em atraso em ${asOf} · ${timeZone}`));
      if (summary.byFulfillment.length) output.append(makeTable(['Teste vigente', 'Programações no recorte', 'Maior atraso em dias'],
        summary.byFulfillment.map(row => [fulfillment[row.fulfillment], row.count, row.maximumDaysOverdue])));
      output.append(rows.length
        ? makeTable(['Risco', 'Controle', 'Competência', 'Fim da competência', 'Dias em atraso', 'Teste vigente', 'Dossiê'], rows)
        : element('p', 'Nenhuma programação em atraso no recorte.'));
      const controls = element('div', undefined, 'filter');
      if (params.has('cursor')) {
        const first = element('button', 'Primeira página', 'secondary');
        first.type = 'button';
        const firstPage = new URLSearchParams(params);
        firstPage.delete('cursor');
        first.addEventListener('click', () => void load(firstPage));
        controls.append(first);
      }
      if (nextCursor) {
        const next = element('button', 'Próximos atrasos', 'secondary');
        next.type = 'button';
        const nextPage = new URLSearchParams(params);
        nextPage.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextPage));
        controls.append(next);
      }
      const download = element('a', 'Baixar página da fila em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'fila-testes-controles-atrasados.json';
      controls.append(download);
      output.append(controls);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { search.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  details.append(element('summary', 'Testes em atraso'), form, output);
  return details;
}

export function renderControlTestSchedules({ actor, data, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/governance/control-test-schedules';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const search = element('button', 'Consultar programação', 'secondary');
  search.type = 'submit';
  const status = { PENDING: 'Em revisão', APPROVED: 'Programado', REJECTED: 'Rejeitado' };
  const fulfillment = { NOT_ACTIVE: '—', AWAITING_TEST: 'Aguardando teste', IN_REVIEW: 'Em revisão', REWORK: 'Ajustes solicitados', TEST_REVIEWED: 'Teste revisado' };
  form.append(field('period', 'Competência', { type: 'month', optional: true }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }),
    field('status', 'Situação da programação', { optional: true, choices: [['', 'Todas'], ...Object.entries(status)] }),
    field('riskId', 'UUID do risco', { optional: true, maxLength: 36 }),
    field('controlCode', 'Código completo do controle', { optional: true, maxLength: 60 }),
    field('fulfillment', 'Situação do teste vigente', { optional: true, choices: [['', 'Todas'],
      ...Object.entries({ ...fulfillment, NOT_ACTIVE: 'Programação sem aprovação' })] }), search);
  const owned = (data.risks ?? []).filter(risk => risk.ownerId === actor.id);
  let source;
  let loaded = false;

  function selection() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '50');
    return params;
  }

  async function load(params = selection()) {
    if (search.disabled) return;
    search.disabled = true;
    output.textContent = 'Consultando programação…';
    try {
      const { schedules, total, nextCursor, asOf } = await api(`${path}?${params}`);
      if (source) source.hidden = Boolean(asOf);
      const rows = schedules.map(item => {
        const evidence = element('details');
        evidence.append(element('summary', item.evidenceReference), element('p', `UUID do risco: ${item.riskId}`), element('p', item.reason),
          element('p', `${item.createdBy} · ${activityDate(item.createdAt)}`));
        if (item.reviewNote) evidence.append(element('p', `${item.reviewedBy} · ${activityDate(item.reviewedAt)} · ${item.reviewNote}`));
        const actions = element('div', undefined, 'filter');
        if (!asOf) actions.append(scheduleDossier(element, item));
        if (!asOf && item.status === 'PENDING' && actor.role === 'risk_reviewer' && actor.id === item.reviewerId && actor.id !== item.createdBy) {
          for (const [decision, label] of [['approve', 'Aprovar programação'], ['reject', 'Rejeitar programação']]) {
            actions.append(button(label, () => openOperationalForm(label, `${schedulePath(item.riskId)}/${encodeURIComponent(item.id)}/review`,
              [{ name: 'note', label: 'Parecer', options: { maxLength: 800 } }], '', { decision })));
          }
        }
        return [item.riskTitle, item.controlCode, item.period, status[item.status], fulfillment[item.fulfillment], evidence, ...(asOf ? [] : [actions])];
      });
      output.replaceChildren(rows.length ? makeTable(['Risco', 'Controle', 'Competência', 'Programação', 'Teste vigente', 'Evidência', ...(asOf ? [] : ['Ações'])], rows)
        : element('p', 'Nenhuma programação registrada no recorte.'));
      output.prepend(element('p', `${total} programações no recorte. ${rows.length} nesta página.`));
      if (asOf) output.prepend(element('p', `Situação registrada até o fim de ${asOf} (UTC).`));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (params.has('cursor')) output.append(button('Primeira página', () => visit()));
      if (nextCursor) output.append(button('Próxima página', () => visit(nextCursor)));
      const download = element('a', 'Baixar programação de testes em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { search.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Programação de testes de controle'));
  if (actor.role === 'risk_owner' && owned.length) {
    const selector = field('risk', 'Risco', { choices: owned.map(risk => [risk.id, risk.title]) });
    source = element('div', undefined, 'filter');
    source.append(selector, button('Propor programação', () => openOperationalForm('Propor programação de teste', schedulePath(selector.querySelector('select').value), [
      { name: 'controlCode', label: 'Código do controle', options: { maxLength: 60 } },
      { name: 'period', label: 'Competência', options: { type: 'month' } },
      { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } },
      { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } },
    ])));
    section.append(source);
  }
  section.append(form, output, renderOverdueSchedules({ api, element, field, makeTable }, fulfillment, data.risks ?? []));
  return section;
}
