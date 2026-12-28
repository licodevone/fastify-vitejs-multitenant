const utcFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'UTC' });
const utc = timestamp => `${utcFormatter.format(new Date(timestamp))} UTC`;

export function renderEvidenceAttestations(wavePath, { api, actor, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/evidence-attestations`;
  const panel = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Pendente', CONFIRMED: 'Conferida', RETURNED: 'Devolvida' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar conferências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação da conferência', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('reviewedFrom', 'Parecer a partir de (UTC)', { type: 'date', optional: true }),
    field('reviewedTo', 'Parecer até (UTC)', { type: 'date', optional: true }), submit);
  panel.append(element('summary', 'Conferências do dossiê'), form, output);
  let loading = false;
  let loaded = false;

  async function load(params = new URLSearchParams()) {
    if (loading) return;
    loading = submit.disabled = true;
    output.textContent = 'Consultando conferências…';
    try {
      const query = params.size ? `?${params}` : '';
      const { attestations, nextCursor, hasPending, latestConfirmedId, filteredCount } = await api(path + query);
      const toolbar = element('div', undefined, 'filter');
      if (actor.role === 'rollout_planner' && !hasPending) {
        toolbar.append(button('Enviar dossiê para conferência', () => openOperationalForm('Enviar dossiê para conferência', path, [reason],
          'O ERP registra uma cópia das evidências e lacunas atuais da onda para revisão.')));
      }
      const rows = attestations.map(item => {
        const itemPath = `${path}/${encodeURIComponent(item.id)}`;
        const actions = element('div', undefined, 'filter');
        const download = element('a', 'Baixar retrato JSON');
        download.href = `${itemPath}?download=1`;
        actions.append(download, renderEvidenceComparison(itemPath, item, item.id === latestConfirmedId, { api, element }));
        actions.append(...evidenceAttestationReviewActions(itemPath, item, { actor, button, openOperationalForm }));
        return [activityDate(item.createdAt), item.createdBy, item.reason, item.gaps.length,
          labels[item.status], item.reviewedAt ? utc(item.reviewedAt) : '—', item.reviewedBy ?? '—', item.reviewReason ?? '—', actions];
      });
      output.replaceChildren(toolbar);
      if (filteredCount !== undefined) output.append(element('p', `Total de conferências no período: ${filteredCount}`));
      output.append(rows.length ? makeTable(['Data do envio', 'Solicitante', 'Justificativa', 'Lacunas no retrato', 'Estado',
        'Data do parecer', 'Revisor', 'Parecer', 'Ações'], rows) : element('p', 'Nenhuma conferência neste recorte.'));
      const navigation = element('div', undefined, 'filter');
      if (params.has('cursor')) {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        navigation.append(button('Primeira página', () => load(first)));
      }
      if (nextCursor) {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        navigation.append(button('Próximas conferências', () => load(next)));
      }
      const file = element('a', 'Baixar página de conferências em JSON', 'secondary');
      file.href = `${path}/export${query}`;
      navigation.append(file);
      output.append(navigation);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = submit.disabled = false; }
  }
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    void load(params);
  });
  return panel;
}
export const sectionLabels = {
  WAVE: 'Estado e histórico da onda', CHECKLIST: 'Checklist', PARALLEL_RUN: 'Operação paralela e critérios de corte',
  REHEARSALS: 'Ensaios', CUTOVER_WINDOWS: 'Janelas de corte', SUPPORT: 'Suporte',
  EXCEPTIONS: 'Interrupção e retomada', SUMMARY: 'Resumo das ocorrências e dos ensaios',
};

const gapLabels = {
  CHECKLIST_INCOMPLETE: 'Checklist incompleto',
  CUTOVER_AUTHORIZATION_MISSING: 'Autorização de corte pendente',
  CONFIRMED_REHEARSAL_MISSING: 'Ensaio confirmado pendente',
  CONFIRMED_WINDOW_MISSING: 'Janela de corte confirmada pendente',
  SEVERE_ISSUES_OPEN: 'Ocorrências graves abertas',
  INTERRUPTION_IN_EFFECT: 'Interrupção em vigor',
};

function renderGapChanges(title, gaps, element) {
  const section = element('div');
  const list = element('ul');
  list.append(...gaps.map(gap => element('li', gapLabels[gap] ?? gap)));
  section.append(element('h4', title), list);
  return section;
}

export function evidenceAttestationReviewActions(path, attestation, { actor, button, openOperationalForm }) {
  if (actor.role !== 'rollout_approver' || attestation.status !== 'PENDING' || attestation.createdBy === actor.id) return [];
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  return [['confirm', 'Confirmar conferência'], ['return', 'Devolver']].map(([decision, label]) =>
    button(label, () => openOperationalForm(label, `${path}/review`, [reason],
      'A decisão registra a revisão do retrato das evidências e das lacunas.', { decision })));
}

function renderSectionChanges(section, element) {
  const kinds = { ADDED: 'Incluído', REMOVED: 'Removido', CHANGED: 'Alterado',
    ENTERED_PAGE: 'Entrou na página', LEFT_PAGE: 'Saiu da página' };
  const criteria = { TRAINING: 'Treinamento', MIGRATION: 'Migração', RECONCILIATION: 'Reconciliação', ROLLBACK: 'Plano de retorno' };
  const facts = { baselineCount: 'Registros de origem', restoredCount: 'Registros restaurados',
    targetMinutes: 'Prazo em minutos', elapsedMinutes: 'Tempo em minutos', restoredWithinTarget: 'Restauração no prazo',
    startsAt: 'Início', endsAt: 'Término', communicatedAt: 'Comunicado em', category: 'Categoria', severity: 'Gravidade',
    revision: 'Revisão', legacyReference: 'Referência do legado', erpReference: 'Referência do ERP' };
  const format = value => typeof value === 'boolean' ? (value ? 'Sim' : 'Não') : value;
  const snapshot = row => row ? [row.reference, row.status, ...Object.entries(row.details ?? {}).map(([field, value]) =>
    `${facts[field] ?? field}: ${format(value)}`)].filter(Boolean).join(' · ') || 'Sem referência' : 'Ausente da página';
  const notes = element('details');
  const list = element('ul');
  list.append(...section.changes.map(change => {
    const item = element('li',
      `${criteria[change.id] ?? change.id} · ${kinds[change.kind]} · Antes: ${snapshot(change.before)} · Atual: ${snapshot(change.after)}`);
    for (const [caption, row] of [['Métricas no retrato anterior', change.before], ['Métricas no retrato atual', change.after]]) {
      if (!row?.checks?.length) continue;
      const metrics = element('ul');
      metrics.append(...row.checks.map(check => element('li',
        `${check.metric} · Legado: ${check.legacyCount} · ERP: ${check.erpCount} · Diferença: ${check.difference}`)));
      item.append(element('p', caption), metrics);
      if (row.checksTruncated) item.append(element('p', `Exibindo as primeiras ${row.checks.length} métricas do retrato.`));
    }
    return item;
  }));
  notes.append(element('summary', `${sectionLabels[section.section]} · ${section.changeCount} diferença(s) na comparação`), list);
  if (section.truncated) notes.append(element('p', `Exibindo as primeiras ${section.changes.length} diferenças.`));
  return notes;
}

function renderValueChanges(title, changes, labels, element) {
  const statuses = { DRAFT: 'Rascunho', APPROVED: 'Aprovada', IN_PROGRESS: 'Em execução', PAUSED: 'Pausada',
    CONCLUDED: 'Concluída', INTERRUPT: 'Interrupção', CONTINUE: 'Retomada' };
  const value = item => item == null ? 'Sem evidência' : typeof item === 'boolean' ? (item ? 'Sim' : 'Não') : statuses[item] ?? item;
  const section = element('div');
  const list = element('dl');
  for (const change of changes) {
    list.append(element('dt', labels[change.field] ?? change.field),
      element('dd', `Antes: ${value(change.before)} · Atual: ${value(change.after)}`));
  }
  section.append(element('h4', title), list);
  return section;
}

export function renderEvidenceChanges(comparison, element) {
  const changes = [];
  if (comparison.changedSections.length) changes.push(element('p', `Seções alteradas: ${comparison.changedSections.map(key => sectionLabels[key]).join(', ')}.`));
  if (comparison.addedGaps.length) changes.push(renderGapChanges('Lacunas novas', comparison.addedGaps, element));
  if (comparison.resolvedGaps.length) changes.push(renderGapChanges('Lacunas resolvidas', comparison.resolvedGaps, element));
  if (comparison.partialSections.length) changes.push(element('p',
    `Histórico paginado em ${comparison.partialSections.map(key => sectionLabels[key]).join(', ')}. A comparação cobre as páginas disponíveis.`));
  if (comparison.summaryChanges?.length) changes.push(renderValueChanges('Indicadores alterados', comparison.summaryChanges, {
    openIssues: 'Ocorrências abertas', openSevereIssues: 'Ocorrências graves abertas', confirmedRehearsal: 'Ensaio confirmado',
  }, element));
  if (comparison.milestoneChanges?.length) changes.push(renderValueChanges('Marcos da virada alterados', comparison.milestoneChanges, {
    waveStatus: 'Situação da onda', plannedStartDate: 'Data planejada de início', authorizationId: 'ID da autorização de virada',
    effectiveWindowId: 'ID da janela vigente', effectiveDecision: 'Decisão vigente', effectiveDecisionId: 'ID da decisão vigente',
  }, element));
  changes.push(...(comparison.sectionChanges ?? []).map(section => renderSectionChanges(section, element)));
  return changes;
}

export function renderEvidenceComparison(path, attestation, open, { api, element, snapshotLabel = 'retrato' }) {
  const details = element('details');
  const title = element('summary', `Comparar ${snapshotLabel} com o dossiê atual`);
  const output = element('div');
  const comparisonPath = `${path}/comparison`;
  output.setAttribute('aria-live', 'polite');
  details.append(title, output);
  let loading = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || loading) return;
    loading = true;
    output.textContent = 'Comparando o retrato com as evidências atuais…';
    try {
      const { comparison } = await api(comparisonPath);
      const label = { CURRENT: 'Retrato atualizado', OUTDATED: attestation.status === 'CONFIRMED' ? 'Conferência desatualizada' : 'Retrato desatualizado',
        INDETERMINATE: 'Comparação parcial' }[comparison.status];
      title.textContent = `Comparar ${snapshotLabel} · ${label}`;
      output.replaceChildren(element('p', label));
      if (comparison.provenance) {
        const { capturedBy, capturedAt, reviewedBy, reviewedAt, comparisonStartedAt } = comparison.provenance;
        output.append(element('p', `Retrato capturado por ${capturedBy} em ${utc(capturedAt)}.`));
        if (reviewedAt) output.append(element('p', `Revisão registrada por ${reviewedBy} em ${utc(reviewedAt)}.`));
        output.append(element('p', `Leitura da comparação iniciada em ${utc(comparisonStartedAt)}.`));
      }
      output.append(...renderEvidenceChanges(comparison, element));
      const download = element('a', 'Baixar comparação em JSON');
      download.href = `${comparisonPath}/export`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  details.open = open;
  return details;
}
