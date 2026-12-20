export function renderSupplierCorrectiveActions({ api, actor, personas = [], element, button, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/quality/supplier-corrective-actions';
  const panel = element('details', undefined, 'accounting-section');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Ações corretivas de fornecedores'), result);
  const statuses = { ASSIGNED: 'Atribuída', PENDING_REVIEW: 'Em revisão', REWORK: 'Requer nova tratativa', CLOSED: 'Encerrada' };
  const people = new Map(personas.map(person => [person.id, person.name]));
  const actors = personas.filter(person => person.companyId === actor.companyId && person.branchId === actor.branchId
    && person.role === 'quality_operator').map(person => [person.id, person.name]);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loading = false;

  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    result.textContent = 'Consultando ações corretivas…';
    try {
      const { actions, eligibleSamples, truncated } = await api(path);
      result.replaceChildren();
      if (actor.role === 'quality_manager' && actors.length && eligibleSamples.length) {
        result.append(button('Atribuir ação corretiva', () => openOperationalForm('Atribuir ação corretiva', path, [
          { name: 'sampleId', label: 'Amostra rejeitada', options: { choices: eligibleSamples.map(sample => [sample.sampleId,
            `${sample.supplierName} · ${sample.sku} · ${sample.sampleEvidenceReference}`]) } },
          { name: 'assigneeId', label: 'Operador responsável', options: { choices: actors } }, reason,
        ])));
      }
      const rows = actions.map(action => {
        const history = element('details');
        history.append(element('summary', 'Evidências e tratativas'),
          element('p', `${action.sampleEvidenceReference} · Amostra ${action.outsideLimit ? 'fora do limite' : 'rejeitada na revisão'}`),
          element('p', action.reason));
        if (action.treatments.length) history.append(makeTable(['Tratativa', 'Evidência', 'Data', 'Revisão'], action.treatments.map(row => [
          row.description, row.evidenceReference, activityDate(row.recordedAt), row.reviewReason ?? 'Pendente',
        ])));
        if (action.historyTruncated) history.append(element('p', 'Exibindo as tratativas mais recentes.'));
        const controls = element('div', undefined, 'filter');
        if (actor.id === action.assigneeId && actor.role === 'quality_operator' && ['ASSIGNED', 'REWORK'].includes(action.status)) {
          controls.append(button('Registrar tratativa', () => openOperationalForm('Registrar tratativa', `${path}/${action.id}/treat`, [
            { name: 'description', label: 'Descrição da tratativa', options: { maxLength: 400 } },
            { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } },
          ])));
        }
        if (actor.role === 'quality_manager' && action.status === 'PENDING_REVIEW') {
          for (const [decision, label] of [['approve', 'Aprovar e encerrar'], ['rework', 'Pedir nova tratativa']]) {
            controls.append(button(label, () => openOperationalForm(label, `${path}/${action.id}/review`, [reason], '', { decision })));
          }
        }
        return [action.supplierName, action.sku, people.get(action.assigneeId) ?? action.assigneeId, statuses[action.status], history, controls];
      });
      result.append(rows.length ? makeTable(['Fornecedor', 'SKU', 'Responsável', 'Situação', 'Evidências', 'Ações'], rows)
        : element('p', 'Nenhuma ação corretiva neste recorte.'));
      if (truncated) result.append(element('p', 'Exibindo os registros mais recentes.'));
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}
