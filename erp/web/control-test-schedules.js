export function renderControlTestSchedules({ actor, data, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const search = element('button', 'Consultar programação', 'secondary');
  search.type = 'submit';
  form.append(field('period', 'Competência', { type: 'month', optional: true }), search);
  const status = { PENDING: 'Em revisão', APPROVED: 'Programado', REJECTED: 'Rejeitado' };
  const fulfillment = { NOT_ACTIVE: '—', AWAITING_TEST: 'Aguardando teste', IN_REVIEW: 'Em revisão', REWORK: 'Ajustes solicitados', TEST_REVIEWED: 'Teste revisado' };
  const base = riskId => `/api/governance/risks/${encodeURIComponent(riskId)}/control-test-schedules`;
  const owned = (data.risks ?? []).filter(risk => risk.ownerId === actor.id);
  let loaded = false;

  async function load() {
    if (search.disabled) return;
    search.disabled = true;
    output.textContent = 'Consultando programação…';
    try {
      const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
      const { schedules, truncated } = await api(`/api/governance/control-test-schedules?${params}`);
      const rows = schedules.map(item => {
        const evidence = element('details');
        evidence.append(element('summary', item.evidenceReference), element('p', item.reason),
          element('p', `${item.createdBy} · ${activityDate(item.createdAt)}`));
        if (item.reviewNote) evidence.append(element('p', `${item.reviewedBy} · ${activityDate(item.reviewedAt)} · ${item.reviewNote}`));
        const actions = element('div', undefined, 'filter');
        if (item.status === 'PENDING' && actor.role === 'risk_reviewer' && actor.id === item.reviewerId && actor.id !== item.createdBy) {
          for (const [decision, label] of [['approve', 'Aprovar programação'], ['reject', 'Rejeitar programação']]) {
            actions.append(button(label, () => openOperationalForm(label, `${base(item.riskId)}/${encodeURIComponent(item.id)}/review`,
              [{ name: 'note', label: 'Parecer', options: { maxLength: 800 } }], '', { decision })));
          }
        }
        return [item.riskTitle, item.controlCode, item.period, status[item.status], fulfillment[item.fulfillment], evidence, actions];
      });
      output.replaceChildren(rows.length ? makeTable(['Risco', 'Controle', 'Competência', 'Programação', 'Teste vigente', 'Evidência', 'Ações'], rows)
        : element('p', 'Nenhuma programação registrada no recorte.'));
      if (truncated) output.append(element('p', 'Exibindo as programações mais recentes. Refine a competência para consultar as demais.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { search.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Programação de testes de controle'));
  if (actor.role === 'risk_owner' && owned.length) {
    const selector = field('risk', 'Risco', { choices: owned.map(risk => [risk.id, risk.title]) });
    const source = element('div', undefined, 'filter');
    source.append(selector, button('Propor programação', () => openOperationalForm('Propor programação de teste', base(selector.querySelector('select').value), [
      { name: 'controlCode', label: 'Código do controle', options: { maxLength: 60 } },
      { name: 'period', label: 'Competência', options: { type: 'month' } },
      { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } },
      { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } },
    ])));
    section.append(source);
  }
  section.append(form, output);
  return section;
}
