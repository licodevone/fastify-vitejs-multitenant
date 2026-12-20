export function renderInventoryAdjustmentReview({ api, element, field, makeTable, activityDate }) {
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir ajustes', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial', { type: 'date', optional: true }),
    field('to', 'Data final', { type: 'date', optional: true }), field('sku', 'SKU', { maxLength: 120, optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { TRACE_CONFIRMED: 'Movimento conferido', ZERO_DIFFERENCE: 'Sem diferença',
    MISSING_MOVEMENT: 'Movimento ausente', DIVERGENT: 'Movimento divergente' };
  const valuation = { PENDING_COST_BASIS: 'Base de custo pendente', NOT_REQUIRED: 'Sem quantidade a valorar' };

  async function load() {
    submit.disabled = true;
    output.textContent = 'Consultando ajustes…';
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    try {
      const { from, to, timeZone, adjustments, truncated } = await api(`/api/stock/inventory-adjustments?${params}`);
      const period = element('p', `${from} a ${to} · ${timeZone}`);
      const rows = adjustments.map(row => {
        const details = element('details');
        details.append(element('summary', `Contagem ${row.countId.slice(0, 8).toUpperCase()}`),
          element('p', `Decisão por ${row.approvedBy} · ${activityDate(row.approvedAt)} · ${row.reason}`));
        if (row.movements.length) details.append(makeTable(['Movimento', 'SKU', 'Data', 'Ajuste físico', 'Ajuste de reserva'],
          row.movements.map(move => [move.id, move.sku, activityDate(move.occurredAt), move.onHandDelta, move.reservedDelta])));
        if (BigInt(row.movementCount) > BigInt(row.movements.length)) details.append(element('p', `Exibindo ${row.movements.length} de ${row.movementCount} movimentos.`));
        return [row.sku, row.approvedOn, row.expectedQuantity, row.countedQuantity, row.expectedDelta,
          statuses[row.status], valuation[row.valuationStatus], details];
      });
      output.replaceChildren(period, rows.length ? makeTable(['SKU', 'Data', 'Saldo esperado', 'Contado', 'Diferença', 'Rastreio', 'Valoração', 'Evidências'], rows)
        : element('p', 'Nenhuma contagem aprovada no período.'));
      if (truncated) output.append(element('p', `Exibindo as ${rows.length} contagens mais recentes. Refine o período ou o SKU para consultar as demais.`));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.append(element('h3', 'Conferência de ajustes de inventário'), form, output);
  void load();
  return section;
}
