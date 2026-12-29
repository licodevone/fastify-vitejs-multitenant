import { renderEvidenceChanges } from './rollout-evidence-attestations.js';

const gapLabels = {
  CHECKLIST_INCOMPLETE: 'Checklist sem todas as referências de evidência',
  CUTOVER_AUTHORIZATION_MISSING: 'Autorização interna de corte ainda ausente',
  CONFIRMED_REHEARSAL_MISSING: 'Ensaio de implantação e retorno sem confirmação',
  CONFIRMED_WINDOW_MISSING: 'Janela de corte e comunicação sem confirmação',
  SEVERE_ISSUES_OPEN: 'Há ocorrências graves pendentes de encerramento',
  INTERRUPTION_IN_EFFECT: 'A última decisão confirmada indica interrupção',
};

const acceptanceBlockers = {
  ...gapLabels,
  WAVE_NOT_CONCLUDED: 'A onda ainda não foi concluída',
  CONFIRMED_ATTESTATION_MISSING: 'Falta uma conferência confirmada',
  CONFIRMED_ATTESTATION_OUTDATED: 'As evidências mudaram desde a última conferência confirmada',
  CONFIRMED_ATTESTATION_INDETERMINATE: 'O retrato ou o histórico atual contém seções parciais',
  ATTESTATION_REVIEW_PENDING: 'Há uma conferência em revisão',
  LATEST_ATTESTATION_RETURNED: 'A conferência mais recente foi devolvida',
};

const acceptanceValidityLabels = {
  CURRENT: 'Vigente',
  OUTDATED: 'Evidências alteradas',
  INDETERMINATE: 'Vigência indeterminada',
  BLOCKED: 'Vigência bloqueada',
  REACCEPTANCE_REQUIRED: 'Nova conferência aguarda aceite',
  SUPERSEDED: 'Substituído por aceite posterior',
};

export function renderBranchPilotAcceptances({ api, button, element, field, makeTable, activityDate, waveStatuses }) {
  const path = '/api/rollout/pilot-acceptances';
  const labels = { ...acceptanceValidityLabels, READY_FOR_ACCEPTANCE: 'Pronta para aceite', BLOCKED: 'Aceite bloqueado' };
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar aceites', 'secondary');
  submit.type = 'submit';
  const acceptanceChoices = Object.entries(labels).filter(([code]) => code !== 'SUPERSEDED');
  form.append(field('waveStatus', 'Situação da onda', { optional: true, choices: [['', 'Todas'], ...Object.entries(waveStatuses)] }),
    field('waveId', 'UUID da onda', { optional: true, maxLength: 36 }),
    field('createdFrom', 'Criação a partir de (UTC)', { type: 'date', optional: true }),
    field('createdTo', 'Criação até (UTC)', { type: 'date', optional: true }),
    field('concludedFrom', 'Conclusão a partir de (UTC)', { type: 'date', optional: true }),
    field('concludedTo', 'Conclusão até (UTC)', { type: 'date', optional: true }),
    field('acceptedFrom', 'Último aceite a partir de (UTC)', { type: 'date', optional: true }),
    field('acceptedTo', 'Último aceite até (UTC)', { type: 'date', optional: true }),
    field('confirmedFrom', 'Última conferência confirmada a partir de (UTC)', { type: 'date', optional: true }),
    field('confirmedTo', 'Última conferência confirmada até (UTC)', { type: 'date', optional: true }),
    field('acceptanceStatus', 'Situação atual do aceite', { optional: true, choices: [['', 'Todas'], ...acceptanceChoices] }),
    field('blocker', 'Impedimento atual do aceite', { optional: true, choices: [['', 'Todos'], ...Object.entries(acceptanceBlockers)] }),
    field('minimumPendingDays', 'Dias completos após a conclusão sem primeiro aceite',
      { type: 'number', min: 0, max: 3650, optional: true }),
    field('minimumReacceptanceDays', 'Dias completos desde a nova conferência sem aceite',
      { type: 'number', min: 0, max: 3650, optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Conferindo os aceites da filial…';
    try {
      const report = await api(`${path}?${query}`);
      const download = element('a', 'Baixar página de aceites em JSON', 'secondary');
      download.href = `${path}/export?${query}`;
      const count = report.scannedCount === undefined ? `${report.filteredCount} onda(s) no filtro.`
        : `${report.filteredCount} onda(s) no recorte inicial. Nesta página, ${report.entries.length} de ${report.scannedCount} onda(s) examinada(s) correspondem aos filtros do aceite.`;
      output.replaceChildren(element('p', count));
      if (report.entries.length) {
        const showPendingAge = report.filters.minimumPendingDays !== undefined;
        const hasConclusionFilter = report.filters.concludedFrom !== undefined || report.filters.concludedTo !== undefined;
        const showConclusion = showPendingAge || hasConclusionFilter;
        const showReacceptanceAge = report.filters.minimumReacceptanceDays !== undefined;
        const showConfirmation = showReacceptanceAge || report.filters.confirmedFrom !== undefined || report.filters.confirmedTo !== undefined;
        const counts = Object.entries(report.pageSummary).filter(([, count]) => count > 0);
        output.append(makeTable(['Situação do aceite nesta página', 'Ondas'], counts.map(([status, count]) => [labels[status], count])));
        const blockers = Object.entries(report.pageBlockers).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
        if (blockers.length) {
          output.append(makeTable(['Impedimento nesta página', 'Ondas'], blockers.map(([code, count]) => [acceptanceBlockers[code] ?? code, count])));
        }
        output.append(makeTable(['Onda', 'Criação', 'Situação da onda', 'Aceite interno', 'Último parecer',
          ...(showConclusion ? [hasConclusionFilter ? 'Conclusão (UTC)' : 'Conclusão'] : []),
          ...(showPendingAge ? ['Dias sem aceite'] : []),
          ...(showConfirmation ? ['Confirmação (UTC)'] : []),
          ...(showReacceptanceAge ? ['Dias sem novo aceite'] : []), 'Impedimentos', 'Prontidão em JSON'], report.entries.map(row => {
            const link = element('a', 'Baixar prontidão');
            link.href = `/api/rollout/waves/${encodeURIComponent(row.waveId)}/pilot-acceptance-readiness?detail=1&acceptanceDiagnosis=1&download=1`;
            link.setAttribute('aria-label', `Baixar prontidão de ${row.waveName} em JSON`);
            return [row.waveName, activityDate(row.createdAt), waveStatuses[row.waveStatus], labels[row.status], row.acceptedAt ? activityDate(row.acceptedAt) : '—',
              ...(showConclusion ? [hasConclusionFilter ? row.concludedAt.replace('T', ' ').slice(0, 16) : activityDate(row.concludedAt)] : []),
              ...(showPendingAge ? [row.pendingDays] : []),
              ...(showConfirmation ? [row.confirmedAt.replace('T', ' ').slice(0, 16)] : []),
              ...(showReacceptanceAge ? [row.reacceptanceDays] : []),
              row.blockers.map(code => acceptanceBlockers[code] ?? code).join(' · ') || '—', link];
          })));
      }
      output.append(download);
      if (query.has('cursor')) output.append(button('Primeira página', () => {
        const first = new URLSearchParams(query);
        first.delete('cursor');
        void load(first);
      }));
      if (report.nextCursor) output.append(button('Próximas ondas', () => {
        const next = new URLSearchParams(query);
        next.set('cursor', report.nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const query = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(query);
  });
  panel.addEventListener('toggle', () => { if (panel.open && !output.textContent) void load(new URLSearchParams()); });
  panel.append(element('summary', 'Aceites internos do piloto na filial'), form, output);
  return panel;
}

export function renderPilotAcceptanceReadiness(wavePath, { api, button, element, field, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/pilot-acceptance-readiness`;
  const detailPath = `${path}?detail=1&acceptanceDiagnosis=1`;
  const acceptancePath = `${wavePath}/pilot-acceptances`;
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar histórico', 'secondary');
  submit.type = 'submit';
  const targetLabels = { WITHIN_TARGET: 'Dentro da meta', OVERDUE: 'Fora da meta', UNCLASSIFIED: 'Sem classificação' };
  const targetField = field('targetHours', 'Meta após conclusão e confirmação (horas)', { type: 'number', min: 0, max: 87600, optional: true });
  const targetStatusField = field('targetStatus', 'Cumprimento da meta', { optional: true,
    choices: [['', 'Todos'], ...Object.entries(targetLabels)] });
  const targetInput = targetField.querySelector('input');
  const targetStatusInput = targetStatusField.querySelector('select');
  targetStatusInput.addEventListener('change', () => { targetInput.required = Boolean(targetStatusInput.value); });
  form.append(field('acceptedFrom', 'Aceite a partir de (UTC)', { type: 'date', optional: true }),
    field('acceptedTo', 'Aceite até (UTC)', { type: 'date', optional: true }),
    targetField, targetStatusField, submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const historySection = element('div');
  historySection.hidden = true;
  historySection.append(element('h4', 'Histórico de aceites internos'), form, output);
  panel.append(element('summary', 'Prontidão das evidências para o aceite'), result, historySection);
  const utc = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'UTC' });
  const baseQuery = () => new URLSearchParams({ validity: '1', timing: '1', limit: '50' });
  function showHistory(history, query) {
    output.replaceChildren(element('p', `${history.filteredCount} aceite(s) no recorte consultado.`));
    if (history.targetSummary) {
      const { withinTarget, overdue, unclassified } = history.targetSummary;
      output.append(makeTable(['Situação no período consultado', 'Aceites'], [
        [targetLabels.WITHIN_TARGET, withinTarget], [targetLabels.OVERDUE, overdue], [targetLabels.UNCLASSIFIED, unclassified],
      ]));
    }
    const hasTarget = history.filters.targetHours !== undefined;
    const minutes = value => value === null || value === undefined ? '—' : `${value} min`;
    if (history.acceptances.length) {
      output.append(makeTable(['Data do aceite (UTC)', 'Responsável pelo aceite', 'Conferência', 'Justificativa', 'Vigência',
        'Desde a conclusão', 'Desde a confirmação', ...(hasTarget ? [`Meta de ${history.filters.targetHours} h`] : [])],
        history.acceptances.map(row => [utc.format(new Date(row.acceptedAt)), row.acceptedBy, row.attestationId, row.reason,
          acceptanceValidityLabels[row.validity.status], minutes(row.timing.minutesSinceConclusion), minutes(row.timing.minutesSinceConfirmation),
          ...(hasTarget ? [targetLabels[row.timing.targetStatus ?? 'UNCLASSIFIED']] : [])])));
    }
    const navigation = element('div', undefined, 'filter');
    const download = element('a', 'Baixar página de aceites em JSON', 'secondary');
    download.href = `${acceptancePath}?${query}&download=1`;
    navigation.append(download);
    if (query.has('cursor')) navigation.append(button('Primeira página', () => {
      const first = new URLSearchParams(query);
      first.delete('cursor');
      void loadHistory(first);
    }));
    if (history.nextCursor) navigation.append(button('Próximos aceites', () => {
      const next = new URLSearchParams(query);
      next.set('cursor', history.nextCursor);
      void loadHistory(next);
    }));
    output.append(navigation);
  }
  async function loadHistory(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando aceites internos…';
    try { showHistory(await api(`${acceptancePath}?${query}`), query); }
    catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const query = baseQuery();
    for (const [key, value] of new FormData(form)) if (value) query.set(key, value);
    void loadHistory(query);
  });
  let loading = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    historySection.hidden = true;
    result.textContent = 'Conferindo evidências para o aceite do piloto…';
    try {
      const query = baseQuery();
      const [report, history] = await Promise.all([api(detailPath), api(`${acceptancePath}?${query}`)]);
      const file = element('a', 'Baixar prontidão do aceite em JSON');
      file.href = `${detailPath}&download=1`;
      result.replaceChildren(element('p', report.status === 'READY'
        ? 'Evidências internas prontas para o aceite do piloto.' : 'Há pendências nas evidências do aceite.'),
      element('p', 'O aceite real requer validação pela empresa-piloto. A homologação fiscal oficial tem comprovação própria.'), file);
      if (report.blockers.length) {
        const findings = element('ul');
        findings.append(...report.blockers.map(code => element('li', acceptanceBlockers[code] ?? code)));
        file.before(findings);
      }
      if (report.latestAttestation) {
        const { status, createdAt, reviewedAt } = report.latestAttestation;
        const labels = { PENDING: 'Pendente', CONFIRMED: 'Confirmada', RETURNED: 'Devolvida' };
        file.before(makeTable(['Última conferência', 'Registro', 'Parecer'],
          [[labels[status], activityDate(createdAt), reviewedAt ? activityDate(reviewedAt) : '—']]));
      }
      if (report.comparison) {
        const changes = renderEvidenceChanges(report.comparison, element);
        if (changes.length) {
          const comparison = element('details');
          comparison.append(element('summary', 'Diferenças desde a última conferência confirmada'), ...changes);
          file.before(comparison);
        }
      }
      const diagnosis = report.acceptanceDiagnosis;
      if (diagnosis.latestAcceptance) {
        const { attestationId, acceptedAt } = diagnosis.latestAcceptance;
        file.before(makeTable(['Último aceite', 'Conferência aceita', 'Confirmação mais recente', 'Vigência do aceite'], [[
          utc.format(new Date(acceptedAt)), attestationId,
          diagnosis.latestConfirmedAt ? utc.format(new Date(diagnosis.latestConfirmedAt)) : '—', acceptanceValidityLabels[diagnosis.status],
        ]]));
      }
      if (diagnosis.evidenceComparison) {
        const changes = renderEvidenceChanges(diagnosis.evidenceComparison, element);
        const acceptedComparison = element('details');
        acceptedComparison.append(element('summary', 'Comparar a conferência aceita com a mais recente'),
          ...(changes.length ? changes : [element('p', 'As duas conferências registram a mesma evidência visível.')]));
        file.before(acceptedComparison);
      }
      const registrationBlockers = {
        EVIDENCE_ATTESTATION_ACCESS_DENIED: 'O registro do aceite exige o perfil de aprovação da implantação.',
        PILOT_ACCEPTANCE_NOT_READY: 'Resolva as pendências de prontidão antes de registrar o aceite.',
        PILOT_ACCEPTANCE_ALREADY_RECORDED: 'A conferência vigente já fundamenta um aceite interno.',
      };
      if (diagnosis.registration.allowed) {
        result.append(button('Registrar aceite interno', () => openOperationalForm('Registrar aceite interno do piloto',
          acceptancePath, [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
          'O parecer registra a prontidão das evidências internas.', { attestationId: report.latestConfirmedId })));
      } else {
        file.before(element('p', registrationBlockers[diagnosis.registration.blocker]));
      }
      form.reset();
      targetInput.required = false;
      showHistory(history, query);
      historySection.hidden = false;
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}

export function renderCutoverEvidenceBundle(wavePath, { api, element, makeTable }) {
  const path = `${wavePath}/evidence-bundle`;
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Dossiê de evidências do corte'), result);
  let loading = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    result.textContent = 'Reunindo evidências da onda…';
    try {
      const { bundle } = await api(path);
      const sections = [
        ['Checklist', bundle.wave.checklist.length, false],
        ['Observações da operação paralela', bundle.parallelRun.observations.length, bundle.parallelRun.truncated],
        ['Ensaios de implantação', bundle.rehearsals.rehearsals.length, bundle.rehearsals.truncated],
        ['Versões da janela de corte', bundle.cutoverWindows.windows.length, bundle.cutoverWindows.truncated],
        ['Ocorrências de suporte', bundle.support.issues.length, bundle.support.truncated],
        ['Propostas de interrupção e retomada', bundle.exceptions.exceptions.length, bundle.exceptions.truncated],
      ];
      const download = element('a', 'Baixar dossiê em JSON');
      download.href = `${path}?download=1`;
      const findings = element('ul');
      for (const gap of bundle.gaps) findings.append(element('li', gapLabels[gap]));
      result.replaceChildren(element('p', `${bundle.summary.openIssues} ocorrências abertas, ${bundle.summary.openSevereIssues} de gravidade alta ou crítica.`),
        bundle.gaps.length ? findings : element('p', 'Evidências internas previstas reunidas.'),
        makeTable(['Seção', 'Registros no dossiê', 'Cobertura'], sections.map(([section, count, truncated]) =>
          [section, count, truncated ? 'Histórico parcial' : 'Histórico disponível'])), download);
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}

export function renderWaveClosureReadiness(wavePath, { api, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/closure-readiness`;
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const filter = element('form', undefined, 'filter');
  const severityLabel = element('label', 'Gravidade das ocorrências', 'field');
  const severitySelect = element('select');
  for (const [value, label] of [['', 'Crítica e alta'], ['CRITICAL', 'Crítica'], ['HIGH', 'Alta']]) {
    const option = element('option', label);
    option.value = value;
    severitySelect.append(option);
  }
  severityLabel.append(severitySelect);
  const issueStatuses = { OPEN: 'Aberta', IN_PROGRESS: 'Em tratamento', RESOLVED: 'Resolvida, aguardando encerramento' };
  const issueStatusLabel = element('label', 'Etapa das ocorrências', 'field');
  const issueStatusSelect = element('select');
  for (const [value, label] of [['', 'Todas as pendentes'], ...Object.entries(issueStatuses)]) {
    const option = element('option', label);
    option.value = value;
    issueStatusSelect.append(option);
  }
  issueStatusLabel.append(issueStatusSelect);
  const openedFromLabel = element('label', 'Abertura a partir de (UTC)', 'field');
  const openedFrom = element('input');
  openedFrom.type = 'date';
  openedFromLabel.append(openedFrom);
  const openedToLabel = element('label', 'Abertura até (UTC)', 'field');
  const openedTo = element('input');
  openedTo.type = 'date';
  openedToLabel.append(openedTo);
  const submit = element('button', 'Consultar ocorrências', 'secondary');
  submit.type = 'submit';
  filter.append(severityLabel, issueStatusLabel, openedFromLabel, openedToLabel, submit);
  panel.append(element('summary', 'Prontidão para conclusão da onda'), filter, result);
  const statuses = { READY: 'Controles da conclusão atendidos', BLOCKED: 'Conclusão pendente', CONCLUDED: 'Onda concluída' };
  const severities = { CRITICAL: 'Crítica', HIGH: 'Alta', MEDIUM: 'Média', LOW: 'Baixa' };
  const labels = { ...gapLabels, WAVE_NOT_IN_PROGRESS: 'A conclusão exige uma onda em andamento' };
  const actionLabels = { ROLLOUT_ACCESS_DENIED: 'A conclusão exige o perfil de aprovação.',
    ROLLOUT_STATE_CONFLICT: 'A conclusão exige uma onda em andamento.',
    ROLLOUT_SEGREGATION_REQUIRED: 'A conclusão exige uma pessoa independente do planejamento.',
    ROLLOUT_CHECKLIST_INCOMPLETE: 'Registre evidências para todos os critérios antes de concluir.',
    ROLLOUT_CUTOVER_CLOSE_BLOCKED: 'Resolva as pendências do dossiê de corte antes de concluir.' };
  let loading = false;
  let appliedSeverity = '';
  let appliedStatus = '';
  let appliedOpenedFrom = '';
  let appliedOpenedTo = '';
  function pageControl(label, cursor) {
    const control = element('button', label, 'secondary');
    control.type = 'button';
    control.addEventListener('click', async () => {
      await load(cursor);
      result.focus();
    });
    return control;
  }
  result.tabIndex = -1;
  async function load(cursor) {
    if (!panel.open || loading) return;
    loading = true;
    submit.disabled = true;
    result.textContent = 'Consultando controles da conclusão…';
    try {
      const query = new URLSearchParams({ severeLimit: '25', supportSummary: '1', evidenceReview: '1', closureAction: '1' });
      if (appliedSeverity) query.set('severeSeverity', appliedSeverity);
      if (appliedStatus) query.set('severeStatus', appliedStatus);
      if (appliedOpenedFrom) query.set('severeOpenedFrom', appliedOpenedFrom);
      if (appliedOpenedTo) query.set('severeOpenedTo', appliedOpenedTo);
      if (cursor) query.set('severeCursor', cursor);
      const report = await api(`${path}?${query}`);
      result.replaceChildren(element('p', statuses[report.status]));
      if (report.blockers.length) {
        const list = element('ul');
        list.append(...report.blockers.map(code => element('li', labels[code])));
        result.append(list);
      }
      if (report.evidence) {
        const { rehearsal, window, effectiveDecision, severeIssues, nextSevereCursor, supportSummary,
          severeFilteredCount, evidenceReview } = report.evidence;
        const describe = item => item ? [item.reference, item.reviewedBy, activityDate(item.reviewedAt)] : ['—', '—', '—'];
        result.append(makeTable(['Evidência vigente', 'Referência', 'Revisão', 'Data'], [
          ['Ensaio confirmado', ...describe(rehearsal)],
          ['Janela confirmada', ...describe(window)],
          [effectiveDecision?.decision === 'INTERRUPT' ? 'Interrupção confirmada'
            : effectiveDecision ? 'Retomada confirmada' : 'Decisão de interrupção ou retomada', ...describe(effectiveDecision)],
        ]), element('p', `${report.summary.openSevereIssues} ocorrências graves aguardam encerramento.`));
        const evidenceTypes = { REHEARSAL: 'Ensaio de retorno', WINDOW: 'Janela de corte', EXCEPTION: 'Interrupção ou retomada' };
        const reviewStatuses = { PENDING: 'Em revisão', CONFIRMED: 'Confirmado', RETURNED: 'Devolvido' };
        if (evidenceReview?.some(row => row.latest)) {
          result.append(makeTable(['Tipo', 'Registro mais recente', 'Situação da revisão', 'Pendentes', 'Confirmados', 'Devolvidos'],
            evidenceReview.map(({ type, latest, pending, confirmed, returned }) => [
              evidenceTypes[type], latest?.reference ?? '—', latest ? reviewStatuses[latest.status] : '—', pending, confirmed, returned,
            ])));
        }
        if (supportSummary.length) result.append(makeTable(['Gravidade', 'Etapa', 'Ocorrências pendentes', 'Abertura mais antiga'],
          supportSummary.map(row => [severities[row.severity], issueStatuses[row.status], row.count, activityDate(row.oldestOpenedAt)])));
        if (severeFilteredCount !== undefined) result.append(element('p', `${severeFilteredCount} ocorrências pendentes no recorte.`));
        const showOpenedAt = appliedStatus || appliedOpenedFrom || appliedOpenedTo;
        if (severeIssues.length) result.append(makeTable(['Ocorrência', 'Gravidade', 'Situação', ...(showOpenedAt ? ['Abertura'] : [])], severeIssues.map(issue => [
          issue.reference, severities[issue.severity], issueStatuses[issue.status], ...(showOpenedAt ? [activityDate(issue.openedAt)] : []),
        ])));
        if (cursor) result.append(pageControl('Primeira página de ocorrências'));
        if (nextSevereCursor) result.append(pageControl('Próxima página de ocorrências', nextSevereCursor));
      } else result.append(element('p', 'A conclusão desta onda segue os controles do checklist.'));
      if (report.closureAction.allowed) {
        result.append(button('Concluir acompanhamento', () => openOperationalForm('Concluir acompanhamento', `${wavePath}/actions/conclude`,
          [{ name: 'reason', label: 'Justificativa' }])));
      } else if (report.status !== 'CONCLUDED') {
        result.append(element('p', actionLabels[report.closureAction.blocker] ?? report.closureAction.blocker));
      }
      const download = element('a', 'Baixar prontidão da conclusão em JSON');
      query.set('download', '1');
      download.href = `${path}?${query}`;
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; submit.disabled = false; }
  }
  filter.addEventListener('submit', event => {
    event.preventDefault();
    if (loading) return;
    appliedSeverity = severitySelect.value;
    appliedStatus = issueStatusSelect.value;
    appliedOpenedFrom = openedFrom.value;
    appliedOpenedTo = openedTo.value;
    void load();
  });
  panel.addEventListener('toggle', () => { if (panel.open) void load(); });
  return panel;
}
