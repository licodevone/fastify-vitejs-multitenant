export function renderPurchaseQuarantineSampling({ api, actor, element, field, button, makeTable, openOperationalForm }) {
  const base = '/api/quality/purchase-quarantine';
  const section = element('details', undefined, 'accounting-section');
  const body = element('div');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  section.append(element('summary', 'Amostragem de recebimentos retidos'), body, result);
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  let loaded = false;
  let loading = false;
  let request = 0;

  async function show(hold) {
    if (!hold) return;
    const current = ++request;
    const path = `${base}/${encodeURIComponent(hold.purchaseId)}/${encodeURIComponent(hold.id)}/samples`;
    result.textContent = 'Consultando amostras…';
    try {
      const { samples, truncated } = await api(path);
      if (current !== request) return;
      result.replaceChildren();
      if (actor.role === 'quality_inspector' && hold.status === 'HELD'
          && (!samples.length || samples[0].status === 'REJECTED')) {
        result.append(button('Registrar amostra', () => openOperationalForm('Registrar amostra de inspeção', path, [
          { name: 'sampleSize', label: 'Unidades examinadas', options: { type: 'number', min: 1, max: hold.quantity } },
          { name: 'maxDefective', label: 'Limite de unidades com defeito', options: { type: 'number', min: 0 } },
          { name: 'defectiveCount', label: 'Unidades com defeito encontradas', options: { type: 'number', min: 0 } },
          { name: 'method', label: 'Método de amostragem', options: { maxLength: 400 } },
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } },
        ], 'Após iniciar uma amostragem, a retenção exige uma amostra aprovada para seguir à etapa de liberação.')));
      }
      result.append(samples.length ? makeTable(['Revisão', 'Tamanho', 'Limite de defeitos', 'Defeitos', 'Método', 'Evidência', 'Resultado', 'Ações'],
        samples.map(sample => {
          const actions = element('div', undefined, 'filter');
          const dossier = element('a', 'Baixar dossiê da amostra em JSON', 'secondary');
          dossier.href = `${path}/${encodeURIComponent(sample.id)}/export`;
          actions.append(dossier);
          if (hold.status === 'HELD' && actor.role === 'quality_manager' && sample.status === 'PENDING' && sample.createdBy !== actor.id) {
            if (BigInt(sample.defectiveCount) <= BigInt(sample.maxDefective)) {
              actions.append(button('Aprovar', () => review(path, sample, 'approve', 'Aprovar amostra')));
            }
            actions.append(button('Rejeitar', () => review(path, sample, 'reject', 'Rejeitar amostra')));
          }
          const status = [labels[sample.status], sample.reviewReason].filter(Boolean).join(' · ');
          return [sample.revision, sample.sampleSize, sample.maxDefective, sample.defectiveCount, sample.method, sample.evidenceReference, status, actions];
        })) : element('p', 'Nenhuma amostra registrada nesta retenção.'));
      if (truncated) result.append(element('p', 'Exibindo as amostras mais recentes.'));
    } catch (error) {
      if (current === request) result.textContent = error.message;
    }
  }

  function review(path, sample, decision, label) {
    openOperationalForm(label, `${path}/${encodeURIComponent(sample.id)}/review`,
      [{ name: 'reason', label: 'Parecer de revisão', options: { maxLength: 400 } }],
      'A retenção e a liberação do estoque são registradas em etapa própria.', { decision });
  }

  section.addEventListener('toggle', async () => {
    if (!section.open || loaded || loading) return;
    loading = true;
    body.textContent = 'Consultando retenções…';
    try {
      const { holds, truncated } = await api(base);
      body.replaceChildren();
      if (!holds.length) body.append(element('p', 'Nenhuma retenção nesta filial.'));
      else {
        const picker = field('holdId', 'Retenção', { choices: holds.map(hold => [hold.id,
          `${hold.sku} · ${hold.receiptId} · ${hold.id.slice(0, 8)} · ${hold.status === 'HELD' ? 'Retido' : 'Liberado'}`]) });
        const select = picker.querySelector('select');
        select.addEventListener('change', () => void show(holds.find(hold => hold.id === select.value)));
        body.append(picker);
        if (truncated) body.append(element('p', 'O seletor exibe as retenções mais recentes.'));
        void show(holds[0]);
      }
      loaded = true;
    } catch (error) { body.textContent = error.message; }
    finally { loading = false; }
  });
  return section;
}
