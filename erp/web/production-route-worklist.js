const labels = { NO_RECORDED_TIME: 'Sem apontamento de tempo', WITH_RECORDED_TIME: 'Com tempo apontado' };

export function renderProductionRouteWorklist({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar etapas', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU do produto', { optional: true, maxLength: 80 }),
    field('status', 'Situação do apontamento', { choices: [['', 'Todas'], ...Object.entries(labels)], optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando etapas das ordens liberadas…';
    try {
      const params = new URLSearchParams();
      for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
      const { steps, truncated } = await api(`/api/production/route-execution/worklist?${params}`);
      output.replaceChildren(steps.length ? makeTable([
        'Ordem', 'Produto', 'Revisão', 'Etapa', 'Minutos previstos', 'Minutos apontados', 'Apontamentos', 'Situação',
      ], steps.map(step => [step.orderId.slice(0, 8).toUpperCase(), step.sku, step.routingRevision,
        `${step.stepSequence} · ${step.description}`, step.plannedMinutes, step.actualMinutes, step.entryCount, labels[step.status]]))
        : element('p', 'Nenhuma etapa nas ordens liberadas para este recorte.'));
      if (truncated) output.append(element('p', 'Exibindo as primeiras 50 etapas. Use os filtros para refinar a consulta.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Apontamentos por etapa das ordens liberadas'), form, output);
  return section;
}
