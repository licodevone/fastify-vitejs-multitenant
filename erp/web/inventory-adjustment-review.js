export function renderInventoryAdjustmentReview({ api, element, field, makeTable, activityDate }) {
  const path = '/api/stock/inventory-adjustments';
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir ajustes', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { TRACE_CONFIRMED: 'Movimento conferido', ZERO_DIFFERENCE: 'Sem diferença',
    MISSING_MOVEMENT: 'Movimento ausente', DIVERGENT: 'Movimento divergente' };
  form.append(field('from', 'Data inicial', { type: 'date', optional: true }),
    field('to', 'Data final', { type: 'date', optional: true }), field('sku', 'SKU', { maxLength: 120, optional: true }),
    field('status', 'Rastreio', { choices: [['', 'Todos'], ...Object.entries(statuses)], optional: true }), submit);
  const valuation = { PENDING_COST_BASIS: 'Base de custo pendente', NOT_REQUIRED: 'Sem quantidade a valorar' };
  const postingBlockers = {
    PHYSICAL_TRACE_UNCONFIRMED: 'Movimento físico a conferir',
    ACCOUNTING_POLICY_MISSING: 'Política contábil ausente',
    ACCOUNTING_PERIOD_MISSING: 'Competência contábil ausente',
    ACCOUNTING_PERIOD_CLOSED: 'Competência contábil encerrada',
    STOCK_VALUATION_REQUIRED: 'Valoração de estoque pendente',
    POSTING_RULE_REQUIRED: 'Regra de contabilização pendente',
  };

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ajustes…';
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    try {
      const { from, to, timeZone, summary, adjustments, truncated } = await api(`${path}?${params}`);
      const period = element('p', `${from} a ${to} · ${timeZone}`);
      const rows = adjustments.map(row => {
        const details = element('details');
        details.append(element('summary', `Contagem ${row.countId.slice(0, 8).toUpperCase()}`),
          element('p', `Decisão por ${row.approvedBy} · ${activityDate(row.approvedAt)} · ${row.reason}`));
        if (row.movements.length) details.append(makeTable(['Movimento', 'SKU', 'Data', 'Ajuste físico', 'Ajuste de reserva'],
          row.movements.map(move => [move.id, move.sku, activityDate(move.occurredAt), move.onHandDelta, move.reservedDelta])));
        if (BigInt(row.movementCount) > BigInt(row.movements.length)) details.append(element('p', `Exibindo ${row.movements.length} de ${row.movementCount} movimentos.`));
        const { period, blockers } = row.postingReadiness;
        const posting = blockers.length ? [period, ...blockers.map(code => postingBlockers[code] ?? code)].filter(Boolean).join(' · ')
          : 'Sem lançamento a preparar';
        return [row.sku, row.approvedOn, row.expectedQuantity, row.countedQuantity, row.expectedDelta,
          statuses[row.status], valuation[row.valuationStatus], posting, details];
      });
      const overview = makeTable(['Contagens no recorte', 'Movimento conferido', 'Sem diferença', 'Movimento ausente', 'Movimento divergente'],
        [[summary.total, summary.traceConfirmed, summary.zeroDifference, summary.missingMovement, summary.divergent]]);
      output.replaceChildren(period, overview, rows.length ? makeTable(['SKU', 'Data', 'Saldo esperado', 'Contado', 'Diferença', 'Rastreio', 'Valoração', 'Contabilização', 'Evidências'], rows)
        : element('p', 'Nenhuma contagem aprovada no recorte.'));
      if (truncated) output.append(element('p', `Exibindo as ${rows.length} contagens mais recentes. Refine o período, o SKU ou o rastreio para consultar as demais.`));
      params.set('from', from);
      params.set('to', to);
      const download = element('a', 'Baixar ajustes em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'ajustes-inventario.json';
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.append(element('h3', 'Conferência de ajustes de inventário'), form, output);
  void load();
  return section;
}
