export function renderControlTestRecurrences({ actor, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const registryPath = '/api/governance/control-test-recurrences';
  const base = riskId => `/api/governance/risks/${encodeURIComponent(riskId)}/control-test-recurrences`;
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar recorrências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação da recorrência', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('riskId', 'UUID do risco', { optional: true, maxLength: 36 }),
    field('controlCode', 'Código do controle', { optional: true, maxLength: 60 }),
    field('intervalMonths', 'Cadência da recorrência', { optional: true, choices: [
      ['', 'Todas'], ['1', 'Mensal'], ['3', 'Trimestral'], ['6', 'Semestral'], ['12', 'Anual'],
    ] }), field('occurrencePeriod', 'Competência de uma ocorrência', { optional: true, type: 'month' }), submit);
  let loaded = false;

  function selection() {
    const params = new URLSearchParams([['limit', '50']]);
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    return params;
  }

  async function load(params = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = `?${params}`;
    output.textContent = 'Consultando recorrências…';
    try {
      const [{ recurrences, total, nextCursor }, { schedules, truncated: anchorsTruncated }] = await Promise.all([
        api(`${registryPath}${query}`),
        actor.role === 'risk_owner' ? api('/api/governance/control-test-schedules') : { schedules: [] },
      ]);
      output.replaceChildren();
      const anchors = schedules.filter(schedule => schedule.status === 'APPROVED' && schedule.ownerId === actor.id);
      if (anchors.length) {
        const sources = field('anchor', 'Programação-base aprovada', { choices: anchors.map(item => [
          item.id, `${item.riskTitle} · ${item.controlCode} · ${item.period}`,
        ]) });
        const controls = element('div', undefined, 'filter');
        controls.append(sources, button('Propor recorrência', () => {
          const anchor = anchors.find(item => item.id === sources.querySelector('select').value);
          openOperationalForm('Propor recorrência de teste', base(anchor.riskId), [
            { name: 'intervalMonths', label: 'Intervalo em meses (1, 3, 6 ou 12)', options: { type: 'number', min: 1, max: 12 } },
            { name: 'endsIn', label: 'Última competência da regra', options: { type: 'month' } },
            { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } },
          ], 'A base continua na competência original. A geração produz uma programação em revisão para a competência escolhida.',
          { scheduleId: anchor.id });
        }));
        output.append(controls);
      }
      if (anchorsTruncated) output.append(element('p', 'O seletor inclui as programações aprovadas entre as 100 mais recentes da filial.'));
      const rows = recurrences.map(rule => {
        const actions = element('div', undefined, 'filter');
        const path = `${base(rule.riskId)}/${encodeURIComponent(rule.id)}`;
        if (rule.status === 'PENDING' && actor.role === 'risk_reviewer' && actor.id === rule.reviewerId && actor.id !== rule.createdBy) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) actions.append(button(label,
            () => openOperationalForm(`${label} recorrência`, `${path}/review`,
              [{ name: 'note', label: 'Parecer', options: { maxLength: 800 } }], '', { decision })));
        }
        if (rule.status === 'APPROVED' && actor.role === 'risk_owner' && actor.id === rule.ownerId) {
          actions.append(button('Gerar programação', () => openOperationalForm('Gerar programação de teste', `${path}/generate`,
            [{ name: 'period', label: 'Competência a gerar', options: { type: 'month', max: rule.endsIn } }])),
          renderControlTestBatch(path, rule, { api, element, button, field, makeTable }));
        }
        const evidence = element('details');
        evidence.append(element('summary', rule.evidenceReference), element('p', `${rule.reason} · ${rule.createdBy} · ${activityDate(rule.createdAt)}`));
        if (rule.reviewNote) evidence.append(element('p', `${rule.reviewNote} · ${rule.reviewedBy} · ${activityDate(rule.reviewedAt)}`));
        return [rule.riskTitle, rule.controlCode, rule.startsIn, rule.endsIn, rule.intervalMonths, labels[rule.status], evidence, actions];
      });
      output.append(rows.length ? makeTable(['Risco', 'Controle', 'Competência-base', 'Última competência', 'Intervalo em meses',
        'Situação', 'Evidência e decisão', 'Ações'], rows) : element('p', 'Nenhuma recorrência neste recorte da filial.'));
      output.append(element('p', `${total} recorrências no recorte.`));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (params.has('cursor')) output.append(button('Primeira página', () => visit()));
      if (nextCursor) output.append(button('Próxima página', () => visit(nextCursor)));
      const download = element('a', 'Baixar recorrências em JSON', 'secondary');
      download.href = `${registryPath}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });
  section.append(element('summary', 'Recorrência de testes de controle'));
  if (actor.role === 'risk_owner') section.append(renderBranchControlTestBatch({ api, element, button, field, makeTable }));
  section.append(form, output);
  return section;
}

function renderBranchControlTestBatch({ api, element, button, field, makeTable }) {
  const path = '/api/governance/control-test-recurrences/branch-batch';
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar competência', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência', { type: 'month' }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const messages = { READY: 'A gerar', CREATED: 'Gerada para revisão', EXISTING: 'Já gerada', CONFLICT: 'Programação existente fora da regra' };
  let loading = false;

  async function run(values, generate = false) {
    if (loading) return;
    loading = true;
    submit.disabled = true;
    form.elements.period.disabled = true;
    result.textContent = generate ? 'Gerando programações…' : 'Consultando programações…';
    try {
      const { occurrences, nextCursor, summary } = generate ? await api(path, values, crypto.randomUUID())
        : await api(`${path}?${new URLSearchParams(values)}`);
      result.replaceChildren(occurrences.length ? makeTable(['Risco', 'Controle', 'Situação'],
        occurrences.map(row => [row.riskTitle, row.controlCode, messages[row.status]]))
        : element('p', 'Nenhuma ocorrência entre os riscos atribuídos nesta competência.'));
      if (occurrences.some(row => row.status === 'READY')) {
        result.append(button('Gerar programações desta página', () => run(values, true)));
      }
      if (summary) {
        result.prepend(makeTable(['Total da competência', 'A gerar', 'Já geradas', 'Conflitos'],
          [[summary.total, summary.ready, summary.existing, summary.conflict]]));
        const download = element('a', 'Baixar prévia desta página em JSON', 'secondary');
        download.href = `${path}?${new URLSearchParams({ ...values, download: '1' })}`;
        result.append(download);
      } else {
        result.append(button('Atualizar prévia', () => run(values)));
      }
      if (values.cursor) result.append(button('Primeira página', () => run({ period: values.period })));
      if (nextCursor) result.append(button('Ver próximas recorrências', () => run({ period: values.period, cursor: nextCursor })));
    } catch (error) { result.textContent = error.message; }
    finally {
      loading = false;
      submit.disabled = false;
      form.elements.period.disabled = false;
    }
  }

  form.addEventListener('input', () => result.replaceChildren());
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(Object.fromEntries(new FormData(form)));
  });
  details.append(element('summary', 'Programações por competência dos riscos atribuídos'), form, result);
  return details;
}

function renderControlTestBatch(path, rule, { api, element, button, field, makeTable }) {
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Pré-visualizar', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Primeira competência', { type: 'month', max: rule.endsIn }),
    field('to', 'Última competência', { type: 'month', max: rule.endsIn }), submit);
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const labels = { READY: 'A gerar', CREATED: 'Gerada para revisão', EXISTING: 'Já gerada', CONFLICT: 'Programação existente fora da regra' };
  let version = 0;

  function show(occurrences) {
    result.replaceChildren(occurrences.length ? makeTable(['Competência', 'Situação'],
      occurrences.map(row => [row.period, labels[row.status]])) : element('p', 'Nenhuma ocorrência no intervalo informado.'));
  }

  form.addEventListener('input', () => {
    version++;
    result.replaceChildren();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    const current = ++version;
    const values = Object.fromEntries(new FormData(form));
    result.textContent = 'Consultando competências…';
    try {
      const { occurrences } = await api(`${path}/batch?${new URLSearchParams(values)}`);
      if (current !== version) return;
      show(occurrences);
      if (occurrences.some(row => row.status === 'READY')) {
        const confirm = button('Gerar programações em lote', async () => {
          confirm.disabled = true;
          submit.disabled = true;
          const dateInputs = form.querySelectorAll('input');
          for (const dateInput of dateInputs) dateInput.disabled = true;
          try {
            const batch = await api(`${path}/batch`, values, crypto.randomUUID());
            if (current === version) show(batch.occurrences);
          } catch (error) {
            if (current === version) result.append(element('p', error.message));
          } finally {
            submit.disabled = false;
            confirm.disabled = false;
            for (const dateInput of dateInputs) dateInput.disabled = false;
          }
        });
        result.append(confirm);
      }
    } catch (error) {
      if (current === version) result.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  details.append(element('summary', 'Gerar por intervalo'), form, result);
  return details;
}
