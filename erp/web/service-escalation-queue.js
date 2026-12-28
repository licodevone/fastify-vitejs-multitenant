export function renderServiceEscalationQueue({ actor, api, element, button, field, makeTable, openOperationalForm, activityDate }) {
  const base = '/api/crm/service-tickets';
  const panel = element('details', undefined, 'accounting-section');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar escalonamentos', 'secondary');
  submit.type = 'submit';
  filters.append(field('status', 'Ciência', { choices: [['PENDING', 'Pendente'], ['ACKNOWLEDGED', 'Registrada'], ['ALL', 'Todas']] }),
    field('ownership', 'Responsabilidade', { choices: [['BRANCH', 'Toda a filial'], ['MINE', 'Registrei ou dei ciência']] }),
    field('ticketId', 'UUID do chamado', { optional: true, maxLength: 36 }),
    field('cycleStatus', 'Ciclo do atendimento', { optional: true, choices: [['', 'Todos'], ['CURRENT', 'Atual'], ['PREVIOUS', 'Anteriores']] }),
    field('minPendingMinutes', 'Espera mínima sem ciência (minutos)', { optional: true, type: 'number', min: 0, max: 525600 }),
    field('evidenceReference', 'Trecho da referência da evidência', { optional: true, maxLength: 160 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const ticketLabels = { OPEN: 'Aberto', IN_PROGRESS: 'Em atendimento', RESOLVED: 'Resolvido', CLOSED: 'Encerrado' };
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando escalonamentos…';
    try {
      const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      params.set('timing', '1');
      const [{ escalations, truncated }, { owners, totals }] = await Promise.all([
        api(`${base}/escalation-queue?${params}`),
        api(`${base}/escalation-queue/summary?${params}`),
      ]);
      const rows = escalations.map(row => {
        const details = element('details');
        details.append(element('summary', row.evidenceReference), element('p', row.reason), element('p', `UUID do chamado: ${row.ticketId}`));
        const acknowledgment = row.status === 'ACKNOWLEDGED' ? element('details') : 'Aguardando ciência';
        if (row.status === 'ACKNOWLEDGED') {
          acknowledgment.append(element('summary', `${row.acknowledgedBy} · ${activityDate(row.acknowledgedAt)}`), element('p', row.note));
        }
        const action = actor.role === 'crm_manager' && row.status === 'PENDING' && row.createdBy !== actor.id
          ? button('Registrar ciência', () => openOperationalForm('Registrar ciência do escalonamento',
            `${base}/${encodeURIComponent(row.ticketId)}/escalations/${encodeURIComponent(row.id)}/acknowledge`,
            [{ name: 'note', label: 'Parecer', options: { maxLength: 400 } }])) : '—';
        return [row.subject, ticketLabels[row.ticketStatus], `${row.cycleVersion} · ${row.cycleStatus === 'PREVIOUS' ? 'Anterior' : 'Atual'}`, activityDate(row.dueAt),
          `${row.createdBy} · ${activityDate(row.createdAt)}`, details, acknowledgment, row.waitingMinutes, action];
      });
      const summary = element('details');
      summary.append(element('summary', 'Resumo por quem escalonou'),
        element('p', `${totals.pending} pendentes · ${totals.acknowledged} com ciência · ${totals.pendingClosed} pendentes em chamados encerrados`));
      if (owners.length) summary.append(makeTable(['Escalonado por', 'Pendentes', 'Com ciência', 'Pendentes em chamados encerrados'],
        owners.map(row => [row.createdBy, row.pending, row.acknowledged, row.pendingClosed])));
      output.replaceChildren(summary, rows.length ? makeTable(['Chamado', 'Situação', 'Ciclo', 'Prazo original', 'Escalonado por', 'Evidência', 'Ciência',
        'Espera por ciência (minutos)', 'Ação'], rows)
        : element('p', 'Nenhum escalonamento para os filtros selecionados.'));
      if (truncated) output.append(element('p', `Exibindo os primeiros ${rows.length} registros na ordem de atendimento.`));
      const download = element('a', 'Baixar fila de escalonamentos em JSON', 'secondary');
      download.href = `${base}/escalation-queue/export?${params}`;
      download.download = 'fila-escalonamentos.json';
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  filters.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => {
    if (panel.open && !loaded && !submit.disabled) void load();
  });
  panel.append(element('summary', 'Fila interna de escalonamentos'), filters, output);
  return panel;
}
