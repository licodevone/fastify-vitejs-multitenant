import { evidenceAttestationReviewActions, renderEvidenceComparison, sectionLabels } from './rollout-evidence-attestations.js';

const worklistPath = '/api/rollout/evidence-attestation-worklist';
const statusLabels = {
  CURRENT: 'Conferência atual', OUTDATED: 'Evidências alteradas', INDETERMINATE: 'Comparação parcial',
  NO_CONFIRMED_ATTESTATION: 'Sem conferência confirmada',
};
const waveStatusLabels = {
  DRAFT: 'Rascunho', APPROVED: 'Aprovada', IN_PROGRESS: 'Em execução', PAUSED: 'Pausada', CONCLUDED: 'Concluída',
};

export function renderEvidenceAttestationWorklist({ api, actor, element, field, button, makeTable, openOperationalForm }) {
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ondas', 'secondary');
  submit.type = 'submit';
  form.append(field('waveStatus', 'Situação da onda', { optional: true, choices: [['', 'Todas'], ...Object.entries(waveStatusLabels)] }),
    field('reviewStatus', 'Solicitação de conferência', { optional: true, choices: [
      ['', 'Todas'], ['PENDING', 'Em revisão'], ['NONE', 'Sem revisão pendente'],
    ] }), field('waveId', 'UUID da onda', { optional: true, maxLength: 36 }),
    field('minimumPendingDays', 'Mínimo de dias completos em revisão', { optional: true, type: 'number', min: 0, max: 3650 }),
    field('pendingFrom', 'Solicitação pendente registrada a partir de (UTC)', { optional: true, type: 'date' }),
    field('pendingTo', 'Solicitação pendente registrada até (UTC)', { optional: true, type: 'date' }), submit);
  const output = element('div');
  const progress = element('p');
  const summary = element('div');
  const rows = [];
  let cursor = null;
  let scanned = 0;
  let pendingReview = 0;
  let counts = {};
  let loaded = false;
  let activeFilters = new URLSearchParams();
  progress.setAttribute('aria-live', 'polite');

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    progress.textContent = 'Verificando conferências da filial…';
    try {
      const filter = new URLSearchParams(activeFilters);
      if (cursor) filter.set('cursor', cursor);
      const query = filter.size ? `?${filter}` : '';
      const page = await api(worklistPath + query);
      scanned += page.scannedCount;
      pendingReview += page.summary.pendingReview;
      for (const [status, count] of Object.entries(page.summary.byStatus)) counts[status] = (counts[status] ?? 0) + count;
      summary.replaceChildren(makeTable(['Conferência nas ondas verificadas', 'Ondas'],
        Object.entries(statusLabels).map(([status, label]) => [label, counts[status]])),
        element('p', `Ondas com solicitação em revisão: ${pendingReview}`));
      cursor = page.nextCursor;
      loaded = true;
      for (const entry of page.entries) {
        const wavePath = `/api/rollout/waves/${encodeURIComponent(entry.waveId)}/evidence-attestations`;
        const actions = element('div', undefined, 'filter');
        if (entry.attestationId) {
          const confirmedPath = `${wavePath}/${encodeURIComponent(entry.attestationId)}`;
          const download = element('a', 'Baixar retrato conferido');
          download.href = `${confirmedPath}?download=1`;
          actions.append(download, renderEvidenceComparison(confirmedPath, { status: 'CONFIRMED' }, false,
            { api, element, snapshotLabel: 'retrato conferido' }));
        }
        if (entry.pendingAttestationId) {
          const pendingPath = `${wavePath}/${encodeURIComponent(entry.pendingAttestationId)}`;
          const pending = { status: 'PENDING', createdBy: entry.pendingCreatedBy };
          const download = element('a', 'Baixar retrato pendente');
          download.href = `${pendingPath}?download=1`;
          actions.append(element('span', `Solicitação em revisão · ${pending.createdBy}`), download,
            renderEvidenceComparison(pendingPath, pending, false, { api, element, snapshotLabel: 'retrato pendente' }),
            ...evidenceAttestationReviewActions(pendingPath, pending, { actor, button, openOperationalForm }));
          if (entry.pendingCreatedAt) actions.append(element('p',
            `${entry.pendingDays} dia(s) completo(s) em revisão · desde ${entry.pendingCreatedAt.slice(0, 10)} (UTC)`));
        }
        else if (actor.role === 'rollout_planner') {
          actions.append(button('Solicitar conferência', () => openOperationalForm('Solicitar conferência do dossiê', wavePath,
            [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }], 'A solicitação preserva as evidências atuais para revisão independente.')));
        }
        const finding = [entry.changedSections.length ? `Alteradas: ${entry.changedSections.map(key => sectionLabels[key] ?? key).join(', ')}.` : '',
          entry.partialSections.length ? `Parciais: ${entry.partialSections.map(key => sectionLabels[key] ?? key).join(', ')}.` : ''].filter(Boolean).join(' ');
        const wave = element('details');
        wave.append(element('summary', entry.waveName), element('p', `UUID da onda: ${entry.waveId}`));
        rows.push([wave, waveStatusLabels[entry.waveStatus], statusLabels[entry.status], finding || '—', actions]);
      }
      output.replaceChildren(rows.length ? makeTable(['Onda', 'Situação', 'Conferência', 'Evidências', 'Ações'], rows)
        : element('p', 'Nenhuma pendência entre as ondas verificadas.'));
      const pageActions = element('div', undefined, 'filter');
      const exportPage = element('a', 'Baixar última página consultada em JSON', 'secondary');
      exportPage.href = `${worklistPath}/export${query}`;
      exportPage.download = 'fila-conferencia-corte.json';
      pageActions.append(exportPage);
      if (cursor) pageActions.append(button('Verificar próximas ondas', load));
      output.append(pageActions);
      progress.textContent = `${scanned} ondas verificadas.${cursor ? ' Há mais ondas para verificar.' : ''}`;
    } catch (error) { progress.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled) return;
    activeFilters = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    cursor = null;
    scanned = 0;
    pendingReview = 0;
    counts = {};
    rows.length = 0;
    summary.replaceChildren();
    output.replaceChildren();
    void load();
  });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  details.append(element('summary', 'Fila de conferência dos dossiês'), form, progress, summary, output);
  return details;
}
