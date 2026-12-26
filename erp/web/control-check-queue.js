export function renderControlCheckQueue({ actor, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/governance/control-check-queue';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar verificações', 'secondary');
  submit.type = 'submit';
  const statuses = { PENDING: 'Em revisão', CHANGES_REQUESTED: 'Ajustes solicitados', APPROVED: 'Aprovado' };
  form.append(field('period', 'Competência', { type: 'month', optional: true }),
    field('status', 'Situação', { choices: [['OPEN', 'Pendências'], ...Object.entries(statuses), ['ALL', 'Todas']] }), submit);
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando revisões vigentes…';
    try {
      const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
      const { checks, truncated } = await api(`${path}?${params}`);
      const rows = checks.map(check => {
        const evidence = element('details');
        evidence.append(element('summary', check.evidenceReference), element('p', check.method));
        const actions = element('div', undefined, 'filter');
        const checkPath = `/api/governance/risks/${encodeURIComponent(check.riskId)}/control-checks/${encodeURIComponent(check.id)}`;
        const dossier = element('a', 'Baixar dossiê da revisão', 'secondary');
        dossier.href = `${checkPath}/export`;
        actions.append(dossier);
        if (actor.role === 'risk_reviewer' && actor.id === check.reviewerId && actor.id !== check.createdBy && check.status === 'PENDING') {
          for (const [decision, label] of [['approve', 'Aprovar teste'], ['changes_requested', 'Solicitar ajustes']]) {
            actions.append(button(label, () => openOperationalForm(label, `${checkPath}/review`,
              [{ name: 'note', label: 'Parecer', options: { maxLength: 800 } }], '', { decision })));
          }
        }
        return [check.riskTitle, check.controlCode, check.period, check.revision, `${check.passedCount} / ${check.sampleCount}`,
          evidence, activityDate(check.createdAt), statuses[check.status], check.reviewNote ?? '—', actions];
      });
      output.replaceChildren(rows.length ? makeTable(['Risco', 'Controle', 'Competência', 'Revisão', 'Conformes / avaliados', 'Evidência',
        'Registrado em', 'Situação', 'Parecer', 'Ações'], rows) : element('p', 'Nenhuma verificação registrada para os filtros selecionados.'));
      if (truncated) output.append(element('p', `Exibindo ${rows.length} revisões vigentes. Refine os filtros para consultar as demais.`));
      const download = element('a', 'Baixar fila de verificações em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Fila de testes de eficácia'),
    element('p', 'A fila reúne a revisão mais recente dos controles já testados em cada competência.'), form, output);
  return panel;
}
