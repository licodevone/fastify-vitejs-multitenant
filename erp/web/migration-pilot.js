export function renderOpeningStock(container, { data, actor, api, element, button, field, makeTable, openOperationalForm, reload, feedback }) {
  const base = '/api/stock/opening-batches';
  const heading = element('h2', 'Saldos iniciais de estoque');
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const file = field('batch', 'Arquivo JSON de saldos', { type: 'file' });
  file.querySelector('input').accept = '.json,application/json';
  const submit = element('button', 'Conferir arquivo', 'secondary');
  submit.type = 'submit';
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  form.append(file, submit);
  let selection = 0;
  file.addEventListener('change', () => { selection += 1; result.replaceChildren(); });
  section.append(element('p', 'O arquivo deve ter reference, cutoffDate no formato AAAA-MM-DD e entries com sku e quantity inteira positiva.'), form, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    const version = selection;
    result.replaceChildren();
    try {
      const upload = new FormData(form).get('batch');
      if (!upload?.size || upload.size > 48 * 1024) throw new Error('Selecione um JSON de até 48 KiB.');
      let payload;
      try { payload = JSON.parse(await upload.text()); } catch { throw new Error('O arquivo não contém JSON válido.'); }
      const { preview } = await api(`${base}/preview`, payload);
      if (selection !== version) return;
      result.append(element('h3', `${preview.reference} · corte em ${preview.cutoffDate}`), makeTable(['Linha', 'SKU', 'Quantidade', 'Conferência'],
        preview.rows.map(row => [row.row, row.sku ?? '—', row.quantity ?? '—', row.issues.map(issue => issue.message ?? issue).join(' · ') || 'Conferida'])));
      if (preview.referenceConflict) result.append(element('p', 'A referência já está cadastrada nesta filial.'));
      if (preview.ready && actor.role === 'warehouse') {
        const key = crypto.randomUUID();
        const create = button('Registrar lote para aprovação', async () => {
          create.disabled = true;
          try {
            await api(base, payload, key);
            await reload();
            feedback('Lote registrado. O saldo só muda depois da aprovação.');
          } catch (error) { feedback(error.message, true); }
          finally { create.disabled = false; }
        });
        result.append(create);
      }
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  const labels = { DRAFT: 'Aguardando aprovação', APPLIED: 'Aplicado', REJECTED: 'Rejeitado' };
  const rowFor = batch => {
    const actions = element('div', undefined, 'filter');
    if (actor.role === 'controller' && batch.status === 'DRAFT') {
      for (const [action, label] of [['apply', 'Aplicar saldo'], ['reject', 'Rejeitar lote']]) {
        actions.append(button(label, () => openOperationalForm(label, `${base}/${encodeURIComponent(batch.id)}/actions/${action}`, [{ name: 'reason', label: 'Justificativa' }])));
      }
    }
    return [batch.reference, batch.cutoffDate, labels[batch.status], batch.entries.map(entry => `${entry.sku} × ${entry.quantity}`).join(' · '), batch.reason ?? '—', actions];
  };
  const filters = element('form', undefined, 'filter');
  const search = element('button', 'Consultar lotes de abertura', 'secondary');
  search.type = 'submit';
  filters.append(field('status', 'Situação do lote de abertura', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('q', 'Referência do lote de abertura', { optional: true, maxLength: 100 }), search);
  const output = element('div');
  const status = element('p');
  status.setAttribute('role', 'status');
  const download = element('a', 'Baixar lotes de abertura em JSON', 'secondary');
  function show(batches, query = '') {
    output.replaceChildren(batches.length ? makeTable(['Referência', 'Corte', 'Situação', 'Itens', 'Decisão', 'Ações'], batches.map(rowFor))
      : element('p', 'Nenhum lote neste recorte da filial.'));
    for (const batch of batches.filter(row => row.status === 'APPLIED')) output.append(renderOpeningStockReconciliations({
      batch, actor, api, element, button, makeTable, openOperationalForm,
    }));
    download.href = `${base}/export${query}`;
    status.textContent = batches.length === 100 ? 'Exibindo até 100 lotes.' : '';
  }
  filters.addEventListener('submit', async event => {
    event.preventDefault();
    if (search.disabled) return;
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(filters)) if (value.trim()) params.set(key, value.trim());
    const query = params.size ? `?${params}` : '';
    search.disabled = true;
    status.textContent = 'Consultando lotes de abertura…';
    try {
      const { batches } = await api(base + query);
      show(batches, query);
    } catch (error) { status.textContent = error.message; }
    finally { search.disabled = false; }
  });
  show(data.batches);
  container.replaceChildren(heading, section, renderOpeningStockCoverage({ actor, api, element, button, field, makeTable, openOperationalForm }),
    element('h3', 'Lotes registrados'), filters, status, download, output);
}

const openingStockCauseLabels = { MISSING_MOVEMENT: 'Movimento ausente', UNEXPECTED_MOVEMENT: 'Movimento para SKU fora do lote',
  MULTIPLE_MOVEMENTS: 'Mais de um movimento', QUANTITY_MISMATCH: 'Quantidade divergente', RESERVATION_MISMATCH: 'Reserva divergente' };

function renderOpeningStockCoverage({ actor, api, element, button, field, makeTable, openOperationalForm }) {
  const path = '/api/stock/opening-coverage';
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir cobertura', 'secondary');
  submit.type = 'submit';
  const statuses = { UNCHECKED: 'Sem conferência', PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const liveStatuses = { MATCHED: 'Conferem', DIVERGENT: 'Divergentes', EMPTY: 'Sem linhas nem movimentos' };
  const trends = { INCREASED: 'Mais SKUs divergentes', DECREASED: 'Menos SKUs divergentes', SAME_COUNT: 'Mesma contagem',
    UNCHECKED: 'Sem conferência registrada', EMPTY: 'Sem dados atuais' };
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  form.append(field('from', 'Corte inicial', { type: 'date', optional: true }), field('to', 'Corte final', { type: 'date', optional: true }),
    field('reviewedFrom', 'Revisadas a partir de (UTC)', { type: 'date', optional: true }),
    field('reviewedTo', 'Revisadas até (UTC)', { type: 'date', optional: true }),
    field('status', 'Situação da última conferência', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }),
    field('differences', 'Divergências da última conferência', { optional: true, choices: [
      ['', 'Todas'], ['WITH_DIFFERENCES', 'Com divergências'], ['WITHOUT_DIFFERENCES', 'Sem divergências'],
    ] }),
    field('liveStatus', 'Diagnóstico dos movimentos atuais', { optional: true, choices: [
      ['', 'Não calcular'], ['ALL', 'Todos os resultados'], ...Object.entries(liveStatuses),
    ] }),
    field('liveCause', 'Causa atual', { optional: true, choices: [
      ['', '—'], ['ALL', 'Mostrar todas as causas'], ...Object.entries(openingStockCauseLabels),
    ] }), field('differenceTrend', 'Variação da contagem de SKUs divergentes', { optional: true,
      choices: [['', 'Omitir'], ['ALL', 'Todas'], ...Object.entries(trends)] }), submit);
  async function load(params = new URLSearchParams()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando cobertura…';
    try {
      const { summary, liveSummary, liveCauseSummary, differenceTrendSummary, matchingCount, batches, nextCursor } = await api(`${path}?${params}`);
      output.replaceChildren(makeTable(['Lotes aplicados', 'Sem conferência', 'Em revisão', 'Aprovada', 'Rejeitada'],
        [[summary.applied, summary.unchecked, summary.pending, summary.approved, summary.rejected]]));
      output.append(element('p', `Lotes no recorte: ${matchingCount}`));
      if (liveSummary) output.append(makeTable(['Lotes com movimentos conferidos', 'Lotes com diferenças atuais', 'Lotes sem linhas nem movimentos'],
        [[liveSummary.matched, liveSummary.divergent, liveSummary.empty]]));
      if (liveCauseSummary) {
        const causes = Object.entries(openingStockCauseLabels).filter(([code]) => liveCauseSummary[code]);
        output.append(causes.length ? makeTable(['Causa atual no período', 'Lotes afetados', 'Ocorrências por SKU'],
          causes.map(([code, label]) => [label, liveCauseSummary[code].batches, liveCauseSummary[code].skuOccurrences]))
          : element('p', 'Nenhuma causa de divergência atual neste período.'));
      }
      if (differenceTrendSummary) output.append(makeTable(['Variação no período de corte', 'Lotes'],
        Object.entries(trends).map(([code, label]) => [label, differenceTrendSummary[code] ?? '0'])));
      const columns = ['Lote', 'Data de corte', 'Última conferência', 'Data da revisão (UTC)', 'Divergências registradas'];
      if (liveSummary) columns.push('Movimentos atuais', 'Diferenças atuais por SKU');
      if (liveCauseSummary) columns.push('Causas atuais por lote');
      if (differenceTrendSummary) columns.push('Variação', 'Diferença na contagem');
      columns.push('Histórico');
      output.append(batches.length ? makeTable(columns,
        batches.map(row => [row.reference, row.cutoffDate, statuses[row.status], row.reviewedAt?.slice(0, 10) ?? '—', row.differenceCount ?? '—',
          ...(liveSummary ? [liveStatuses[row.liveStatus], row.liveStatus === 'EMPTY' ? '—' : row.liveDifferenceCount] : []),
          ...(liveCauseSummary ? [Object.entries(openingStockCauseLabels)
            .filter(([code]) => row.liveCauseCounts[code])
            .map(([code, label]) => `${label} (${row.liveCauseCounts[code]})`).join(' · ') || '—'] : []),
          ...(differenceTrendSummary ? [trends[row.differenceTrend], row.differenceDelta ?? '—'] : []),
          renderOpeningStockReconciliations({ batch: { id: row.batchId, reference: row.reference }, actor, api, element, field, button, makeTable, openOperationalForm })]))
        : element('p', 'Nenhum lote aplicado neste recorte.'));
      const download = element('a', 'Baixar cobertura em JSON', 'secondary');
      const exportParams = new URLSearchParams(params);
      exportParams.set('download', '1');
      download.href = `${path}?${exportParams}`;
      output.append(download);
      if (params.has('cursor')) {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        output.append(button('Primeira página', () => load(first)));
      }
      if (nextCursor) {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        output.append(button('Próxima página', () => load(next)));
      }
      details.dataset.loaded = 'true';
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    if (params.get('liveStatus') === 'ALL') {
      params.delete('liveStatus');
      params.set('live', '1');
    }
    if (params.get('liveCause') === 'ALL') {
      params.delete('liveCause');
      params.set('liveCauses', '1');
    }
    void load(params);
  });
  details.addEventListener('toggle', () => { if (details.open && !details.dataset.loaded) void load(); });
  details.append(element('summary', 'Cobertura de conferência da abertura de estoque'), form, output);
  return details;
}

export function renderOpeningStockReconciliations({ batch, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = '/api/stock/opening-batches';
  const path = batch ? `${base}/${encodeURIComponent(batch.id)}/reconciliations` : '/api/stock/opening-reconciliations';
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  details.append(element('summary', batch ? `Conferência do lote ${batch.reference}` : 'Conferência de saldos iniciais de estoque'));
  const labels = { PENDING: 'Em revisão', APPROVED: 'Conferida', REJECTED: 'Rejeitada' };
  const results = { MATCHED: 'Conferida', MISSING: 'Movimento ausente', MISMATCHED: 'Divergente', UNEXPECTED: 'Movimento adicional' };
  const causes = openingStockCauseLabels;
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  function showCurrentEvidence(id) {
    const evidencePath = `${base}/${encodeURIComponent(id)}/current-evidence`;
    const evidence = element('details');
    const form = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar evidência atual', 'secondary');
    const panel = element('div');
    submit.type = 'submit';
    panel.setAttribute('aria-live', 'polite');
    form.append(field('sku', 'SKU exato', { optional: true, maxLength: 120 }),
      field('result', 'Resultado por SKU', { optional: true, choices: [['', 'Todos'], ...Object.entries(results)] }),
      field('cause', 'Causa da divergência', { optional: true, choices: [['', 'Todas'], ...Object.entries(causes)] }),
      field('direction', 'Diferença física', { optional: true, choices: [
        ['', 'Todas'], ['SHORTAGE', 'Falta'], ['EXCESS', 'Excesso'], ['BALANCED', 'Sem diferença física'],
      ] }), submit);
    async function loadEvidence(params) {
      if (submit.disabled) return;
      submit.disabled = true;
      panel.textContent = 'Consultando movimentos da abertura…';
      try {
        params.set('diagnostics', '1');
        const { summary, causeCounts, directionCounts, rows, nextCursor } = await api(`${evidencePath}?${params}`);
        const download = element('a', 'Baixar página da evidência em JSON', 'secondary');
        download.href = `${evidencePath}?${params}&download=1`;
        panel.replaceChildren(
          makeTable(['SKUs no lote e nos movimentos', 'Conferidos', 'Ausentes', 'Divergentes', 'Adicionais', 'No recorte'],
            [[summary.total, summary.matched, summary.missing, summary.mismatched, summary.unexpected, summary.filteredCount]]),
          makeTable(['SKUs com falta no recorte', 'SKUs com excesso no recorte', 'SKUs sem diferença física no recorte'],
            [[directionCounts.shortage, directionCounts.excess, directionCounts.balanced]]),
          element('p', 'Causas em todo o lote. Um SKU pode ter mais de uma causa.'),
          makeTable(['Causa', 'SKUs'], Object.entries(causes).map(([code, label]) => [label, causeCounts[code] ?? '0'])),
          rows.length ? makeTable(['SKU', 'Esperado', 'Registrado', 'Diferença física', 'Reservado', 'Movimentos', 'Resultado', 'Causas'],
            rows.map(row => [row.sku, row.expectedQuantity ?? '—', row.actualQuantity ?? '—',
              row.quantityDelta, row.reservedDelta ?? '—', row.movementCount, results[row.result],
              row.causes.map(code => causes[code]).join(' · ') || '—']))
            : element('p', 'Nenhum SKU nesta página.'),
          download,
        );
        if (params.has('cursor')) panel.append(button('Primeira página', () => {
          const first = new URLSearchParams(params);
          first.delete('cursor');
          void loadEvidence(first);
        }));
        if (nextCursor) panel.append(button('Próxima página', () => {
          const next = new URLSearchParams(params);
          next.set('cursor', nextCursor);
          void loadEvidence(next);
        }));
        evidence.dataset.loaded = 'true';
      } catch (error) { panel.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      void loadEvidence(params);
    });
    evidence.addEventListener('toggle', () => {
      if (evidence.open && !evidence.dataset.loaded) void loadEvidence(new URLSearchParams());
    });
    evidence.append(element('summary', 'Inspecionar evidência atual por SKU'), form, panel);
    return evidence;
  }
  function downloadReport({ id, reference }) {
    const download = element('a', 'Baixar conferências do lote em JSON', 'secondary');
    download.href = `${base}/${encodeURIComponent(id)}/reconciliations/export`;
    download.download = 'conferencia-estoque-inicial.json';
    download.setAttribute('aria-label', `Baixar conferências do lote ${reference} em JSON`);
    return download;
  }
  function showComparison(recordPath) {
    const comparison = element('details');
    const panel = element('div');
    panel.setAttribute('aria-live', 'polite');
    comparison.append(element('summary', 'Comparar com movimentos atuais'), panel);
    const comparisonLabels = {
      MATCHED: 'A evidência registrada corresponde aos movimentos atuais.',
      CHANGED: 'A evidência registrada e o confronto atual apresentam diferenças.',
      PARTIAL: 'As linhas disponíveis correspondem. A comparação é parcial.',
    };
    const describe = row => row
      ? `${results[row.result]} · linha ${row.lineNumber ?? '—'} · esperado ${row.expectedQuantity ?? '—'} · saldo ${row.actualQuantity ?? '—'} · reserva ${row.reservedDelta ?? '—'} · ${row.movementCount} movimento(s) · primeiro ID ${row.movementId ?? '—'}`
      : 'Sem linha no recorte';
    comparison.addEventListener('toggle', async () => {
      if (!comparison.open || comparison.dataset.loading) return;
      comparison.dataset.loading = 'true';
      panel.textContent = 'Comparando evidências…';
      try {
        const { comparisonStatus, recorded, current, changes, completeComparison } = await api(`${recordPath}/comparison`);
        const download = element('a', 'Baixar comparação em JSON', 'secondary');
        download.href = `${recordPath}/comparison?download=1`;
        panel.replaceChildren(element('p', comparisonLabels[comparisonStatus]), makeTable(['Evidência', 'Referência', 'Corte', 'Divergências'], [
          ['Registrada', recorded.reference, recorded.cutoffDate, recorded.differenceCount],
          ['Atual', current.reference, current.cutoffDate, current.differenceCount],
        ]));
        if (recorded.rowsTruncated || current.rowsTruncated) panel.append(element('p', completeComparison
          ? 'A conferência abrange todos os SKUs. O detalhe mostra até 250 linhas por evidência.'
          : 'A comparação por SKU usa até 250 linhas por evidência.'));
        if (changes.length) panel.append(makeTable(['SKU', 'Registrado', 'Atual'],
          changes.map(change => [change.sku, describe(change.recorded), describe(change.current)])));
        panel.append(download);
      } catch (error) { panel.textContent = error.message; }
      finally { delete comparison.dataset.loading; }
    });
    return comparison;
  }
  async function load(params = new URLSearchParams(batch ? {} : { limit: '25' })) {
    if (details.dataset.loading) return;
    details.dataset.loading = 'true';
    output.textContent = 'Consultando conferências do estoque…';
    try {
      const query = params.size ? `?${params}` : '';
      const { reconciliations, truncated, total, nextCursor } = await api(path + query);
      const asOf = params.get('asOf');
      output.replaceChildren();
      if (asOf) output.append(element('p', `Conferências e pareceres registrados até ${asOf} (UTC).`));
      if (batch) output.append(showCurrentEvidence(batch.id), downloadReport(batch));
      else {
        const download = element('a', 'Baixar resumo deste recorte em JSON', 'secondary');
        download.href = `${path}/export${query}`;
        output.append(download);
      }
      if (batch && actor.role === 'warehouse' && !reconciliations.some(row => row.status !== 'REJECTED')) output.append(button(
        'Registrar conferência do lote', () => openOperationalForm('Registrar conferência de estoque inicial', path, [
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reason,
        ], 'A conferência compara o lote aplicado com os movimentos registrados na abertura.'),
      ));
      const linkedBatches = new Set();
      const rows = reconciliations.map(record => {
        const controls = element('div', undefined, 'filter');
        const recordPath = `${base}/${encodeURIComponent(record.batchId)}/reconciliations/${encodeURIComponent(record.id)}`;
        controls.append(showComparison(recordPath));
        if (!asOf && !batch && !linkedBatches.has(record.batchId)) {
          controls.append(showCurrentEvidence(record.batchId), downloadReport({ id: record.batchId, reference: record.reference }));
          linkedBatches.add(record.batchId);
        }
        if (!asOf && actor.role === 'accounting_manager' && record.status === 'PENDING' && actor.id !== record.createdBy) {
          const decisions = record.differenceCount === 0 && !record.rowsTruncated
            ? [['approve', 'Aprovar'], ['reject', 'Rejeitar']] : [['reject', 'Rejeitar']];
          for (const [decision, label] of decisions) controls.append(button(label, () => openOperationalForm(`${label} conferência`,
            `${recordPath}/review`, [reason], '', { decision })));
        }
        const snapshot = element('details');
        snapshot.append(element('summary', 'Ver confronto por SKU'), element('p', `UUID do lote: ${record.batchId}`),
          makeTable(['Linha', 'SKU', 'Esperado', 'Registrado', 'Reservado', 'Movimento', 'Resultado'],
          record.rows.map(row => [row.lineNumber ?? '—', row.sku, row.expectedQuantity, row.actualQuantity, row.reservedDelta, row.movementId ?? '—', results[row.result]])));
        if (record.rowsTruncated) snapshot.append(element('p', 'Exibindo um recorte das linhas de evidência.'));
        return [record.reference, record.cutoffDate, labels[record.status], record.differenceCount, record.evidenceReference,
          record.reviewReason ?? record.reason, snapshot, controls];
      });
      output.append(rows.length ? makeTable(['Lote', 'Corte', 'Situação', 'Divergências', 'Evidência', 'Parecer', 'Itens', 'Ações'], rows)
        : element('p', 'Nenhuma conferência registrada neste recorte.'));
      if (total !== undefined) output.append(element('p', `${total} conferências no recorte.`));
      else if (truncated) output.append(element('p', 'Exibindo as conferências mais recentes.'));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (params.has('cursor')) output.append(button('Primeira página', () => visit()));
      if (nextCursor) output.append(button('Próxima página', () => visit(nextCursor)));
      details.dataset.loaded = 'true';
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  }
  if (!batch) {
    const form = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar conferências', 'secondary');
    submit.type = 'submit';
    form.append(field('status', 'Situação da conferência', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
      field('batchId', 'UUID do lote', { optional: true, maxLength: 36 }),
      field('cutoffFrom', 'Data de corte inicial', { optional: true, type: 'date' }),
      field('cutoffTo', 'Data de corte final', { optional: true, type: 'date' }),
      field('asOf', 'Situação até (UTC)', { optional: true, type: 'date' }),
      field('differences', 'Resultado do confronto', { optional: true, choices: [
        ['', 'Todos'], ['WITH_DIFFERENCES', 'Com divergências'], ['WITHOUT_DIFFERENCES', 'Sem divergências'],
      ] }), submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (details.dataset.loading) return;
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      params.set('limit', '25');
      submit.disabled = true;
      try { await load(params); }
      finally { submit.disabled = false; }
    });
    details.append(form);
  }
  details.append(output);
  if (!batch) details.append(renderOpeningStockCoverage({ actor, api, element, button, field, makeTable, openOperationalForm }));
  details.addEventListener('toggle', () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  return details;
}

function renderPayrollDossier(path, { api, element, field, makeTable, statuses, asOf }) {
  const panel = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar histórico', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const download = element('a', asOf ? 'Baixar dossiê no corte em JSON' : 'Baixar dossiê atual em JSON', 'secondary');
  download.href = `${path}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ''}`;
  form.append(field('asOf', 'Data de corte (UTC)', { type: 'date', optional: true, value: asOf ?? '' }), submit);
  panel.append(element('summary', 'Dossiê do movimento'), download, form, output);
  const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'UTC' });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const cutoff = new FormData(form).get('asOf');
    const query = cutoff ? `?${new URLSearchParams({ asOf: cutoff })}` : '';
    submit.disabled = true;
    output.textContent = 'Consultando histórico…';
    try {
      const { input } = await api(path + query);
      const exportLink = element('a', 'Baixar histórico consultado em JSON', 'secondary');
      exportLink.href = `${path}/export${query}`;
      const scope = input.asOf ? `Histórico até o fim de ${input.asOf} (UTC).` : 'Histórico atual.';
      const assignment = input.assignmentValid ? 'Dentro da vigência' : 'Fora da vigência';
      output.replaceChildren(element('p', `${scope} Vínculo pelo cadastro atual: ${assignment}.`),
        makeTable(['Versão', 'Registro em UTC', 'Situação', 'Data do movimento', 'Quantidade', 'Justificativa'],
          input.history.map(row => [row.version, dateTime.format(new Date(row.actedAt)), statuses[row.status],
            row.eventDate, row.quantity, row.reviewReason ?? '—'])), exportLink);
      if (input.historyTruncated) output.append(element('p', 'Exibindo as 100 revisões mais recentes do recorte.'));
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  return panel;
}

export function renderPayroll(container, { actor, api, element, button, field, makeTable, openOperationalForm, initialMonth, periodChanged }) {
  const base = '/api/payroll';
  const title = element('h2', 'Movimentos internos de folha');
  const form = element('form', undefined, 'filter');
  const statuses = { DRAFT: 'Rascunho', SUBMITTED: 'Em revisão', APPROVED: 'Aprovado internamente', REJECTED: 'Rejeitado' };
  const units = { hours: 'Horas', days: 'Dias', units: 'Unidades' };
  const submit = element('button', 'Consultar movimentos', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência', { type: 'month', value: initialMonth }),
    field('status', 'Situação', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }),
    field('assignmentValidity', 'Vínculo na data do movimento', { optional: true,
      choices: [['', 'Todos'], ['VALID', 'Dentro da vigência'], ['INVALID', 'Fora da vigência']] }),
    field('categoryCode', 'Código da categoria', { optional: true, maxLength: 40 }),
    field('eventFrom', 'Movimento a partir de', { type: 'date', optional: true }),
    field('eventTo', 'Movimento até', { type: 'date', optional: true }),
    field('reference', 'Referência interna completa', { optional: true, maxLength: 80 }),
    field('collaboratorCode', 'Código do colaborador', { optional: true, maxLength: 32 }),
    field('reviewTargetHours', 'Meta interna de revisão (h)', { type: 'number', min: 1, max: 87600, optional: true }), submit);
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  container.replaceChildren(title, element('p', 'Registre quantidades de referência. Este piloto não calcula remuneração nem envia eventos ao eSocial.'), form, result);
  async function load() {
    if (submit.disabled) return;
    const filters = new FormData(form);
    const period = filters.get('period');
    periodChanged(period);
    const query = new URLSearchParams({ period, reviewFlow: '1' });
    const inputQuery = new URLSearchParams([...filters].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    if (inputQuery.has('reviewTargetHours')) {
      query.set('reviewTargetHours', inputQuery.get('reviewTargetHours'));
      inputQuery.delete('reviewTargetHours');
    }
    if (inputQuery.has('categoryCode')) inputQuery.set('categoryCode', inputQuery.get('categoryCode').toUpperCase());
    submit.disabled = true;
    result.textContent = 'Carregando competência…';
    try {
      const [{ categories }, firstPage, { preview }] = await Promise.all([
        api(`${base}/categories`), api(`${base}/inputs?${inputQuery}`), api(`${base}/preview?${query}`),
      ]);
      const controls = element('div', undefined, 'panel-head');
      controls.append(element('h3', `Competência ${period}`));
      const download = element('a', 'Baixar categorias de folha em JSON', 'secondary');
      download.href = `${base}/categories/export`;
      controls.append(download);
      if (actor.role === 'payroll_officer') controls.append(button('Cadastrar categoria', () => openOperationalForm('Cadastrar categoria interna', `${base}/categories`, [
        { name: 'code', label: 'Código' }, { name: 'name', label: 'Nome' },
        { name: 'unit', label: 'Unidade', options: { choices: Object.entries(units) } },
      ])));
      const inputRow = input => {
        const actions = element('div', undefined, 'filter');
        const inputPath = `${base}/inputs/${encodeURIComponent(input.id)}`;
        const url = `${inputPath}/actions`;
        actions.append(renderPayrollDossier(inputPath, { api, element, field, makeTable, statuses }));
        if (actor.role === 'payroll_preparer' && actor.id === input.ownerId && ['DRAFT', 'REJECTED'].includes(input.status)) {
          actions.append(button('Revisar dados', () => openOperationalForm('Revisar movimento', `${url}/revise`, [
            { name: 'eventDate', label: 'Data do movimento', options: { type: 'date', value: input.eventDate } },
            { name: 'quantity', label: 'Quantidade decimal', options: { value: input.quantity } },
          ], '', { version: input.version })));
          if (input.status === 'DRAFT') actions.append(button('Enviar para revisão', () => openOperationalForm('Enviar movimento', `${url}/submit`, [],
            'Confirme o envio para revisão independente.', { version: input.version })));
        }
        if (actor.role === 'payroll_officer' && input.status === 'SUBMITTED') for (const [decision, label] of [['approve','Aprovar'],['reject','Rejeitar']]) {
          actions.append(button(label, () => openOperationalForm(`${label} movimento`, `${url}/review`, [{ name: 'reason', label: 'Justificativa' }],
            '', { version: input.version, decision })));
        }
        return [input.reference, input.collaboratorCode, input.categoryName, input.eventDate, input.quantity,
          input.assignmentValid ? statuses[input.status] : `${statuses[input.status]} · atribuição fora da vigência`, actions];
      };
      const records = element('div');
      const notice = element('p');
      notice.setAttribute('role', 'status');
      let cursor = firstPage.nextCursor;
      const more = button('Carregar mais movimentos', async () => {
        more.disabled = true;
        try {
          const pageQuery = new URLSearchParams(inputQuery);
          pageQuery.set('cursor', cursor);
          const page = await api(`${base}/inputs?${pageQuery}`);
          appendInputs(page.inputs);
          cursor = page.nextCursor;
          more.hidden = !cursor;
          notice.textContent = `Movimentos carregados nesta página: ${page.inputs.length}.`;
        } catch (error) {
          notice.textContent = error.message;
        } finally {
          more.disabled = false;
        }
      });
      function appendInputs(inputs) {
        records.append(inputs.length
          ? makeTable(['Referência', 'Colaborador', 'Categoria', 'Data', 'Quantidade', 'Situação', 'Ações'], inputs.map(inputRow))
          : element('p', 'Nenhum movimento neste recorte.'));
      }
      appendInputs(firstPage.inputs);
      more.hidden = !cursor;
      const readinessLabels = {
        EMPTY: 'A competência está sem apontamentos.',
        PENDING: 'Há pendências na conferência interna da competência.',
        REVIEWED: 'Todos os apontamentos da competência estão aprovados internamente e com vínculo vigente na data registrada.',
      };
      const summaryCount = (status, validity, count) => {
        if (count === 0) return 0;
        const link = button(String(count), () => {
          form.reset();
          form.elements.namedItem('period').value = period;
          form.elements.namedItem('status').value = status;
          form.elements.namedItem('assignmentValidity').value = validity;
          form.elements.namedItem('reviewTargetHours').value = query.get('reviewTargetHours') ?? '';
          void load();
        }, 'table-button');
        const validityLabel = { VALID: 'dentro da vigência do vínculo', INVALID: 'fora da vigência do vínculo' };
        link.setAttribute('aria-label', `Ver ${count} apontamento(s). ${statuses[status] ?? 'Todas as situações'}, ${validityLabel[validity] ?? 'todos os vínculos'}.`);
        return link;
      };
      const summary = makeTable(['Situação', 'Apontamentos', 'Dentro da vigência do vínculo', 'Fora da vigência do vínculo'], [
        ...preview.readiness.byStatus.map(({ status, valid, invalid }) => [statuses[status],
          summaryCount(status, '', valid + invalid), summaryCount(status, 'VALID', valid), summaryCount(status, 'INVALID', invalid)]),
        ['Total', preview.total, preview.total - preview.invalidAssignments, summaryCount('', 'INVALID', preview.invalidAssignments)],
      ]);
      const categorySummary = preview.categoryTotals.length
        ? makeTable(['Categoria', 'Unidade', 'Movimentos', 'Fora da vigência do vínculo', 'Aprovados com vínculo válido', 'Quantidade aprovada com vínculo válido'],
          preview.categoryTotals.map(row => [button(`${row.categoryCode} · ${row.categoryName}`, () => {
            form.elements.namedItem('categoryCode').value = row.categoryCode;
            void load();
          }, 'table-button'), units[row.unit], row.total,
            row.invalidAssignments, row.validApproved, row.approvedQuantity.replace('.', ',')]))
        : element('p', 'Nenhuma categoria com movimentos nesta competência.');
      const monthDownload = element('a', 'Baixar conferência mensal em JSON', 'secondary');
      monthDownload.href = `${base}/preview/export?${query}`;
      result.replaceChildren(controls);
      if (actor.role === 'payroll_preparer' && categories.length) {
        result.append(renderPayrollAssignmentPicker(base, period, categories, { api, button, element, field, openOperationalForm }));
      }
      result.append(element('h4', 'Conferência da competência'),
        element('p', readinessLabels[preview.readiness.status]), summary,
        element('h4', 'Conferência por categoria'), categorySummary);
      const target = preview.reviewTargetHours;
      if (preview.reviewFlow?.length) result.append(element('h4', target === undefined
        ? 'Ciclos de revisão por categoria' : `Ciclos de revisão por categoria · Meta de ${target} h`),
        makeTable(['Categoria', 'Aguardando revisão', 'Aprovações', 'Rejeições', 'Mínimo (h)', 'Média (h)', 'Máximo (h)',
          ...(target === undefined ? [] : ['Decididos no prazo', 'Decididos após a meta', 'Aguardando após a meta'])],
          preview.reviewFlow.map(row => [row.categoryCode, row.pending, row.approved, row.rejected,
            row.minimumHours ?? '—', row.averageHours ?? '—', row.maximumHours ?? '—',
            ...(target === undefined ? [] : [row.withinTarget, row.overTarget, row.pendingOverTarget])])));
      result.append(monthDownload,
        renderPayrollReadiness(base, period, { api, button, element, field, makeTable, statuses, categories }),
        element('h4', 'Apontamentos no recorte selecionado'), records, more, notice);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  void load();
}

function renderPayrollAssignmentPicker(base, period, categories, { api, button, element, field, openOperationalForm }) {
  const section = element('details', undefined, 'accounting-section');
  const filter = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar vínculos', 'secondary');
  submit.type = 'submit';
  filter.append(field('collaboratorCode', 'Código do colaborador', { optional: true, maxLength: 32 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  async function load(selection = new URLSearchParams({ period })) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando vínculos…';
    try {
      const { assignments, nextCursor } = await api(`${base}/assignments?${selection}`);
      output.replaceChildren();
      if (assignments.length) {
        output.append(button('Registrar movimento', () => openOperationalForm('Registrar movimento de folha', `${base}/inputs`, [
          { name: 'assignment', label: 'Vínculo na competência', unpack: true, options: { choices: assignments.map(item => [
            JSON.stringify({ assignmentId: item.assignmentId, collaboratorId: item.collaboratorId }),
            `${item.collaboratorCode} · ${item.positionTitle} · ${item.startsOn}${item.endsOn ? ` a ${item.endsOn}` : ''}`,
          ]) } },
          { name: 'categoryCode', label: 'Categoria interna', options: { choices: categories.map(item => [item.code, item.name]) } },
          { name: 'reference', label: 'Referência interna' },
          { name: 'eventDate', label: 'Data do movimento', options: { type: 'date' } },
          { name: 'quantity', label: 'Quantidade decimal (use ponto)' },
        ], '', { period })));
      } else output.append(element('p', 'Nenhum vínculo neste recorte da competência.'));
      const visit = cursor => {
        const page = new URLSearchParams(selection);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void load(page);
      };
      if (selection.has('cursor')) output.append(button('Primeira página', () => visit()));
      if (nextCursor) output.append(button('Próxima página de vínculos', () => visit(nextCursor)));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  filter.addEventListener('submit', event => {
    event.preventDefault();
    const selection = new URLSearchParams({ period });
    const workerCode = new FormData(filter).get('collaboratorCode').trim();
    if (workerCode) selection.set('collaboratorCode', workerCode);
    void load(selection);
  });
  section.append(element('summary', 'Novo movimento de folha'), filter, output);
  return section;
}

function renderPayrollReadiness(base, period, { api, button, element, field, makeTable, statuses, categories }) {
  const labels = { DRAFT_INPUTS: 'Rascunho', SUBMITTED_INPUTS: 'Aguardando revisão',
    REJECTED_INPUTS: 'Rejeitado', INVALID_ASSIGNMENTS: 'Vínculo fora da vigência' };
  const reviewTimings = { WITHIN_TARGET: 'Dentro da meta', OVER_TARGET: 'Acima da meta' };
  const endpoint = `${base}/readiness`;
  const panel = element('details', undefined, 'accounting-section');
  const filter = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar pendências', 'secondary');
  submit.type = 'submit';
  filter.append(field('blocker', 'Tipo de pendência', { optional: true,
    choices: [['', 'Todos'], ...Object.entries(labels)] }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }),
    field('categoryCode', 'Categoria', { optional: true, choices: [['', 'Todas'], ...categories.map(item => [item.code, item.name])] }),
    field('eventFrom', 'Movimento a partir de', { type: 'date', optional: true }),
    field('eventTo', 'Movimento até', { type: 'date', optional: true }),
    field('minRevisionDays', 'Mínimo de dias desde a revisão vigente', { type: 'number', min: 0, max: 3650, optional: true }),
    field('reviewTargetHours', 'Meta interna de revisão em horas', { type: 'number', min: 1, max: 87600, optional: true }),
    field('reviewTiming', 'Prazo da revisão com meta informada', { optional: true,
      choices: [['', 'Todos'], ...Object.entries(reviewTimings)] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Pendências da competência'), filter, output);
  let loaded = false;
  async function load(selection, cursors = []) {
    if (submit.disabled) return;
    const query = new URLSearchParams(selection);
    query.set('period', period);
    query.set('revisionAge', '1');
    query.set('categorySummary', '1');
    if (cursors.length) query.set('cursor', cursors.at(-1));
    submit.disabled = true;
    output.textContent = 'Consultando pendências…';
    try {
      const report = await api(`${endpoint}?${query}`);
      const download = element('a', 'Baixar esta página em JSON', 'secondary');
      download.href = `${endpoint}?${query}&download=1`;
      const summary = report.blockers.length
        ? makeTable(['Pendência na competência', 'Movimentos'], report.blockers.map(row => [labels[row.code], row.count]))
        : element('p', 'Nenhum movimento com pendência na competência.');
      const hasReviewTarget = report.filters.reviewTargetHours !== undefined;
      const rows = report.inputs.map(input => {
        const dossier = renderPayrollDossier(`${base}/inputs/${encodeURIComponent(input.id)}`,
          { api, element, field, makeTable, statuses, asOf: report.filters.asOf });
        return [input.reference, input.categoryName, input.eventDate, statuses[input.status],
          input.revisionAgeDays, ...(hasReviewTarget ? [reviewTimings[input.reviewTiming] ?? '—'] : []),
          input.blockers.map(code => labels[code]).join(', '), dossier];
      });
      output.replaceChildren(element('p', `${report.filteredTotal} de ${report.total} movimentos pendentes no recorte.`), summary,
        ...(report.categorySummary.length ? [makeTable(['Categoria no recorte', 'Movimentos pendentes', 'Rascunhos',
          'Em revisão', 'Rejeitados', 'Vínculos fora da vigência'], report.categorySummary.map(row =>
          [row.categoryName, row.total, row.draft, row.submitted, row.rejected, row.invalidAssignments]))] : []),
        rows.length ? makeTable(['Referência', 'Categoria', 'Data', 'Situação', 'Dias desde a revisão vigente',
          ...(hasReviewTarget ? ['Prazo da revisão'] : []), 'Pendências', 'Dossiê'], rows)
          : element('p', 'Nenhum movimento pendente nesta página.'), download);
      if (report.filters.asOf) output.prepend(element('p',
        `Revisões registradas até o fim de ${report.filters.asOf} (UTC). A vigência dos vínculos usa o cadastro atual.`));
      if (cursors.length) output.append(button('Página anterior', () => load(selection, cursors.slice(0, -1))));
      if (report.nextCursor) output.append(button('Próxima página', () => load(selection, [...cursors, report.nextCursor])));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  const selection = () => new URLSearchParams([...new FormData(filter)].filter(([, value]) => value));
  filter.addEventListener('submit', event => {
    event.preventDefault();
    void load(selection());
  });
  panel.addEventListener('toggle', () => {
    if (panel.open && !loaded) void load(selection());
  });
  return panel;
}

const transportFiscalFieldLabels = { saleId: 'Venda', shipmentId: 'Expedição', shippedAt: 'Data da expedição', carrierId: 'Transportador',
  carrierName: 'Nome do transportador', carrierVersion: 'Versão do transportador', transportStatus: 'Situação do transporte',
  originJurisdiction: 'Jurisdição de origem' };

function transportFiscalFieldValue(field, value) {
  const statuses = { READY: 'Pronto', DISPATCHED: 'Despachado', DELIVERED: 'Entregue' };
  return (field === 'transportStatus' ? statuses[value] ?? value : value) ?? '—';
}

function renderTransportFiscalComparison(path, { api, element, makeTable }) {
  const details = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  details.append(element('summary', 'Comparar com o transporte atual'), output);
  const messages = { MATCHED: 'A captura corresponde ao transporte atual.', CHANGED: 'Há alterações desde a captura.',
    SOURCE_UNAVAILABLE: 'O transporte de origem está indisponível nesta filial.' };
  details.addEventListener('toggle', async () => {
    if (!details.open || details.dataset.loading) return;
    details.dataset.loading = 'true';
    output.textContent = 'Comparando a captura…';
    try {
      const { comparisonStatus, changes } = await api(`${path}/comparison`);
      output.replaceChildren(element('p', messages[comparisonStatus]));
      if (changes.length) output.append(makeTable(['Campo', 'Captura', 'Atual'],
        changes.map(({ field, captured, current }) => [transportFiscalFieldLabels[field] ?? field,
          transportFiscalFieldValue(field, captured), transportFiscalFieldValue(field, current)])));
      const download = element('a', 'Baixar comparação da prévia em JSON', 'secondary');
      download.href = `${path}/comparison?download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { delete details.dataset.loading; }
  });
  return details;
}

export function renderTransportFiscal(container, { data, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = '/api/fiscal/transport/previews';
  const header = element('div', undefined, 'panel-head');
  header.append(element('h2', 'Pré-conferência fiscal de transporte'));
  if (actor.role === 'transport_fiscal_preparer' && data.sources.length) header.append(button('Preparar versão', () => openOperationalForm('Criar versão interna', base, [
    { name: 'transportId', label: 'Operação de transporte', options: { choices: data.sources.map(item => [item.id, `${item.shipmentId} · ${item.carrierName}`]) } },
    { name: 'model', label: 'Modelo de referência', options: { choices: [['CTE', 'CT-e'], ['MDFE', 'MDF-e']] } }, { name: 'reason', label: 'Justificativa' },
  ])));
  const labels = { DRAFT: 'Em preparação', APPROVED: 'Revisado internamente', RETURNED: 'Devolvido para nova versão' };
  const renderRow = (preview, historical) => {
    const actions = element('div', undefined, 'filter');
    const path = `${base}/${encodeURIComponent(preview.id)}`;
    const dossier = element('a', historical ? 'Baixar dossiê atual em JSON' : 'Baixar dossiê da prévia em JSON', 'secondary');
    dossier.href = `${path}/export`;
    const identity = element('details');
    identity.append(element('summary', 'Ver UUID da prévia'), element('p', preview.id));
    actions.append(dossier, identity);
    if (!historical) actions.append(renderTransportFiscalComparison(path, { api, element, makeTable }));
    if (!historical && actor.role === 'transport_fiscal_reviewer' && preview.status === 'DRAFT' && preview.isLatest) {
      for (const [decision, label] of [['APPROVED', 'Aprovar conferência'], ['RETURNED', 'Devolver']]) actions.append(button(label,
        () => openOperationalForm(label, `${path}/review`, [{ name: 'reason', label: 'Justificativa' }], '', { decision })));
    }
    return [preview.snapshot.shipmentId, preview.model === 'CTE' ? 'CT-e' : 'MDF-e',
      `${preview.version} · ${preview.isLatest ? 'Mais recente' : 'Substituída'}`, preview.snapshot.carrierName,
      preview.originJurisdiction, labels[preview.status] ?? preview.status, actions];
  };
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar prévias', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação da prévia', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }),
    field('model', 'Modelo', { optional: true, choices: [['', 'Todos'], ['CTE', 'CT-e'], ['MDFE', 'MDF-e']] }),
    field('revision', 'Versão da prévia', { optional: true, choices: [['', 'Todas'], ['LATEST', 'Mais recentes'], ['SUPERSEDED', 'Substituídas']] }),
    field('previewId', 'UUID da prévia', { optional: true, maxLength: 36 }),
    field('reviewedFrom', 'Revisada a partir de (UTC)', { type: 'date', optional: true }),
    field('reviewedTo', 'Revisada até (UTC)', { type: 'date', optional: true }),
    field('minPendingHours', 'Horas completas sem parecer na versão mais recente', { type: 'number', optional: true, min: 0, max: 87600 }), submit);
  const output = element('div');
  const notice = element('p');
  notice.setAttribute('role', 'status');
  function show({ previews, nextCursor, filteredCount }, params = new URLSearchParams()) {
    const asOf = params.get('asOf');
    const query = params.size ? `?${params}` : '';
    const download = element('a', 'Baixar esta página de prévias em JSON', 'secondary');
    download.href = `${base}/export${query}`;
    output.replaceChildren(previews.length
      ? makeTable(['Expedição', 'Modelo', 'Versão', 'Transportadora', 'Origem', 'Situação', 'Ações'],
        previews.map(preview => renderRow(preview, Boolean(asOf))))
      : element('p', 'Nenhuma pré-conferência neste recorte da filial.'));
    const controls = element('div', undefined, 'filter');
    if (params.has('cursor')) {
      const first = new URLSearchParams(params);
      first.delete('cursor');
      controls.append(button('Primeira página', () => load(first)));
    }
    if (nextCursor) {
      const next = new URLSearchParams(params);
      next.set('cursor', nextCursor);
      controls.append(button('Próximas prévias', () => load(next)));
    }
    controls.append(download);
    output.append(controls);
    notice.textContent = filteredCount !== undefined ? `${filteredCount} prévias no recorte.`
      : nextCursor ? 'Há mais prévias neste recorte.' : '';
    if (asOf) notice.textContent += ` Situação até ${asOf} (UTC).`;
  }
  async function load(params) {
    if (submit.disabled) return;
    const query = params.size ? `?${params}` : '';
    submit.disabled = true;
    notice.textContent = 'Consultando prévias…';
    try {
      show(await api(base + query), params);
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const entries = [...new FormData(form)].map(([key, value]) => [key, value.trim()]);
    void load(new URLSearchParams(entries.filter(([, value]) => value)));
  });
  show(data);
  container.replaceChildren(header, element('p', 'A conferência preserva os dados da operação de transporte. Nenhum documento fiscal é emitido.'),
    form, notice, output,
    renderFiscalLoadPacket(data.loads, { api, element, field, button, makeTable }));
}

function renderFiscalLoadPacket(registry, { api, element, field, button, makeTable }) {
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h3', 'Dossiê interno de carga'));
  if (!registry.loads.length) {
    section.append(element('p', 'Nenhuma carga disponível para conferência nesta filial.'));
    return section;
  }
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar dossiê', 'secondary');
  submit.type = 'submit';
  form.append(field('loadId', 'Carga', { choices: registry.loads.map(load => [
    load.id, `${load.reference} · ${load.carrierName} · ${load.shipmentCount} expedições`,
  ]) }), submit);
  section.append(form, output);
  if (registry.truncated) section.append(element('p', 'Exibindo as cargas mais recentes.'));
  const states = { DRAFT: 'Em preparação', APPROVED: 'Revisada internamente', RETURNED: 'Devolvida' };
  const issueText = {
    UNSUPPORTED_JURISDICTION: 'Jurisdição fora do recorte deste piloto.',
    LOAD_NOT_RELEASED: 'A carga ainda não está liberada para conferência.',
    INCOMPLETE_SHIPMENT_GROUP: 'O grupo de expedições está incompleto.',
    INACTIVE_SHIPMENT_LINK: 'O vínculo com a expedição foi encerrado.',
    MISSING_PREVIEW: 'Prévia fiscal ausente.',
    PREVIEW_NOT_APPROVED: 'A versão mais recente aguarda revisão ou foi devolvida.',
    PREVIEW_SCOPE_MISMATCH: 'Os dados da prévia divergem dos dados da carga.',
    PREVIEW_SOURCE_CHANGED: 'O transporte mudou desde a captura da prévia aprovada.',
  };
  const label = preview => preview ? `v${preview.version} · ${states[preview.status] ?? preview.status}` : 'Sem prévia';
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = 'Consultando dossiê…';
    const id = new FormData(form).get('loadId');
    try {
      const { packet } = await api(`/api/fiscal/transport/loads/${encodeURIComponent(id)}/packet`);
      output.replaceChildren(element('p', packet.ready ? 'Conferência interna completa.' : 'Conferência interna com pendências.'),
        makeTable(['Expedição', 'CT-e', 'MDF-e'], packet.shipments.map(row => [
          row.shipmentId, label(row.previews.CTE), label(row.previews.MDFE),
        ])));
      if (packet.issues.length) {
        const shipments = new Map(packet.shipments.map(row => [row.transportId, row.shipmentId]));
        output.append(makeTable(['Expedição', 'Modelo', 'Pendência', 'Campo', 'Captura', 'Atual'], packet.issues.flatMap(issue => {
          const context = [shipments.get(issue.transportId) ?? '—', issue.model ? (issue.model === 'CTE' ? 'CT-e' : 'MDF-e') : '—',
            issueText[issue.code] ?? issue.code];
          return issue.changes?.length ? issue.changes.map(({ field, captured, current }) => [
            ...context, transportFiscalFieldLabels[field] ?? field,
            transportFiscalFieldValue(field, captured), transportFiscalFieldValue(field, current),
          ]) : [[...context, '—', '—', '—']];
        })));
      }
      output.append(button('Baixar JSON do dossiê', () => downloadJson(element, packet, `dossie-carga-${packet.load.id}.json`)));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}

export function downloadJson(element, document, filename) {
  const link = element('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(document, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const crossBorderIssues = {
  MISSING_PARTNER_LINK: 'O documento precisa de um parceiro cadastrado.',
  PARTNER_UNAVAILABLE: 'O parceiro informado está indisponível.',
  UNSUPPORTED_CORRIDOR: 'A origem e o destino estão fora do recorte Brasil–Portugal.',
  INVALID_PARTNER_TAX_ID_STRUCTURE: 'A estrutura do identificador fiscal do parceiro precisa de correção.',
  PARTNER_VERSION_CHANGED: 'O cadastro do parceiro mudou após o vínculo com o documento.',
  SOURCE_UNAVAILABLE: 'A situação do documento impede a conferência.',
  UNSUPPORTED_CURRENCY: 'A moeda do documento está fora do recorte da conferência.',
  INVALID_SOURCE_TOTAL: 'O valor registrado precisa de conferência.',
  MISSING_SOURCE_DATE: 'A data de criação do documento está ausente.',
  DATE_BEFORE_SOURCE: 'A data de referência é anterior à criação do documento.',
};

export function renderCrossBorderPreflight(container, registry, context) {
  const { actor, api, element, field, button, makeTable, accountingMoney, statusText, purchaseNumber, openOperationalForm } = context;
  const heading = element('h2', 'Conferência Brasil–Portugal');
  const evidence = renderCrossBorderEvidence(registry.evidence, context);
  if (!registry.sources.length) {
    container.replaceChildren(heading, element('p', 'Nenhuma compra ou venda vinculada a um parceiro ativo do outro país.'), evidence);
    return;
  }
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir operação', 'secondary');
  submit.type = 'submit';
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const kinds = { purchase: 'Compra', sales: 'Venda' };
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  form.append(field('source', 'Documento', { choices: registry.sources.map(source => [
    JSON.stringify({ sourceId: source.sourceId, sourceKind: source.sourceKind }),
    `${kinds[source.sourceKind]} ${purchaseNumber({ id: source.sourceId })} · ${source.partnerName} · ${source.currency}`,
  ]) }), field('businessDate', 'Data de referência', { type: 'date', value: today }), submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(form);
    submit.disabled = true;
    result.textContent = 'Conferindo os dados da operação…';
    try {
      const input = {
        ...JSON.parse(fields.get('source')), businessDate: fields.get('businessDate'),
      };
      const { preflight } = await api('/api/localization/cross-border/preflight', input);
      const { source, endpoints } = preflight;
      const amount = source.totalMinor != null && /^[A-Z]{3}$/.test(source.currency ?? '')
        ? accountingMoney(source.totalMinor, source.currency) : '—';
      result.replaceChildren(element('p', preflight.ready ? 'Dados consistentes para conferência interna.' : 'Há pendências nos dados da operação.'),
        makeTable(['Documento', 'Situação', 'Valor', 'Parceiro'], [[
          `${kinds[source.kind]} ${purchaseNumber(source)}`, statusText(source.status), amount, preflight.partner?.name ?? '—',
        ]]), makeTable(['Ponta da operação', 'País', 'Jurisdição', 'Fuso horário'], [
          ['Origem', endpoints.origin], ['Destino', endpoints.destination],
        ].map(([label, endpoint]) => [label, endpoint?.country ?? '—', endpoint?.jurisdiction ?? '—', endpoint?.timeZone ?? '—'])));
      if (preflight.issues.length) {
        const list = element('ul');
        list.append(...preflight.issues.map(issue => element('li', crossBorderIssues[issue.code] ?? issue.code)));
        result.append(list);
      }
      if (actor.role === 'controller') result.append(button('Registrar conferência para revisão', () => openOperationalForm(
        'Registrar conferência Brasil–Portugal', '/api/localization/cross-border/evidence', [{ name: 'reason', label: 'Justificativa' }],
        'A gravação captura os dados vigentes da operação para análise independente.', input,
      )));
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  container.replaceChildren(heading, element('p', 'A consulta confronta os dados cadastrados nas duas pontas da operação. A verificação fiscal e aduaneira segue seu próprio processo.'), form, result, evidence);
  if (registry.truncated) container.append(element('p', 'Exibindo os documentos mais recentes.'));
}

function renderCrossBorderEvidence(registry, { actor, api, element, field, button, makeTable, openOperationalForm, purchaseNumber, activityDate }) {
  const base = '/api/localization/cross-border/evidence';
  const initialSelection = new URLSearchParams({ limit: '100', summarizeIssues: '1' });
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h3', 'Conferências registradas'));
  const status = { DRAFT: 'Em revisão', APPROVED: 'Aprovada internamente', RETURNED: 'Devolvida' };
  const alerts = element('p');
  alerts.setAttribute('role', 'status');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar evidências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação da evidência', { optional: true, choices: [['', 'Todas'], ...Object.entries(status)] }),
    field('asOf', 'Situação até (UTC)', { optional: true, type: 'date' }),
    field('sourceKind', 'Tipo de documento', { optional: true, choices: [['', 'Todos'], ['purchase', 'Compra'], ['sales', 'Venda']] }),
    field('sourceId', 'UUID do documento', { optional: true, maxLength: 36 }),
    field('evidenceId', 'UUID da evidência', { optional: true, maxLength: 36 }),
    field('partnerId', 'UUID do parceiro registrado', { optional: true, maxLength: 36 }),
    field('originCountry', 'País de origem registrado', { optional: true, maxLength: 2 }),
    field('destinationCountry', 'País de destino registrado', { optional: true, maxLength: 2 }),
    field('currency', 'Moeda registrada', { optional: true, maxLength: 3 }),
    field('minCapturedMinor', 'Valor capturado mínimo em unidades monetárias mínimas', { optional: true, inputMode: 'numeric', maxLength: 30 }),
    field('maxCapturedMinor', 'Valor capturado máximo em unidades monetárias mínimas', { optional: true, inputMode: 'numeric', maxLength: 30 }),
    field('summarizeAmounts', 'Resumo dos valores capturados', { optional: true, choices: [['', 'Omitir'], ['1', 'Mostrar']] }),
    field('readiness', 'Conferência registrada', { optional: true, choices: [['', 'Todas'], ['READY', 'Consistente'], ['INCOMPLETE', 'Com pendências']] }),
    field('issueCode', 'Pendência registrada na captura', { optional: true, choices: [['', 'Todas'], ...Object.entries(crossBorderIssues)] }),
    field('businessFrom', 'Data de referência inicial', { optional: true, type: 'date' }),
    field('businessTo', 'Data de referência final', { optional: true, type: 'date' }),
    field('reviewedFrom', 'Data inicial do parecer (UTC)', { optional: true, type: 'date' }),
    field('reviewedTo', 'Data final do parecer (UTC)', { optional: true, type: 'date' }), submit);
  const output = element('div');
  output.tabIndex = -1;
  const evidenceRow = (record, asOf) => {
    const controls = element('div', undefined, 'filter');
    const path = `${base}/${encodeURIComponent(record.id)}`;
    const comparisonQuery = new URLSearchParams({ details: '1', reviewActions: '1', ...(asOf ? { asOf } : {}) });
    const comparison = element('details');
    const comparisonOutput = element('div');
    comparisonOutput.setAttribute('aria-live', 'polite');
    comparison.append(element('summary', 'Comparar com os dados atuais'), comparisonOutput);
    const resultLabels = { MATCHED: 'A evidência corresponde aos dados atuais.',
      CHANGED: 'Os dados da conferência mudaram desde o registro.',
      SOURCE_UNAVAILABLE: 'O documento de origem está indisponível nesta filial.' };
    const changedLabels = { SOURCE: 'Documento', PARTNER: 'Parceiro', ENDPOINTS: 'Origem e destino', CHECKS: 'Verificações internas' };
    const reviewBlockLabels = {
      CROSS_BORDER_EVIDENCE_ACCESS_DENIED: 'A revisão exige perfil de gestão contábil.',
      CROSS_BORDER_EVIDENCE_SEGREGATION: 'A revisão exige autoria independente.',
      CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED: 'A evidência já recebeu parecer.',
      CROSS_BORDER_EVIDENCE_HISTORICAL_REVIEW: 'Parecer disponível apenas na consulta atual.',
      CROSS_BORDER_EVIDENCE_NOT_READY: 'Resolva as pendências e capture nova evidência.',
      CROSS_BORDER_EVIDENCE_STALE: 'Os dados mudaram. Capture nova evidência.',
      CROSS_BORDER_SOURCE_NOT_FOUND: 'O documento de origem está indisponível nesta filial.',
    };
    const detailSections = { SOURCE: 'Documento', PARTNER: 'Parceiro', ORIGIN: 'Origem', DESTINATION: 'Destino' };
    const detailFields = { status: 'Situação', currency: 'Moeda', totalMinor: 'Valor em unidades mínimas', createdAt: 'Criação',
      updatedAt: 'Atualização', id: 'Identificador', name: 'Nome', country: 'País', version: 'Versão atual',
      versionAtLink: 'Versão vinculada', jurisdiction: 'Jurisdição', timeZone: 'Fuso horário' };
    let loadingComparison = false;
    comparison.addEventListener('toggle', async () => {
      if (!comparison.open || loadingComparison) return;
      loadingComparison = true;
      comparisonOutput.textContent = 'Comparando a evidência com os dados atuais…';
      try {
        const { comparisonStatus, changedSections, currentIssues, detail, reviewActions } = await api(`${path}/comparison?${comparisonQuery}`);
        comparisonOutput.replaceChildren(element('p', resultLabels[comparisonStatus]));
        if (asOf) comparisonOutput.append(element('p', `Situação da evidência até ${asOf} (UTC). Dados de origem vigentes na consulta.`));
        if (changedSections.length) comparisonOutput.append(element('p', `Áreas alteradas · ${changedSections.map(code => changedLabels[code]).join(', ')}`));
        if (currentIssues.length) {
          const issues = element('ul');
          issues.append(...currentIssues.map(code => element('li', crossBorderIssues[code] ?? code)));
          comparisonOutput.append(issues);
        }
        if (detail?.changes.length) comparisonOutput.append(makeTable(['Área', 'Campo', 'Na captura', 'Na consulta'],
          detail.changes.map(({ section, field, before, after }) => [
            detailSections[section], detailFields[field], before ?? '—', after ?? '—',
          ])));
        if (detail?.addedIssues.length || detail?.removedIssues.length) {
          const changes = element('ul');
          for (const [label, codes] of [['Nova pendência', detail.addedIssues], ['Pendência resolvida', detail.removedIssues]]) {
            changes.append(...codes.map(code => element('li', `${label} · ${crossBorderIssues[code] ?? code}`)));
          }
          comparisonOutput.append(changes);
        }
        comparisonOutput.append(makeTable(['Parecer', 'Disponibilidade'], [['approve', 'Aprovar'], ['return', 'Devolver']]
          .map(([decision, label]) => {
            const action = reviewActions[decision];
            return [label, action.allowed ? button(label, () => openOperationalForm(`${label} conferência`, `${path}/review`,
              [{ name: 'reason', label: 'Justificativa' }], '', { decision })) : reviewBlockLabels[action.blocker] ?? action.blocker];
          })));
        const download = element('a', 'Baixar comparação em JSON', 'secondary');
        download.href = `${path}/comparison?${comparisonQuery}&download=1`;
        comparisonOutput.append(download);
      } catch (error) { comparisonOutput.textContent = error.message; }
      finally { loadingComparison = false; }
    });
    controls.append(comparison);
    if (record.status !== 'DRAFT') {
      const download = button('Baixar evidência JSON', async () => {
        download.disabled = true;
        alerts.textContent = '';
        const query = asOf ? `?${new URLSearchParams({ asOf })}` : '';
        try { downloadJson(element, await api(`${path}/export${query}`), `conferencia-br-pt-${record.id}.json`); }
        catch (error) { alerts.textContent = error.message; }
        finally { download.disabled = false; }
      });
      controls.append(download);
    }
    const snapshot = record.snapshot;
    const document = element('details');
    document.append(element('summary', purchaseNumber(snapshot.source)), element('p', `UUID do documento: ${snapshot.source.id}`),
      element('p', `UUID da evidência: ${record.id}`));
    return [document, snapshot.businessDate, activityDate(record.createdAt),
      snapshot.partner?.name ?? '—', status[record.status], snapshot.ready ? 'Consistente' : `${snapshot.issues.length} pendência(s)`,
      record.reviewReason ?? record.reason, controls];
  };
  function show({ records, nextCursor, summary, issueSummary = [], amountSummary = [] }, params) {
    output.replaceChildren();
    const asOf = params.get('asOf');
    if (asOf) output.append(element('p', `Capturas e pareceres registrados até ${asOf} (UTC).`));
    if (summary.length) output.append(makeTable(['Situação', 'Conferência', 'Evidências no recorte'],
      summary.map(row => [status[row.status], row.ready ? 'Consistente' : 'Com pendências', row.count])));
    if (issueSummary.length) output.append(makeTable(['Pendência registrada', 'Evidências no recorte'],
      issueSummary.map(row => [crossBorderIssues[row.code] ?? row.code, row.count])));
    if (amountSummary.length) output.append(makeTable(['Moeda registrada', 'Capturas', 'Capturas com valor válido', 'Total em unidades mínimas'],
      amountSummary.map(row => [row.currency ?? 'Sem código válido', row.captureCount, row.valuedCount,
        row.valuedCount === '0' ? '—' : row.capturedTotalMinor])));
    output.append(records.length ? makeTable(
      ['Documento', 'Referência', 'Registro', 'Parceiro', 'Situação', 'Conferência', 'Registro da decisão', 'Ações'],
      records.map(record => evidenceRow(record, asOf)),
    ) : element('p', 'Nenhuma evidência neste recorte da filial.'));
    const controls = element('div', undefined, 'filter');
    const download = element('a', 'Baixar metadados desta página em JSON', 'secondary');
    download.href = `${base}/export?${params}`;
    controls.append(download);
    if (params.has('cursor')) {
      const first = new URLSearchParams(params);
      first.delete('cursor');
      controls.append(button('Primeira página', () => load(first)));
    }
    if (nextCursor) {
      const next = new URLSearchParams(params);
      next.set('cursor', nextCursor);
      controls.append(button('Próxima página', () => load(next)));
    }
    output.append(controls);
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    alerts.textContent = 'Consultando evidências…';
    try {
      show(await api(`${base}?${params}`), params);
      output.focus();
      alerts.textContent = '';
    } catch (error) {
      alerts.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams(initialSelection);
    for (const [key, input] of new FormData(form)) {
      const value = input.trim();
      if (value) params.set(key, ['originCountry', 'destinationCountry', 'currency'].includes(key) ? value.toUpperCase() : value);
    }
    void load(params);
  });
  show(registry, initialSelection);
  section.append(form, output, alerts);
  return section;
}
