export function renderControlCheckQueue({ actor, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/governance/control-check-queue';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar verificações', 'secondary');
  submit.type = 'submit';
  const statuses = { PENDING: 'Em revisão', CHANGES_REQUESTED: 'Ajustes solicitados', APPROVED: 'Aprovado' };
  const outcomes = { EFFECTIVE: 'Amostra conforme', INEFFECTIVE: 'Amostra com falhas' };
  form.append(field('period', 'Competência', { type: 'month', optional: true }),
    field('status', 'Situação da revisão', { choices: [['OPEN', 'Pendências'], ...Object.entries(statuses), ['ALL', 'Todas']] }),
    field('outcome', 'Resultado da amostra', { choices: [['', 'Todos'], ...Object.entries(outcomes)], optional: true }),
    field('controlCode', 'Código completo do controle', { maxLength: 60, optional: true }),
    field('evidenceReference', 'Trecho da referência de evidência', { maxLength: 160, optional: true }),
    field('minFailedSamples', 'Mínimo de itens da amostra com falha', { type: 'number', min: 0, max: 1000000, optional: true }),
    field('asOf', 'Data de corte em UTC', { type: 'date', optional: true }),
    submit);
  let loaded = false;

  async function load(filters) {
    if (submit.disabled) return;
    const params = new URLSearchParams(filters ?? [...new FormData(form)].filter(([, value]) => value.trim()));
    params.set('limit', '100');
    submit.disabled = true;
    output.textContent = 'Consultando revisões…';
    try {
      const { checks, summary, nextCursor, asOf } = await api(`${path}?${params}`);
      const totals = makeTable(['Verificações', 'Conformes', 'Com falhas', 'Com falhas e revisão aprovada', 'Itens da amostra com falha'],
        [[summary.total, summary.effective, summary.ineffective, summary.approvedIneffective, summary.failedSamples]]);
      const rows = checks.map(check => {
        const evidence = element('details');
        evidence.append(element('summary', check.evidenceReference), element('p', check.method));
        const actions = element('div', undefined, 'filter');
        const checkPath = `/api/governance/risks/${encodeURIComponent(check.riskId)}/control-checks/${encodeURIComponent(check.id)}`;
        const dossier = element('a', 'Baixar dossiê da revisão', 'secondary');
        dossier.href = `${checkPath}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ''}`;
        actions.append(dossier);
        if (!asOf && actor.role === 'risk_reviewer' && actor.id === check.reviewerId && actor.id !== check.createdBy && check.status === 'PENDING') {
          for (const [decision, label] of [['approve', 'Aprovar teste'], ['changes_requested', 'Solicitar ajustes']]) {
            actions.append(button(label, () => openOperationalForm(label, `${checkPath}/review`,
              [{ name: 'note', label: 'Parecer', options: { maxLength: 800 } }], '', { decision })));
          }
        }
        return [check.riskTitle, check.controlCode, check.period, check.revision, outcomes[check.outcome], `${check.passedCount} / ${check.sampleCount}`,
          evidence, activityDate(check.createdAt), statuses[check.status], check.reviewNote ?? '—', actions];
      });
      output.replaceChildren(totals, rows.length ? makeTable(['Risco', 'Controle', 'Competência', 'Revisão', 'Resultado', 'Conformes / avaliados',
        'Evidência', 'Registrado em', 'Situação da revisão', 'Parecer', 'Ações'], rows)
        : element('p', 'Nenhuma verificação registrada para os filtros selecionados.'));
      if (asOf) output.prepend(element('p', `Registros até o fim de ${asOf} em UTC.`));
      const download = element('a', 'Baixar fila de verificações em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      const navigation = element('div', undefined, 'filter');
      navigation.append(download);
      if (params.has('cursor')) navigation.append(button('Primeira página', () => {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        void load(first);
      }));
      if (nextCursor) navigation.append(button('Próxima página', () => {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        void load(next);
      }));
      output.append(navigation);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  form.append(button('Ver amostras com falhas', () => {
    form.elements.namedItem('status').value = 'ALL';
    form.elements.namedItem('outcome').value = 'INEFFECTIVE';
    void load();
  }));
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Fila de testes de eficácia'),
    element('p', 'A fila reúne a revisão mais recente de cada controle e competência no recorte consultado.'), form, output);
  return panel;
}
