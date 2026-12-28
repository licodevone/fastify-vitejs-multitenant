const labels = { NO_RECORDED_TIME: 'Sem apontamento de tempo', WITH_RECORDED_TIME: 'Com tempo apontado' };
const lifecycleLabels = { NOT_STARTED: 'Sem início registrado', IN_PROGRESS: 'Em execução', FINISHED: 'Encerrada' };
const readinessLabels = { READY_TO_START: 'Pronta para iniciar', WAITING_FOR_PREDECESSOR: 'Aguardando etapa anterior' };
const timingLabels = { NO_RECORDED_TIME: 'Sem tempo apontado', UNFINISHED: 'Em aberto, dentro do previsto',
  OVER_PLAN: 'Acima do previsto', AT_PLAN: 'Encerrada no previsto', UNDER_PLAN: 'Encerrada abaixo do previsto' };
const path = '/api/production/route-execution/worklist';

export function renderProductionRouteWorklist({ actor, api, element, field, button, makeTable, openOperationalForm }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar etapas', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU do produto', { optional: true, maxLength: 80 }),
    field('orderId', 'Identificador completo da ordem', { optional: true, maxLength: 36 }),
    field('stepSequence', 'Número da etapa', { type: 'number', optional: true, min: 1, max: 50 }),
    field('status', 'Situação do apontamento', { choices: [['', 'Todas'], ...Object.entries(labels)], optional: true }),
    field('lifecycleStatus', 'Situação da etapa', { choices: [['', 'Todas'], ...Object.entries(lifecycleLabels)], optional: true }),
    field('readiness', 'Prontidão para início', { choices: [['', 'Todas'], ...Object.entries(readinessLabels)], optional: true }),
    field('timingStatus', 'Desvio de tempo', { choices: [['', 'Todos'], ...Object.entries(timingLabels)], optional: true }),
    field('minReadyMinutes', 'Espera mínima para iniciar (min)', { type: 'number', optional: true, min: 0, max: 5256000 }),
    field('minRunningMinutes', 'Tempo mínimo em execução (min)', { type: 'number', optional: true, min: 0, max: 5256000 }),
    field('minCompletedMinutes', 'Duração mínima de etapa encerrada (min)', { type: 'number', optional: true, min: 0, max: 5256000 }),
    field('maxCompletedMinutes', 'Duração máxima de etapa encerrada (min)', { type: 'number', optional: true, min: 0, max: 5256000 }),
    field('finishedFrom', 'Encerramento a partir de (UTC)', { type: 'date', optional: true }),
    field('finishedTo', 'Encerramento até (UTC)', { type: 'date', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  output.tabIndex = -1;
  let loaded = false;

  function orderReference(orderId) {
    const reference = element('details');
    reference.append(element('summary', orderId.slice(0, 8).toUpperCase()), element('p', orderId));
    return reference;
  }

  function stepAction(step) {
    if (actor.role !== 'production_operator') return '—';
    const action = step.canStart ? 'start' : step.lifecycleStatus === 'IN_PROGRESS' ? 'finish' : null;
    if (!action) return '—';
    const title = action === 'start' ? 'Iniciar etapa' : 'Encerrar etapa';
    const path = `/api/production/orders/${encodeURIComponent(step.orderId)}/route-execution/steps/${step.stepSequence}/actions/${action}`;
    return button(title, () => openOperationalForm(title, path,
      [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }], `${step.sku} · Etapa ${step.stepSequence} · ${step.description}`));
  }

  function selection() {
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    return params;
  }

  async function load(params = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando etapas das ordens liberadas…';
    try {
      const query = params.size ? `?${params}` : '';
      const { steps, nextCursor, timingSummary } = await api(`${path}${query}`);
      const showWait = params.has('minReadyMinutes');
      const showRun = params.has('minRunningMinutes');
      const showDuration = params.has('minCompletedMinutes') || params.has('maxCompletedMinutes')
        || params.has('finishedFrom') || params.has('finishedTo');
      output.replaceChildren();
      if (timingSummary.length) output.append(makeTable([
        'Desvio de tempo', 'Etapas no recorte', 'Minutos previstos', 'Minutos apontados', 'Minutos acima do previsto',
      ], timingSummary.map(group => [timingLabels[group.timingStatus], group.stepCount, group.plannedMinutes, group.actualMinutes, group.excessMinutes])));
      output.append(steps.length ? makeTable([
        'Ordem', 'Produto', 'Revisão', 'Etapa', 'Minutos previstos', 'Minutos apontados', 'Apontamentos', 'Situação da etapa', 'Desvio de tempo',
        ...(showWait ? ['Pronta desde (UTC)', 'Minutos em espera'] : []),
        ...(showRun || showDuration ? ['Iniciada em (UTC)'] : []),
        ...(showRun ? ['Minutos em execução'] : []),
        ...(showDuration ? ['Encerrada em (UTC)', 'Duração (min)'] : []), 'Ação',
      ], steps.map(step => [orderReference(step.orderId), step.sku, step.routingRevision,
        `${step.stepSequence} · ${step.description}`, step.plannedMinutes, step.actualMinutes, step.entryCount,
        step.lifecycleStatus === 'NOT_STARTED'
          ? readinessLabels[step.canStart ? 'READY_TO_START' : 'WAITING_FOR_PREDECESSOR'] : lifecycleLabels[step.lifecycleStatus],
        step.varianceMinutes === null ? timingLabels[step.timingStatus] : `${timingLabels[step.timingStatus]} · ${step.varianceMinutes} min`,
        ...(showWait ? [new Date(step.readySince).toLocaleString('pt-BR', { timeZone: 'UTC' }), step.readyMinutes] : []),
        ...(showRun || showDuration ? [step.startedAt ? new Date(step.startedAt).toLocaleString('pt-BR', { timeZone: 'UTC' }) : '—'] : []),
        ...(showRun ? [step.runningMinutes] : []),
        ...(showDuration ? [step.finishedAt ? new Date(step.finishedAt).toLocaleString('pt-BR', { timeZone: 'UTC' }) : '—',
          step.completedMinutes ?? '—'] : []),
        stepAction(step)]))
        : element('p', 'Nenhuma etapa nas ordens liberadas para este recorte.'));
      const controls = element('div', undefined, 'filter');
      const download = element('a', 'Baixar esta página de etapas em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      controls.append(download);
      if (params.has('cursor')) controls.append(button('Primeira página', async () => {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        await load(first);
        output.focus();
      }));
      if (nextCursor) controls.append(button('Próxima página', async () => {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        await load(next);
        output.focus();
      }));
      output.append(controls);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Etapas das ordens liberadas'), form, output);
  return section;
}
