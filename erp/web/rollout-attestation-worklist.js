import { sectionLabels } from './rollout-evidence-attestations.js';

const statusLabels = {
  OUTDATED: 'Evidências alteradas', INDETERMINATE: 'Comparação parcial', NO_CONFIRMED_ATTESTATION: 'Sem conferência confirmada',
};
const waveStatusLabels = {
  DRAFT: 'Rascunho', APPROVED: 'Aprovada', IN_PROGRESS: 'Em execução', PAUSED: 'Pausada', CONCLUDED: 'Concluída',
};

export function renderEvidenceAttestationWorklist({ api, actor, element, button, makeTable, openOperationalForm }) {
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  const progress = element('p');
  const rows = [];
  let cursor = null;
  let scanned = 0;
  let loading = false;
  let loaded = false;
  progress.setAttribute('aria-live', 'polite');

  async function load() {
    if (loading) return;
    loading = true;
    progress.textContent = 'Verificando conferências da filial…';
    try {
      const path = `/api/rollout/evidence-attestation-worklist${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`;
      const page = await api(path);
      scanned += page.scannedCount;
      cursor = page.nextCursor;
      loaded = true;
      for (const entry of page.entries) {
        const wavePath = `/api/rollout/waves/${encodeURIComponent(entry.waveId)}/evidence-attestations`;
        const actions = element('div', undefined, 'filter');
        if (entry.attestationId) {
          const download = element('a', 'Baixar retrato conferido');
          download.href = `${wavePath}/${encodeURIComponent(entry.attestationId)}?download=1`;
          actions.append(download);
        }
        if (entry.pendingAttestationId) actions.append(element('span', 'Conferência pendente'));
        else if (actor.role === 'rollout_planner') {
          actions.append(button('Solicitar conferência', () => openOperationalForm('Solicitar conferência do dossiê', wavePath,
            [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }], 'A solicitação preserva as evidências atuais para revisão independente.')));
        }
        const finding = [entry.changedSections.length ? `Alteradas: ${entry.changedSections.map(key => sectionLabels[key] ?? key).join(', ')}.` : '',
          entry.partialSections.length ? `Parciais: ${entry.partialSections.map(key => sectionLabels[key] ?? key).join(', ')}.` : ''].filter(Boolean).join(' ');
        rows.push([entry.waveName, waveStatusLabels[entry.waveStatus], statusLabels[entry.status], finding || '—', actions]);
      }
      output.replaceChildren(rows.length ? makeTable(['Onda', 'Situação', 'Conferência', 'Evidências', 'Ações'], rows)
        : element('p', 'Nenhuma pendência entre as ondas verificadas.'));
      if (cursor) output.append(button('Verificar próximas ondas', load));
      progress.textContent = `${scanned} ondas verificadas.${cursor ? ' Há mais ondas para verificar.' : ''}`;
    } catch (error) { progress.textContent = error.message; }
    finally { loading = false; }
  }

  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  details.append(element('summary', 'Fila de conferência dos dossiês'), progress, output);
  return details;
}
