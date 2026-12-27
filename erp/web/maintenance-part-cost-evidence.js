const movementStates = {
  MATCHED: 'Conferido',
  MISSING: 'Movimento ausente',
  MULTIPLE: 'Mais de um movimento',
  MISMATCH: 'SKU ou quantidades divergentes',
};
const movementLabels = {
  maintenance_part_consume: 'Consumo',
  maintenance_part_reserve: 'Reserva original',
  maintenance_part_reversal: 'Estorno aprovado',
};

function renderMovementTrace(path, sku, { api, element, makeTable }) {
  const section = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const filters = { sku, scope: 'with-reservations' };
  let query = new URLSearchParams(filters);
  const form = element('form', undefined, 'filter');
  const label = element('label', 'Situação da conferência', 'field');
  const statusField = element('select');
  for (const [value, name] of [['', 'Todas'], ...Object.entries(movementStates)]) {
    const option = element('option', name);
    option.value = value;
    statusField.append(option);
  }
  const submit = element('button', 'Consultar movimentos', 'secondary');
  submit.type = 'submit';
  label.append(statusField);
  form.append(label, submit);
  let loaded = false;
  let loading = false;

  async function load(selection) {
    if (loading) return;
    loading = true;
    submit.disabled = true;
    result.textContent = 'Consultando movimentos…';
    try {
      const { operations, nextCursor, summary, filteredCount } = await api(`${path}?${selection}`);
      query = selection;
      result.replaceChildren(operations.length ? makeTable(
        ['Operação', 'Vínculo de origem', 'Saldo esperado', 'Reserva esperada', 'Conferência', 'Movimentos registrados'],
        operations.map(operation => {
          const movements = element('div');
          for (const movement of operation.movements) {
            movements.append(element('p', `#${movement.id} · ${movement.sku} · saldo ${movement.onHandDelta} · reserva ${movement.reservedDelta}`));
          }
          if (!operation.movements.length) movements.textContent = '—';
          if (operation.movementsTruncated) {
            movements.append(element('p', `Exibidos 20 de ${operation.movementCount} movimentos.`));
          }
          return [movementLabels[operation.sourceType],
            operation.sourceId, operation.expectedOnHandDelta, operation.expectedReservedDelta, movementStates[operation.status], movements];
        }),
      ) : element('p', 'Nenhuma operação neste recorte.'));
      if (summary) result.prepend(
        element('p', `${filteredCount} operação(ões) na seleção.`),
        makeTable(['Situação no escopo do SKU', 'Operações'], Object.entries(movementStates).map(([status, label]) => [label, summary[status]])),
      );
      const download = element('a', 'Baixar página de movimentos em JSON', 'secondary');
      download.href = `${path}/export?${selection}`;
      download.download = 'rastreio-movimentos-pecas.json';
      result.append(download);
      if (nextCursor) {
        const next = element('button', 'Próximas operações', 'secondary');
        next.type = 'button';
        const nextQuery = new URLSearchParams(selection);
        nextQuery.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextQuery));
        result.append(next);
      }
      loaded = true;
    } catch (error) {
      result.textContent = error.message;
      loaded = false;
    } finally { loading = false; submit.disabled = false; }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const selection = new URLSearchParams(filters);
    if (statusField.value) selection.set('status', statusField.value);
    void load(selection);
  });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(query); });
  section.append(element('summary', `Movimentos de ${sku}`), form, result);
  return section;
}

export function renderMaintenancePartCostEvidence(order, { api, element, makeTable }) {
  const section = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const statuses = { DIVERGENT: 'Movimento ou quantidade divergente', NO_COST_BASIS: 'Base de custo pendente',
    NO_NET_CONSUMPTION: 'Sem consumo líquido' };
  const releaseStatuses = { MATCHED: 'Conferido', MISSING: 'Movimento ausente', DIVERGENT: 'Movimento ou quantidade divergente',
    UNEXPECTED: 'Movimento sem liberação registrada' };
  let loading = false;
  let loaded = false;
  const path = `/api/maintenance/orders/${encodeURIComponent(order.id)}/part-cost-evidence`;
  section.addEventListener('toggle', async () => {
    if (!section.open || loading || loaded) return;
    loading = true;
    result.textContent = 'Consultando reservas, liberações, consumo e estornos…';
    try {
      const [{ rows }, { rows: reservations }, { rows: releases }] = await Promise.all([
        api(path), api(`${path}/reservations`), api(`${path}/releases`),
      ]);
      const download = element('a', 'Baixar conferência das reservas em JSON', 'secondary');
      download.href = `${path}/reservations?download=1`;
      const releaseDownload = element('a', 'Baixar conferência das liberações em JSON', 'secondary');
      releaseDownload.href = `${path}/releases?download=1`;
      result.replaceChildren(element('h4', 'Reservas de peças'),
        reservations.length ? makeTable(['SKU', 'Reservado originalmente', 'Reserva em aberto', 'Liberado', 'Consumido',
          'Divergências na reserva original'], reservations.map(row => [row.sku, row.originalQuantity, row.openQuantity,
          row.releasedQuantity, row.consumedQuantity, row.reservationMismatches]))
          : element('p', 'Nenhuma reserva registrada nesta ordem.'), download, element('h4', 'Liberações de peças'),
        releases.length ? makeTable(['SKU', 'Liberação registrada', 'Movimento manual', 'Movimento no encerramento',
          'Diferença', 'Movimentos inválidos', 'Conferência'], releases.map(row => [row.sku, row.releasedQuantity,
          row.manualMovementQuantity, row.orderCloseMovementQuantity, row.quantityDifference, row.invalidMovementCount,
          releaseStatuses[row.status]])) : element('p', 'Nenhuma liberação para conferir nesta ordem.'), releaseDownload,
        element('h4', 'Consumo e estornos'),
        rows.length ? makeTable(['SKU', 'Consumido', 'Estornado', 'Líquido',
        'Divergências de consumo', 'Divergências de estorno', 'Situação'], rows.map(row => [row.sku, row.consumedQuantity,
        row.reversedQuantity, row.netQuantity, row.consumptionMismatches, row.reversalMismatches, statuses[row.status]]))
          : element('p', 'Nenhuma peça consumida nesta ordem.'));
      for (const row of reservations) result.append(renderMovementTrace(`${path}/movements`, row.sku, { api, element, makeTable }));
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  section.append(element('summary', 'Conferência para custeio de peças'), result);
  return section;
}
