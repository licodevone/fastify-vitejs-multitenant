export function renderCustodyReconciliation({ api, element, field, makeTable }) {
  const path = '/api/stock/transferred-lots/reconciliation';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir custódia', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  output.tabIndex = -1;
  const labels = {
    RECEIPT_MISMATCH: 'Comprovante divergente', RECEIPT_OVERDRAWN: 'Baixas acima do comprovante',
    ALLOCATION_MISMATCH: 'Alocação divergente', MOVEMENT_MISMATCH: 'Movimento físico divergente',
    CUSTODY_BALANCE_MISMATCH: 'Saldo em custódia divergente', INSUFFICIENT_PHYSICAL: 'Físico livre abaixo do total protegido',
  };
  function evidencePanel(sku) {
    const query = new URLSearchParams({ sku, details: '1', evidenceScope: 'ALL' });
    const download = element('a', `Baixar conferência de ${sku} em JSON`);
    download.href = `${path}/export?${query}`;
    const details = element('details');
    const results = element('div');
    results.setAttribute('aria-live', 'polite');
    details.append(element('summary', 'Ver evidências da conciliação'), results, download);
    details.addEventListener('toggle', async () => {
      if (!details.open || details.dataset.loading || details.dataset.loaded) return;
      details.dataset.loading = 'true';
      results.textContent = 'Consultando evidências…';
      try {
        const { evidence } = await api(`${path}?${query}`);
        results.replaceChildren();
        const sections = [
          ['Comprovantes', evidence?.receipts, ['Recebimento', 'Lote', 'Esperado', 'Registrado', 'Disponível'],
            row => [row.receiptId, row.lotCode, row.expectedQuantity, row.recordedQuantity, row.availableQuantity]],
          ['Alocações', evidence?.allocations, ['Solicitação', 'Lote de origem', 'Esperado', 'Alocado', 'Vínculo correto'],
            row => [row.requestId, row.reportId, row.expectedQuantity, row.allocatedQuantity, row.matchesScope ? 'Sim' : 'Não']],
          ['Movimentos', evidence?.movements, ['Origem', 'Operação', 'Delta esperado', 'Delta registrado', 'Registros', 'Só saldo físico'],
            row => [row.sourceId, row.sourceType === 'custody_lot_issue' ? 'Baixa' : 'Estorno',
              row.expectedDelta, row.recordedDelta, row.entryCount, row.stockOnly === null ? '—' : row.stockOnly ? 'Sim' : 'Não']],
        ];
        for (const [title, data, headers, cells] of sections) {
          if (!data?.entries.length) continue;
          results.append(element('h4', `${title} (${data.total})`),
            makeTable(headers, data.entries.map(row => cells(row).map(value => value ?? '—'))));
          if (data.truncated) results.append(element('p', 'Exibindo até 50 registros, com divergências primeiro.'));
        }
        if (!results.childElementCount) results.append(element('p', 'Sem comprovantes, alocações ou movimentos neste recorte.'));
        details.dataset.loaded = 'true';
      } catch (error) { results.textContent = error.message; }
      finally { delete details.dataset.loading; }
    });
    return details;
  }
  form.append(field('sku', 'SKU', { optional: true, maxLength: 80 }),
    field('status', 'Resultado da conferência', { optional: true, choices: [['', 'Todos'], ['MATCHED', 'Conferido'], ['DIVERGENT', 'Com divergências']] }),
    field('issue', 'Tipo de divergência', { optional: true, choices: [['', 'Todos'], ...Object.entries(labels)] }),
    field('minPhysicalGap', 'Insuficiência física mínima', { optional: true, inputMode: 'numeric', maxLength: 30 }),
    field('maxPhysicalGap', 'Insuficiência física máxima', { optional: true, inputMode: 'numeric', maxLength: 30 }), submit);
  let loaded = false;
  function selection() {
    const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    params.set('pagination', '1');
    params.set('summary', '1');
    params.set('physicalGap', '1');
    return params;
  }
  async function load(params = selection()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Conferindo custódia…';
    const query = `?${params}`;
    try {
      const { rows, filteredCount, nextCursor, summary } = await api(path + query);
      output.replaceChildren(rows.length ? makeTable(['SKU', 'Recebido em custódia', 'Liberado', 'Baixa líquida', 'Estornado', 'Saldo em custódia',
        'Físico', 'Reservado', 'Proteção total do SKU', 'Insuficiência física', 'Conferência', 'Evidência'], rows.map(row => {
        return [row.sku, row.receivedQuantity, row.releasedQuantity, row.issuedQuantity, row.reversedQuantity,
          row.protectedQuantity, row.physicalQuantity, row.reservedQuantity, row.totalProtectedQuantity, row.physicalGapQuantity,
          row.issues.map(issue => labels[issue]).join(' · ') || 'Conferido', evidencePanel(row.sku)];
      }))
        : element('p', 'Nenhum registro de custódia no recorte.'));
      output.prepend(element('p', `${filteredCount} SKU(s) no recorte completo · ${summary.matched} conferidos · ${summary.divergent} com divergências.`));
      if (summary.byIssue.length) output.prepend(makeTable(['Tipo de divergência', 'SKUs no recorte completo'],
        summary.byIssue.map(row => [labels[row.issue], row.count])));
      if (params.has('cursor')) output.append(pageControl('Primeira página', params));
      if (nextCursor) output.append(pageControl('Próxima página', params, nextCursor));
      const download = element('a', 'Baixar página da conciliação em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'conciliacao-lotes-custodia.json';
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  function pageControl(label, params, cursor) {
    const button = element('button', label, 'secondary');
    button.type = 'button';
    button.addEventListener('click', async () => {
      const next = new URLSearchParams(params);
      if (cursor) next.set('cursor', cursor);
      else next.delete('cursor');
      await load(next);
      output.focus();
    });
    return button;
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  panel.append(element('summary', 'Conciliação de lotes em custódia'), form, output);
  return panel;
}
