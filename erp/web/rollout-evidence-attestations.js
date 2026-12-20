export function renderEvidenceAttestations(wavePath, { api, actor, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/evidence-attestations`;
  const panel = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Conferências do dossiê'), output);
  const labels = { PENDING: 'Pendente', CONFIRMED: 'Conferida', RETURNED: 'Devolvida' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loading = false;

  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    output.textContent = 'Consultando conferências…';
    try {
      const { attestations, truncated } = await api(path);
      const toolbar = element('div', undefined, 'filter');
      if (actor.role === 'rollout_planner' && !attestations.some(item => item.status === 'PENDING')) {
        toolbar.append(button('Enviar dossiê para conferência', () => openOperationalForm('Enviar dossiê para conferência', path, [reason],
          'O ERP registra uma cópia das evidências e lacunas atuais da onda para revisão.')));
      }
      const rows = attestations.map(item => {
        const itemPath = `${path}/${encodeURIComponent(item.id)}`;
        const actions = element('div', undefined, 'filter');
        const download = element('a', 'Baixar retrato JSON');
        download.href = `${itemPath}?download=1`;
        actions.append(download);
        if (actor.role === 'rollout_approver' && item.status === 'PENDING' && item.createdBy !== actor.id) {
          for (const [decision, label] of [['confirm', 'Confirmar conferência'], ['return', 'Devolver']]) {
            actions.append(button(label, () => openOperationalForm(label, `${itemPath}/review`, [reason],
              'A decisão registra a revisão do retrato das evidências e das lacunas.', { decision })));
          }
        }
        return [activityDate(item.createdAt), item.createdBy, item.reason, item.gaps.length,
          labels[item.status], item.reviewedBy ?? '—', item.reviewReason ?? '—', actions];
      });
      output.replaceChildren(toolbar, rows.length ? makeTable(['Data', 'Solicitante', 'Justificativa', 'Lacunas no retrato', 'Estado',
        'Revisor', 'Parecer', 'Ações'], rows) : element('p', 'Nenhum dossiê encaminhado para conferência.'));
      if (truncated) output.append(element('p', 'Exibindo as conferências mais recentes.'));
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}
