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
