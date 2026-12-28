export function renderMaintenanceDeadlines({ actor, api, element, button, field, makeTable, openOperationalForm }) {
  const base = '/api/maintenance/plans';
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar prazos', 'secondary');
  submit.type = 'submit';
  const labels = { OVERDUE: 'Vencida', DUE_TODAY: 'Vence hoje', UPCOMING: 'A vencer' };
  const orderLabels = { REQUESTED: 'Solicitada', IN_PROGRESS: 'Em execução', COMPLETED: 'Concluída', CANCELLED: 'Cancelada' };
  form.append(field('days', 'Dias à frente', { type: 'number', min: 1, max: 90, value: 30 }),
    field('assetCode', 'Código completo do ativo', { optional: true, maxLength: 60 }),
    field('deadlineStatus', 'Situação do prazo', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('minOverdueDays', 'Atraso mínimo em dias', { type: 'number', min: 1, max: 36500, optional: true }),
    field('orderStatus', 'Situação da ordem', { optional: true, choices: [['', 'Todas'], ['TO_GENERATE', 'A gerar'],
      ['REQUESTED', orderLabels.REQUESTED], ['IN_PROGRESS', orderLabels.IN_PROGRESS]] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const orderOutput = element('div');
  orderOutput.setAttribute('aria-live', 'polite');
  let orderRequest = 0;

  async function showOrder(id) {
    const request = ++orderRequest;
    orderOutput.textContent = 'Consultando ordem…';
    try {
      const { order } = await api(`/api/maintenance/orders/${encodeURIComponent(id)}`);
      if (request === orderRequest) orderOutput.replaceChildren(element('h4', `Ordem ${id.slice(0, 8).toUpperCase()}`),
        element('p', `${order.assetCode} · ${order.summary} · ${orderLabels[order.status]}`));
    } catch (error) { if (request === orderRequest) orderOutput.textContent = error.message; }
  }

  function deadlineFilters() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '50');
    return params;
  }

  async function load(params = deadlineFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando prazos…';
    orderRequest += 1;
    orderOutput.replaceChildren();
    try {
      const { deadlines, nextCursor, totals } = await api(`${base}/deadlines?${params}`);
      const rows = deadlines.map(row => {
        let order = 'A gerar';
        if (row.orderId) order = button(`${orderLabels[row.orderStatus]} · ${row.orderId.slice(0, 8).toUpperCase()}`, () => showOrder(row.orderId));
        else if (actor.role === 'maintenance_planner' && row.daysUntilDue <= 0) {
          order = button('Gerar ordem', () => openOperationalForm('Gerar ordem preventiva', `${base}/${encodeURIComponent(row.planId)}/actions/generate`,
            [{ name: 'reason', label: 'Justificativa' }], '', { version: row.planVersion }));
        }
        const deadline = row.deadlineStatus === 'OVERDUE' ? `Vencida há ${-row.daysUntilDue} dia(s)` : labels[row.deadlineStatus];
        return [`${row.assetCode} · ${row.assetName}`, row.summary, row.dueOn, row.timeZone, deadline,
          row.orderId ? '—' : row.dueToGenerate, row.orderId ? '—' : row.toGenerateThrough, order];
      });
      output.replaceChildren(makeTable(['A gerar até hoje', 'A gerar até o horizonte', 'Ordens solicitadas', 'Ordens em execução'],
        [[totals.dueToGenerate, totals.toGenerateThrough, totals.requestedOrders, totals.inProgressOrders]]));
      if (rows.length) output.append(makeTable(['Ativo', 'Serviço', 'Vencimento', 'Fuso', 'Prazo', 'A gerar até hoje', 'A gerar até o horizonte', 'Ordem'], rows));
      else output.append(element('p', 'Nenhuma ocorrência preventiva nesta página.'));
      const download = element('a', 'Baixar página de prazos em JSON', 'secondary');
      download.href = `${base}/deadlines/export?${params}`;
      download.download = 'prazos-manutencao-preventiva.json';
      output.append(download);
      if (params.has('cursor')) output.append(button('Primeira página', () => {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        void load(first);
      }));
      if (nextCursor) output.append(button('Próxima página', () => {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        void load(next);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.append(element('h3', 'Prazos de manutenção preventiva'), form, output, orderOutput);
  void load();
  return section;
}
