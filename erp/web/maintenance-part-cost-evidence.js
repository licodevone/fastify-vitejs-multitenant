const movementStates = {
  MATCHED: 'Conferido',
  MISSING: 'Movimento ausente',
  MULTIPLE: 'Mais de um movimento',
  MISMATCH: 'SKU ou quantidades divergentes',
};

function renderMovementTrace(path, sku, { api, element, makeTable }) {
  const section = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  let query = new URLSearchParams({ sku });
  let loaded = false;
  let loading = false;

  async function load(selection) {
    if (loading) return;
    loading = true;
    result.textContent = 'Consultando movimentos…';
    try {
      const { operations, nextCursor } = await api(`${path}?${selection}`);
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
          return [operation.sourceType === 'maintenance_part_consume' ? 'Consumo' : 'Estorno aprovado',
            operation.sourceId, operation.expectedOnHandDelta, operation.expectedReservedDelta, movementStates[operation.status], movements];
        }),
      ) : element('p', 'Nenhuma operação neste recorte.'));
      const download = element('a', 'Baixar página de movimentos em JSON', 'secondary');
      download.href = `${path}/export?${selection}`;
      download.download = 'rastreio-movimentos-pecas.json';
      result.append(download);
      if (nextCursor) {
        const next = element('button', 'Próximas operações', 'secondary');
        next.type = 'button';
        const nextQuery = new URLSearchParams({ sku, cursor: nextCursor });
        next.addEventListener('click', () => void load(nextQuery));
        result.append(next);
      }
      loaded = true;
    } catch (error) {
      result.textContent = error.message;
      loaded = false;
    } finally { loading = false; }
  }

  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(query); });
  section.append(element('summary', `Movimentos de ${sku}`), result);
  return section;
}

export function renderMaintenancePartCostEvidence(order, { api, element, makeTable }) {
  const section = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const statuses = { DIVERGENT: 'Movimento ou quantidade divergente', NO_COST_BASIS: 'Base de custo pendente',
    NO_NET_CONSUMPTION: 'Sem consumo líquido' };
  let loading = false;
  let loaded = false;
  const path = `/api/maintenance/orders/${encodeURIComponent(order.id)}/part-cost-evidence`;
  section.addEventListener('toggle', async () => {
    if (!section.open || loading || loaded) return;
    loading = true;
    result.textContent = 'Consultando consumo e estornos…';
    try {
      const { rows } = await api(path);
      result.replaceChildren(rows.length ? makeTable(['SKU', 'Consumido', 'Estornado', 'Líquido',
        'Divergências de consumo', 'Divergências de estorno', 'Situação'], rows.map(row => [row.sku, row.consumedQuantity,
        row.reversedQuantity, row.netQuantity, row.consumptionMismatches, row.reversalMismatches, statuses[row.status]]))
        : element('p', 'Nenhuma peça consumida nesta ordem.'));
      for (const row of rows) result.append(renderMovementTrace(`${path}/movements`, row.sku, { api, element, makeTable }));
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  section.append(element('summary', 'Conferência para custeio de peças'), result);
  return section;
}
