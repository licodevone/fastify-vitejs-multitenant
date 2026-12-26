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
    field('timingStatus', 'Desvio de tempo', { choices: [['', 'Todos'], ...Object.entries(timingLabels)], optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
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

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando etapas das ordens liberadas…';
    try {
      const params = new URLSearchParams();
      for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
      const query = params.size ? `?${params}` : '';
      const { steps, truncated, timingSummary } = await api(`${path}${query}`);
      output.replaceChildren();
      if (timingSummary.length) output.append(makeTable([
        'Desvio de tempo', 'Etapas no recorte', 'Minutos previstos', 'Minutos apontados', 'Minutos acima do previsto',
      ], timingSummary.map(group => [timingLabels[group.timingStatus], group.stepCount, group.plannedMinutes, group.actualMinutes, group.excessMinutes])));
      output.append(steps.length ? makeTable([
        'Ordem', 'Produto', 'Revisão', 'Etapa', 'Minutos previstos', 'Minutos apontados', 'Apontamentos', 'Situação da etapa', 'Desvio de tempo', 'Ação',
      ], steps.map(step => [orderReference(step.orderId), step.sku, step.routingRevision,
        `${step.stepSequence} · ${step.description}`, step.plannedMinutes, step.actualMinutes, step.entryCount,
        step.lifecycleStatus === 'NOT_STARTED'
          ? readinessLabels[step.canStart ? 'READY_TO_START' : 'WAITING_FOR_PREDECESSOR'] : lifecycleLabels[step.lifecycleStatus],
        step.varianceMinutes === null ? timingLabels[step.timingStatus] : `${timingLabels[step.timingStatus]} · ${step.varianceMinutes} min`, stepAction(step)]))
        : element('p', 'Nenhuma etapa nas ordens liberadas para este recorte.'));
      if (truncated) output.append(element('p', 'Exibindo as primeiras 50 etapas. Use os filtros para refinar a consulta.'));
      const download = element('a', 'Baixar este recorte de etapas em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Etapas das ordens liberadas'), form, output);
  return section;
}
