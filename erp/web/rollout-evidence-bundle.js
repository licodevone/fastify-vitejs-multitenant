const gapLabels = {
  CHECKLIST_INCOMPLETE: 'Checklist sem todas as referências de evidência',
  CUTOVER_AUTHORIZATION_MISSING: 'Autorização interna de corte ainda ausente',
  CONFIRMED_REHEARSAL_MISSING: 'Ensaio de implantação e retorno sem confirmação',
  CONFIRMED_WINDOW_MISSING: 'Janela de corte e comunicação sem confirmação',
  SEVERE_ISSUES_OPEN: 'Há ocorrências graves pendentes de encerramento',
  INTERRUPTION_IN_EFFECT: 'A última decisão confirmada indica interrupção',
};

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

export function renderWaveClosureReadiness(wavePath, { api, element, makeTable, activityDate }) {
  const path = `${wavePath}/closure-readiness`;
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Prontidão para conclusão da onda'), result);
  const statuses = { READY: 'Controles da conclusão atendidos', BLOCKED: 'Conclusão pendente', CONCLUDED: 'Onda concluída' };
  const issueStatuses = { OPEN: 'Aberta', IN_PROGRESS: 'Em tratamento', RESOLVED: 'Resolvida, aguardando encerramento' };
  const labels = { ...gapLabels, WAVE_NOT_IN_PROGRESS: 'A conclusão exige uma onda em andamento' };
  let loading = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    result.textContent = 'Consultando controles da conclusão…';
    try {
      const report = await api(path);
      result.replaceChildren(element('p', statuses[report.status]));
      if (report.blockers.length) {
        const list = element('ul');
        list.append(...report.blockers.map(code => element('li', labels[code])));
        result.append(list);
      }
      if (report.evidence) {
        const { rehearsal, window, effectiveDecision, severeIssues, severeIssuesTruncated } = report.evidence;
        const describe = item => item ? [item.reference, item.reviewedBy, activityDate(item.reviewedAt)] : ['—', '—', '—'];
        result.append(makeTable(['Evidência vigente', 'Referência', 'Revisão', 'Data'], [
          ['Ensaio confirmado', ...describe(rehearsal)],
          ['Janela confirmada', ...describe(window)],
          [effectiveDecision?.decision === 'INTERRUPT' ? 'Interrupção confirmada'
            : effectiveDecision ? 'Retomada confirmada' : 'Decisão de interrupção ou retomada', ...describe(effectiveDecision)],
        ]), element('p', `${report.summary.openSevereIssues} ocorrências graves aguardam encerramento.`));
        if (severeIssues.length) result.append(makeTable(['Ocorrência', 'Gravidade', 'Situação'], severeIssues.map(issue => [
          issue.reference, issue.severity === 'CRITICAL' ? 'Crítica' : 'Alta', issueStatuses[issue.status],
        ])));
        if (severeIssuesTruncated) result.append(element('p', 'Exibindo até 25 ocorrências graves, com prioridade para as críticas.'));
      } else result.append(element('p', 'A conclusão desta onda segue os controles do checklist.'));
      const download = element('a', 'Baixar prontidão da conclusão em JSON');
      download.href = `${path}?download=1`;
      result.append(download);
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}
