const exceptionChoices = [['', 'Todas'], ['REFUND_DUE', 'Elegível a reembolso'],
  ['RECONCILIATION_PENDING', 'Reembolso a conciliar'], ['CEILING_UNKNOWN', 'Crédito residual com teto sem evidência']];
const progress = { NO_REFUND: 'Sem reembolso', PARTIAL: 'Reembolso parcial', FULL: 'Reembolso integral' };
const reconciliation = { NO_REFUND: 'Sem reembolso', PENDING: 'A conciliar', PARTIAL: 'Conciliação parcial', RECONCILED: 'Conciliado' };
const lotStockLabels = { MATCHED: 'Lotes conferidos', MISSING: 'Evento de retorno ausente',
  DIVERGENT: 'Quantidade divergente', NO_LOT: 'Sem lote ou evento associado' };

function refundStatusFields(field) {
  return [field('refundProgress', 'Situação do reembolso', { choices: [['', 'Todas'], ...Object.entries(progress)], optional: true }),
    field('refundReconciliationStatus', 'Situação da conciliação', { choices: [['', 'Todas'], ...Object.entries(reconciliation)], optional: true })];
}

function lotStockTable(rows, makeTable) {
  const labels = { MATCHED: 'Conferido', MISSING: 'Evento ausente', DIVERGENT: 'Quantidade divergente' };
  return makeTable(['SKU', 'Lote', 'Devolvido', 'Registrado no lote', 'Diferença', 'Situação', 'Eventos'],
    rows.map(row => [row.sku, row.lotCode, row.expectedQuantity, row.recordedQuantity, row.differenceQuantity,
      labels[row.status], row.eventIds.join(', ') || '—']));
}

export function renderSalesReturnsReview({ api, element, field, button, makeTable, accountingMoney }) {
  const path = '/api/sales/returns-review';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar devoluções', 'secondary');
  submit.type = 'submit';
  const orderField = field('orderId', 'ID completo do pedido', { maxLength: 36, optional: true });
  const orderInput = orderField.querySelector('input');
  form.append(orderField, field('returnId', 'ID completo da devolução', { maxLength: 120, optional: true }),
    field('refundId', 'ID completo do reembolso', { maxLength: 120, optional: true }),
    field('from', 'Data inicial da devolução', { type: 'date', optional: true }),
    field('to', 'Data final da devolução', { type: 'date', optional: true }),
    field('refundFrom', 'Data inicial do reembolso', { type: 'date', optional: true }),
    field('refundTo', 'Data final do reembolso', { type: 'date', optional: true }),
    field('sku', 'SKU devolvido (exato)', { maxLength: 80, optional: true }),
    field('lotCode', 'Código do lote devolvido (exato)', { maxLength: 80, optional: true }),
    field('currency', 'Moeda', { maxLength: 3, optional: true }),
    field('minCreditMinor', 'Crédito mínimo em unidades monetárias mínimas', { inputMode: 'numeric', maxLength: 30, optional: true }),
    field('maxCreditMinor', 'Crédito máximo em unidades monetárias mínimas', { inputMode: 'numeric', maxLength: 30, optional: true }),
    field('exception', 'Pendência', { choices: exceptionChoices, optional: true }),
    field('lotStockStatus', 'Conferência física dos lotes', { optional: true, choices: [['', 'Todas'], ...Object.entries(lotStockLabels)] }),
    ...refundStatusFields(field), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'A conciliar', RECONCILED: 'Conciliado', LINK_UNCONFIRMED: 'Vínculo bancário divergente' };
  let loaded = false;
  let current;
  let cursor;
  const next = button('Próxima página', () => {
    const params = new URLSearchParams(current);
    params.set('cursor', cursor);
    void load(params);
  });
  next.hidden = true;

  function loadFirstPage() {
    const params = new URLSearchParams({ lotStockBreakdown: '1' });
    for (const [key, value] of new FormData(form)) {
      const input = value.trim();
      if (input) params.set(key, key === 'currency' ? input.toUpperCase() : input);
    }
    return load(params);
  }

  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    output.textContent = 'Consultando devoluções…';
    try {
      const { from, to, refundFrom, refundTo, timeZone, summary, lotStockSummary, orderSummary, returns, truncated, nextCursor,
        sku, lotCode } = await api(`${path}?${params}`);
      const refundWindow = [refundFrom && `a partir de ${refundFrom}`, refundTo && `até ${refundTo}`].filter(Boolean).join(' ');
      output.replaceChildren(element('p', `Devoluções de ${from} a ${to} · ${timeZone}`));
      if (refundWindow) output.append(element('p', `Com reembolsos ${refundWindow}`));
      const localDay = new Intl.DateTimeFormat('pt-BR', { timeZone, dateStyle: 'short' });
      if (summary.length) {
        const totals = summary.map(row => [row.currency, row.returnCount,
          ...[row.creditMinor, row.residualCreditMinor, row.pendingRefundMinor, row.reconciledRefundMinor]
            .map(amount => accountingMoney(amount, row.currency))]);
        output.append(makeTable(['Moeda', 'Devoluções', 'Créditos registrados', 'Crédito residual',
          'Reembolsos sem conciliação confirmada', 'Reembolsos conciliados'], totals));
      }
      if (lotStockSummary.length) {
        const lotTotals = element('details');
        lotTotals.append(element('summary', 'Conferência física dos lotes no período'),
          element('p', 'O resumo considera os demais filtros antes da seleção por situação física. O mesmo crédito pode aparecer nas linhas de evento de retorno ausente e quantidade divergente.'),
          makeTable(['Moeda', 'Situação', 'Devoluções', 'Crédito registrado'], lotStockSummary.map(row => [
            row.currency, lotStockLabels[row.status], row.returnCount, accountingMoney(row.creditMinor, row.currency),
          ])));
        output.append(lotTotals);
      }
      if (!returns.length) output.append(element('p', 'Nenhuma devolução nesta página.'));
      else {
        const orderTotals = element('details');
        orderTotals.append(element('summary', 'Situação por pedido desta página'),
          makeTable(['Pedido', 'Moeda', 'Sem reembolso', 'Parcial', 'Integral', 'Crédito residual'], orderSummary.map(row => [
            row.orderId.slice(0, 8).toUpperCase(), row.currency, row.noRefundCount, row.partialRefundCount,
            row.fullRefundCount, accountingMoney(row.residualCreditMinor, row.currency),
          ])));
        output.append(orderTotals);
        const rows = returns.map(row => {
          const evidence = element('details');
          evidence.append(element('summary', 'Itens e reembolsos'), element('p', row.reason));
          if (row.lotInspectionReference) evidence.append(element('p', `Conferência física · ${row.lotInspectionReference}`));
          evidence.append(makeTable(['Expedição', 'SKU', 'Posição', 'Lote', 'Quantidade'], row.items.map(item => [
            item.shipmentId, item.sku, item.positionId, item.lotCode ?? '—', item.quantity,
          ])));
          if (row.lotStockEvidence.length) {
            evidence.append(element('p', 'Movimentos de retorno por lote'), lotStockTable(row.lotStockEvidence, makeTable));
          }
          if (row.refunds.length) evidence.append(makeTable(['Reembolso', 'Data local', 'Valor', 'Situação', 'Linha do extrato'], row.refunds.map(refund => [
            refund.refundId, refund.occurredAt ? localDay.format(new Date(refund.occurredAt)) : '—',
            accountingMoney(refund.amountMinor, row.currency), statuses[refund.status], refund.statementEntryId ?? '—',
          ])));
          if (row.invoiceId) evidence.append(renderSalesInvoiceReturnsDossier(row,
            { api, element, field, button, makeTable, accountingMoney }, { from, to, sku, lotCode }));
          const orderButton = button(row.orderId.slice(0, 8).toUpperCase(), () => {
            orderInput.value = row.orderId;
            orderInput.focus();
            void loadFirstPage();
          }, 'table-button');
          orderButton.setAttribute('aria-label', `Filtrar devoluções do pedido ${row.orderId}`);
          return [row.returnedOn, orderButton, row.invoiceId, row.returnId,
            accountingMoney(row.creditMinor, row.currency), accountingMoney(row.residualCreditMinor, row.currency),
            row.eligibleRefundMinor === null ? 'Sem evidência da fatura' : accountingMoney(row.eligibleRefundMinor, row.currency),
            progress[row.refundProgress], reconciliation[row.refundReconciliationStatus], evidence];
        });
        output.append(element('p', 'O valor elegível de cada devolução usa o teto compartilhado da fatura. Consulte cada devolução antes de registrar o reembolso.'),
          makeTable(['Data', 'Pedido', 'Fatura', 'Devolução', 'Crédito', 'Crédito residual', 'Elegível a reembolso', 'Reembolso', 'Conciliação', 'Evidências'], rows));
      }
      if (truncated) output.append(element('p', 'Há outras devoluções neste recorte. Os totais por moeda cobrem todas as páginas.'));
      params.set('from', from);
      params.set('to', to);
      const download = element('a', 'Baixar conferência em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'conferencia-devolucoes-reembolsos.json';
      output.append(download);
      current = params;
      cursor = nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) {
      output.textContent = error.message;
      next.hidden = true;
    }
    finally { submit.disabled = next.disabled = false; }
  }

  section.addEventListener('toggle', () => { if (section.open && !loaded) void loadFirstPage(); });
  form.addEventListener('submit', event => { event.preventDefault(); void loadFirstPage(); });
  section.append(element('summary', 'Conferência de devoluções e reembolsos'), form, output, next,
    renderSalesInvoiceRefundWorklist({ api, element, field, button, makeTable, accountingMoney }));
  return section;
}

const issueLabels = {
  NO_RECORDED_LINK: 'Sem vínculo bancário registrado',
  STATEMENT_ENTRY_UNAVAILABLE: 'Lançamento indisponível na filial',
  REFUND_LINK_MISMATCH: 'Vínculo com o reembolso divergente',
  CURRENCY_MISMATCH: 'Moeda divergente',
  DIRECTION_MISMATCH: 'Direção divergente',
  AMOUNT_MISMATCH: 'Valor divergente',
};
const bankIssueChoices = [['', 'Todas'], ...Object.entries(issueLabels)];

function renderSalesInvoiceRefundWorklist(context) {
  const { api, element, field, button, makeTable, accountingMoney } = context;
  const path = '/api/sales/invoice-refund-worklist';
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar faturas', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial da devolução', { type: 'date', optional: true }),
    field('to', 'Data final da devolução', { type: 'date', optional: true }),
    field('orderId', 'ID completo do pedido', { maxLength: 36, optional: true }),
    field('currency', 'Moeda', { maxLength: 3, optional: true }),
    field('exception', 'Pendência da fatura', { choices: [['', 'Todas as pendências'], ...exceptionChoices.slice(1)], optional: true }),
    field('allocation', 'Parcela de reembolso no período', { optional: true, choices: [
      ['', 'Todas'], ['AVAILABLE', 'Com valor disponível'], ['PARTIAL', 'Com valor disponível reduzido'],
      ['DEFERRED', 'Teto destinado a devoluções anteriores'],
      ['UNKNOWN', 'Sem evidência do teto'],
    ] }),
    field('bankStatus', 'Situação bancária do reembolso', { optional: true, choices: [
      ['', 'Todas'], ['PENDING', 'Sem vínculo bancário'], ['LINK_UNCONFIRMED', 'Vínculo não confirmado'], ['RECONCILED', 'Conciliado'],
    ] }),
    field('bankIssue', 'Ocorrência na evidência bancária', { optional: true, choices: bankIssueChoices }),
    field('minimumPendingDays', 'Idade mínima sem conciliação em dias', { type: 'number', min: 0, max: 3650, optional: true }),
    field('agingAsOf', 'Data de referência da idade', { type: 'date', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let current;
  let cursor;
  const next = button('Próxima página de faturas', () => {
    const params = new URLSearchParams(current);
    params.set('cursor', cursor);
    void load(params);
  });
  next.hidden = true;
  details.append(element('summary', 'Fila de reembolsos por fatura'), form, output, next);
  let loaded = false;
  function loadFirstPage() {
    const params = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
    if (params.has('currency')) params.set('currency', params.get('currency').toUpperCase());
    params.set('bankBreakdown', '1');
    params.set('bankEvidence', '1');
    return load(params);
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    output.textContent = 'Consultando faturas…';
    try {
      const report = await api(`${path}?${params}`);
      const ageColumns = report.agingAsOf ? ['Pendente na idade mínima', 'Reembolso mais antigo no recorte'] : [];
      const ageValues = row => report.agingAsOf
        ? [accountingMoney(row.agedPendingRefundMinor, row.currency), row.oldestAgedPendingRefundOn] : [];
      const eligibleMoney = (amount, currency) => amount == null ? 'Sem evidência' : accountingMoney(amount, currency);
      const values = row => [accountingMoney(row.residualCreditMinor, row.currency),
        eligibleMoney(row.eligibleRefundMinor, row.currency), eligibleMoney(row.allocatedEligibleRefundMinor, row.currency),
        eligibleMoney(row.deferredEligibleRefundMinor, row.currency),
        accountingMoney(row.unlinkedRefundMinor, row.currency), accountingMoney(row.unconfirmedRefundMinor, row.currency),
        accountingMoney(row.reconciledRefundMinor, row.currency)];
      output.replaceChildren(element('p', `De ${report.from} a ${report.to} · ${report.timeZone}`));
      if (report.agingAsOf) {
        output.append(element('p', `Reembolsos ainda sem conciliação com pelo menos ${report.minimumPendingDays} dia(s) em ${report.agingAsOf}.`));
        params.set('agingAsOf', report.agingAsOf);
      }
      if (report.summary.length) output.append(element('p', 'A parcela após priorização desconta do teto o crédito das devoluções anteriores ao período.'),
        makeTable(['Moeda', 'Faturas', 'Com parcela positiva reduzida', 'Sem evidência do teto', 'Crédito residual', 'Elegível a reembolso', 'Parcela após priorização',
          'Redução por prioridade', 'Sem vínculo bancário', 'Vínculo não confirmado', 'Conciliado', ...ageColumns],
        report.summary.map(row => [row.currency, row.invoiceCount, row.partialAllocationInvoiceCount, row.unknownCeilingInvoiceCount,
          ...values(row), ...ageValues(row)])));
      if (report.bankIssueSummary.length) output.append(
        element('p', 'Ocorrências antes do filtro de diagnóstico. Um reembolso pode aparecer em mais de uma ocorrência.'),
        makeTable(['Moeda', 'Faturas com ocorrências', 'Reembolsos distintos', 'Valor dos reembolsos distintos'],
          report.bankAffectedSummary.map(row => [row.currency, row.invoiceCount, row.refundCount,
            accountingMoney(row.amountMinor, row.currency)])),
        makeTable(['Moeda', 'Ocorrência', 'Faturas', 'Reembolsos', 'Valor'], report.bankIssueSummary.map(issue =>
          [issue.currency, issueLabels[issue.code], issue.invoiceCount, issue.refundCount, accountingMoney(issue.amountMinor, issue.currency)])));
      output.append(report.invoices.length ? makeTable(['Pedido', 'Fatura', 'Última devolução', 'Crédito residual', 'Elegível a reembolso',
        'Parcela após priorização', 'Redução por prioridade', 'Sem vínculo bancário', 'Vínculo não confirmado', 'Conciliado', ...ageColumns,
        'Reembolsos com ocorrência', 'Valor com ocorrência', 'Ocorrências bancárias', 'Dossiê'], report.invoices.map(row => [
        row.orderId.slice(0, 8).toUpperCase(), row.invoiceId, row.lastReturnedOn, ...values(row), ...ageValues(row),
        row.bankAffected.refundCount, accountingMoney(row.bankAffected.amountMinor, row.currency),
        row.bankIssues.map(issue => `${issueLabels[issue.code]} (${issue.refundCount})`).join(' · ') || '—',
        renderSalesInvoiceReturnsDossier(row, context, { from: report.from, to: report.to, bankIssue: report.bankIssue }),
      ])) : element('p', 'Nenhuma fatura com pendências neste recorte.'));
      if (report.truncated) output.append(element('p', 'Há mais faturas neste recorte. Os totais incluem todas as páginas.'));
      params.set('from', report.from);
      params.set('to', report.to);
      const download = element('a', 'Baixar página em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      output.append(download);
      current = params;
      cursor = report.nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) {
      output.textContent = error.message;
      next.hidden = true;
    }
    finally { submit.disabled = next.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void loadFirstPage(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void loadFirstPage(); });
  return details;
}

function renderSalesInvoiceReturnsDossier(row, { api, element, field, button, makeTable, accountingMoney }, period) {
  const path = `/api/sales/${encodeURIComponent(row.orderId)}/returns-review/invoices/${encodeURIComponent(row.invoiceId)}`;
  const details = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const download = element('a', 'Baixar dossiê da fatura em JSON', 'secondary');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar fatura', 'secondary');
  submit.type = 'submit';
  const movementStatuses = { MATCHED: 'Conferido', MISSING: 'Entrada ausente', EXTRA: 'Entrada sem devolução', DIVERGENT: 'Quantidade divergente' };
  filters.append(field('exception', 'Pendência na fatura', { choices: exceptionChoices, optional: true }),
    ...refundStatusFields(field),
    field('sku', 'SKU devolvido (exato)', { maxLength: 80, optional: true, value: period.sku }),
    field('lotCode', 'Código do lote devolvido (exato)', { maxLength: 80, optional: true, value: period.lotCode }),
    field('bankIssue', 'Ocorrência na evidência bancária', { choices: bankIssueChoices, optional: true, value: period.bankIssue }),
    field('returnMovementStatus', 'Conferência física do pedido', { choices: [
      ['', 'Sem conferência física'], ['ALL', 'Todos os SKUs'], ['ISSUES', 'Somente divergências'], ...Object.entries(movementStatuses),
    ], optional: true }),
    field('window', 'Recorte de devoluções', { choices: [
      ['', 'Fatura inteira'], ['PERIOD', `De ${period.from} a ${period.to}`], ['BEFORE', `Anteriores a ${period.from}`],
    ], optional: true, value: period.bankIssue ? 'PERIOD' : '' }), submit);
  let loaded = false;
  let loading = false;
  let nextCursor;
  let current = dossierFilters();
  download.href = `${path}/export?${current}`;
  const next = button('Próxima página da fatura', () => {
    const params = new URLSearchParams(current);
    params.set('cursor', nextCursor);
    void load(params);
  });
  next.hidden = true;
  details.append(element('summary', 'Conferir fatura e teto compartilhado'), filters, result, download, next);
  function dossierFilters() {
    const data = new FormData(filters);
    const params = new URLSearchParams({ bankEvidence: '1', invoiceQuantityEvidence: '1' });
    if (data.get('window') === 'BEFORE') params.set('before', period.from);
    if (data.get('window') === 'PERIOD') {
      params.set('from', period.from);
      params.set('to', period.to);
    }
    for (const key of ['exception', 'refundProgress', 'refundReconciliationStatus', 'bankIssue', 'returnMovementStatus', 'sku', 'lotCode']) {
      const value = data.get(key);
      if (value) params.set(key, value);
    }
    return params;
  }
  async function load(params) {
    if (loading) return;
    loading = true;
    next.disabled = submit.disabled = true;
    result.textContent = 'Consultando fatura…';
    try {
      const query = params.size ? `?${params}` : '';
      const report = await api(`${path}${query}`);
      const { invoice, summary, invoiceSummary, refundSummaryByStatus, invoiceRefundSummaryByStatus, currency, returns, refundAllocation } = report;
      const amount = value => value === null ? 'Sem evidência' : accountingMoney(value, currency);
      result.replaceChildren(makeTable(['Valor da fatura', 'Saldo em aberto', 'Teto atual da fatura',
        'Crédito residual da fatura', 'Elegível a reembolso na fatura'], [[
        amount(invoice.totalMinor), amount(invoice.outstandingMinor), amount(invoice.refundableMinor),
        amount(invoiceSummary.residualCreditMinor), amount(invoiceSummary.eligibleRefundMinor),
      ]]), element('p', `${summary.returnCount} devolução(ões) no recorte · ${invoiceSummary.returnCount} na fatura.`));
      const statuses = { PENDING: 'A conciliar', RECONCILED: 'Conciliado', LINK_UNCONFIRMED: 'Vínculo não confirmado' };
      result.append(makeTable(['Situação do reembolso', 'Quantidade no recorte', 'Valor no recorte', 'Valor na fatura'],
        refundSummaryByStatus.map(group => [statuses[group.status], group.refundCount, amount(group.amountMinor),
          amount(invoiceRefundSummaryByStatus.find(total => total.status === group.status).amountMinor)])));
      result.append(element('p', `Distribuição simulada da fatura, da devolução mais antiga para a mais recente. Valor distribuído: ${amount(refundAllocation.totalAllocatedMinor)}. Teto restante: ${amount(refundAllocation.unallocatedCeilingMinor)}.`));
      if (report.before) result.append(element('p', `Devoluções anteriores a ${report.before} no fuso ${report.timeZone}. Parcela distribuída neste recorte: ${amount(report.selectedAllocatedMinor)}.`));
      if (report.from) result.append(element('p', `Devoluções de ${report.from} a ${report.to} no fuso ${report.timeZone}. Parcela distribuída neste recorte: ${amount(report.selectedAllocatedMinor)}.`));
      if (!report.before && !report.from && (report.sku || report.lotCode)) {
        result.append(element('p', `Parcela distribuída nas devoluções selecionadas: ${amount(report.selectedAllocatedMinor)}.`));
      }
      if (report.invoiceQuantities) {
        const { billedItemsAvailable, rows } = report.invoiceQuantities;
        const quantityStatuses = { AVAILABLE: 'Com saldo faturado', FULLY_RETURNED: 'Devolvido integralmente',
          EXCESS_RETURN: 'Devolução acima do faturado', NOT_BILLED: 'Devolução sem item faturado' };
        result.append(element('h5', 'Saldo faturado da fatura inteira por expedição e SKU'),
          billedItemsAvailable ? makeTable(['Expedição', 'SKU', 'Faturado', 'Devolvido', 'Saldo', 'Situação'],
            rows.map(entry => [entry.shipmentId, entry.sku, entry.billedQuantity, entry.returnedQuantity,
              entry.balanceQuantity, quantityStatuses[entry.status]]))
            : element('p', 'Fatura sem itens de faturamento disponíveis para conferência.'));
      }
      if (returns.length) result.append(makeTable(['Devolução', 'Data', 'Crédito', 'Crédito residual', 'Elegível individual',
        'Parcela simulada', 'Estoque por lote'], returns.map(record => [
        record.returnId, record.returnedOn, amount(record.creditMinor), amount(record.residualCreditMinor),
        amount(record.eligibleRefundMinor), amount(record.allocatedRefundMinor),
        record.lotStockEvidence.length ? lotStockTable(record.lotStockEvidence, makeTable) : '—',
      ])));
      if (report.returnMovements) {
        const { rows, countsByStatus } = report.returnMovements;
        result.append(element('p', 'Conferência das devoluções do pedido inteiro, por SKU.'));
        if (countsByStatus) {
          result.append(makeTable(['Situação', 'SKUs no pedido antes do filtro'],
            Object.entries(movementStatuses).map(([status, label]) => [label, countsByStatus[status]])));
        }
        result.append(rows.length ? makeTable(['SKU', 'Devolvido', 'Registrado', 'Diferença', 'Movimentos', 'Situação'],
          rows.map(entry => [entry.sku, entry.expectedQuantity, entry.recordedQuantity, entry.differenceQuantity,
            entry.movementCount, movementStatuses[entry.status]])) : element('p', 'Nenhum SKU no recorte da conferência física.'));
      }
      if (report.bankIssueSummary.length) result.append(makeTable(['Ocorrência antes do filtro bancário', 'Reembolsos', 'Valor'],
        report.bankIssueSummary.map(group => [issueLabels[group.code], group.refundCount, amount(group.amountMinor)])));
      const bankRows = returns.flatMap(record => record.refunds.map(refund => [
        record.returnId, refund.refundId, amount(refund.amountMinor), statuses[refund.status],
        refund.bankEvidence.recordedStatementEntryId ?? '—',
        refund.bankEvidence.issues.map(issue => issueLabels[issue]).join(' · ') || '—',
      ]));
      if (bankRows.length) result.append(makeTable(['Devolução', 'Reembolso', 'Valor', 'Situação',
        'ID do lançamento registrado', 'Conferência bancária'], bankRows));
      download.href = `${path}/export${query}`;
      nextCursor = report.nextCursor;
      next.hidden = !nextCursor;
      current = params;
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally {
      loading = next.disabled = submit.disabled = false;
    }
  }
  filters.addEventListener('submit', event => {
    event.preventDefault();
    void load(dossierFilters());
  });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(current); });
  return details;
}
