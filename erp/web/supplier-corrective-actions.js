export function renderSupplierCorrectiveActions({ api, actor, personas = [], element, button, field, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/quality/supplier-corrective-actions';
  const panel = element('details', undefined, 'accounting-section');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const statuses = { ASSIGNED: 'Atribuída', PENDING_REVIEW: 'Em revisão', REWORK: 'Requer nova tratativa', CLOSED: 'Encerrada' };
  const deadlines = { OVERDUE: 'Vencida', DUE_TODAY: 'Vence hoje', UPCOMING: 'A vencer', NO_DEADLINE: 'Sem prazo', CLOSED: 'Encerrada' };
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ações', 'secondary');
  submit.type = 'submit';
  const people = new Map(personas.map(person => [person.id, person.name]));
  const actors = personas.filter(person => person.companyId === actor.companyId && person.branchId === actor.branchId
    && person.role === 'quality_operator').map(person => [person.id, person.name]);
  filters.append(field('deadline', 'Situação do prazo', { choices: [['ALL', 'Todas'], ...Object.entries(deadlines)] }),
    field('status', 'Situação da tratativa', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }));
  if (actor.role !== 'quality_operator' && actors.length) {
    filters.append(field('assigneeId', 'Responsável', { choices: [['', 'Todos'], ...actors], optional: true }));
  }
  filters.append(field('sku', 'SKU completo', { optional: true, maxLength: 120 }),
    field('purchaseId', 'UUID da compra', { optional: true, maxLength: 36 }),
    field('sampleId', 'UUID da amostra', { optional: true, maxLength: 36 }), submit);
  panel.append(element('summary', 'Ações corretivas de fornecedores'), filters, result);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loading = false;

  async function load() {
    if (!panel.open || loading) return;
    loading = true;
    submit.disabled = true;
    result.textContent = 'Consultando ações corretivas…';
    try {
      const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      const { actions, eligibleSamples, businessDate, truncated } = await api(`${path}?${params}`);
      const queueDownload = element('a', 'Baixar fila de ações corretivas em JSON', 'secondary');
      queueDownload.href = `${path}/export?${params}`;
      result.replaceChildren(element('p', `Data local da filial: ${businessDate}`), queueDownload);
      if (actor.role === 'quality_manager' && actors.length && eligibleSamples.length) {
        result.append(button('Atribuir ação corretiva', () => openOperationalForm('Atribuir ação corretiva', path, [
          { name: 'sampleId', label: 'Amostra rejeitada', options: { choices: eligibleSamples.map(sample => [sample.sampleId,
            `${sample.supplierName} · ${sample.sku} · ${sample.sampleEvidenceReference}`]) } },
          { name: 'assigneeId', label: 'Operador responsável', options: { choices: actors } },
          { name: 'dueOn', label: 'Prazo opcional da ação', options: { type: 'date', optional: true } }, reason,
        ])));
      }
      const rows = actions.map(action => {
        const history = element('details');
        const dossierBody = element('div');
        const dossierPath = `${path}/${encodeURIComponent(action.id)}/dossier`;
        history.append(element('summary', 'Dossiê da ação'), dossierBody);
        dossierBody.setAttribute('aria-live', 'polite');
        let dossierLoading = false;
        history.addEventListener('toggle', async () => {
          if (!history.open || dossierLoading) return;
          dossierLoading = true;
          dossierBody.textContent = 'Consultando dossiê…';
          try {
            const { dossier } = await api(dossierPath);
            const { sample, retention } = dossier;
            const download = element('a', 'Baixar dossiê em JSON');
            download.href = `${dossierPath}?download=1`;
            dossierBody.replaceChildren(
              element('p', dossier.action.reason),
              element('p', `UUID da compra: ${retention.purchaseId}`),
              element('p', `UUID da amostra: ${sample.id}`),
              makeTable(['Registro', 'Evidência', 'Situação'], [
                [`Amostra ${sample.revision}`, sample.evidenceReference, 'Rejeitada na revisão'],
                [`Recebimento ${retention.receiptId}`, retention.evidenceReference, retention.status === 'RELEASED' ? 'Liberado' : 'Retido'],
              ]),
              element('p', `${sample.defectiveCount} defeitos em ${sample.sampleSize} unidades · limite ${sample.maxDefective} · ${sample.method}`),
              element('p', sample.reviewReason), download,
            );
            if (dossier.action.treatments.length) dossierBody.append(makeTable(['Tratativa', 'Evidência', 'Data', 'Revisão'], dossier.action.treatments.map(row => [
              row.description, row.evidenceReference, activityDate(row.recordedAt), row.reviewReason ?? 'Pendente',
            ])));
            if (dossier.historyTruncated) dossierBody.append(element('p', 'Exibindo as 100 tratativas mais recentes.'));
          } catch (error) { dossierBody.textContent = error.message; }
          finally { dossierLoading = false; }
        });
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
        return [action.supplierName, action.sku, people.get(action.assigneeId) ?? action.assigneeId, statuses[action.status],
          [action.dueOn, deadlines[action.deadline]].filter(Boolean).join(' · '), history, controls];
      });
      result.append(rows.length ? makeTable(['Fornecedor', 'SKU', 'Responsável', 'Situação', 'Prazo', 'Evidências', 'Ações'], rows)
        : element('p', 'Nenhuma ação corretiva neste recorte.'));
      if (truncated) result.append(element('p', 'Exibindo os primeiros 100 registros do recorte.'));
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; submit.disabled = false; }
  }
  panel.addEventListener('toggle', () => { void load(); });
  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  return panel;
}
