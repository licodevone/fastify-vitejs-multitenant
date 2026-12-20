export function renderControlTestRecurrences({ actor, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const base = riskId => `/api/governance/risks/${encodeURIComponent(riskId)}/control-test-recurrences`;
  let loaded = false;
  let loading = false;

  section.addEventListener('toggle', async () => {
    if (!section.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando recorrências…';
    try {
      const [{ recurrences, truncated }, { schedules, truncated: anchorsTruncated }] = await Promise.all([
        api('/api/governance/control-test-recurrences'),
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
            [{ name: 'period', label: 'Competência a gerar', options: { type: 'month', max: rule.endsIn } }])));
        }
        const evidence = element('details');
        evidence.append(element('summary', rule.evidenceReference), element('p', `${rule.reason} · ${rule.createdBy} · ${activityDate(rule.createdAt)}`));
        if (rule.reviewNote) evidence.append(element('p', `${rule.reviewNote} · ${rule.reviewedBy} · ${activityDate(rule.reviewedAt)}`));
        return [rule.riskTitle, rule.controlCode, rule.startsIn, rule.endsIn, rule.intervalMonths, labels[rule.status], evidence, actions];
      });
      output.append(rows.length ? makeTable(['Risco', 'Controle', 'Competência-base', 'Última competência', 'Intervalo em meses',
        'Situação', 'Evidência e decisão', 'Ações'], rows) : element('p', 'Nenhuma recorrência registrada nesta filial.'));
      if (truncated) output.append(element('p', 'Exibindo as recorrências mais recentes.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  section.append(element('summary', 'Recorrência de testes de controle'), output);
  return section;
}
