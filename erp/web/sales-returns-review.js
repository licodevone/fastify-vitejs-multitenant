export function renderSalesReturnsReview({ api, element, field, button, makeTable, accountingMoney }) {
  const path = '/api/sales/returns-review';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar devoluções', 'secondary');
  submit.type = 'submit';
  const orderField = field('orderId', 'ID completo do pedido', { maxLength: 36, optional: true });
  const orderInput = orderField.querySelector('input');
  form.append(orderField, field('from', 'Data inicial da devolução', { type: 'date', optional: true }),
    field('to', 'Data final da devolução', { type: 'date', optional: true }),
    field('currency', 'Moeda', { maxLength: 3, optional: true }),
    field('exception', 'Pendência', { choices: [['', 'Todas'], ['REFUND_DUE', 'Elegível a reembolso'],
      ['RECONCILIATION_PENDING', 'Reembolso a conciliar']], optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'A conciliar', RECONCILED: 'Conciliado', LINK_UNCONFIRMED: 'Vínculo bancário divergente' };
  const progress = { NO_REFUND: 'Sem reembolso', PARTIAL: 'Reembolso parcial', FULL: 'Reembolso integral' };
  const reconciliation = { NO_REFUND: 'Sem reembolso', PENDING: 'A conciliar', PARTIAL: 'Conciliação parcial', RECONCILED: 'Conciliado' };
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
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim().toUpperCase());
    return load(params);
  }

  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    output.textContent = 'Consultando devoluções…';
    try {
      const { from, to, timeZone, summary, orderSummary, returns, truncated, nextCursor } = await api(`${path}?${params}`);
      output.replaceChildren(element('p', `De ${from} a ${to} · ${timeZone}`));
      if (summary.length) {
        const totals = summary.map(row => [row.currency, row.returnCount,
          ...[row.creditMinor, row.residualCreditMinor, row.pendingRefundMinor, row.reconciledRefundMinor]
            .map(amount => accountingMoney(amount, row.currency))]);
        output.append(makeTable(['Moeda', 'Devoluções', 'Créditos registrados', 'Crédito residual',
          'Reembolsos sem conciliação confirmada', 'Reembolsos conciliados'], totals));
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
          if (row.refunds.length) evidence.append(makeTable(['Reembolso', 'Valor', 'Situação', 'Linha do extrato'], row.refunds.map(refund => [
            refund.refundId, accountingMoney(refund.amountMinor, row.currency), statuses[refund.status], refund.statementEntryId ?? '—',
          ])));
          if (row.invoiceId) evidence.append(renderSalesInvoiceReturnsDossier(row,
            { api, element, button, makeTable, accountingMoney }));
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
  section.append(element('summary', 'Conferência de devoluções e reembolsos'), form, output, next);
  return section;
}

function renderSalesInvoiceReturnsDossier(row, { api, element, button, makeTable, accountingMoney }) {
  const path = `/api/sales/${encodeURIComponent(row.orderId)}/returns-review/invoices/${encodeURIComponent(row.invoiceId)}`;
  const details = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  const download = element('a', 'Baixar dossiê da fatura em JSON', 'secondary');
  download.href = `${path}/export`;
  let loaded = false;
  let loading = false;
  let nextCursor;
  const next = button('Próxima página da fatura', () => { void load(nextCursor); });
  next.hidden = true;
  details.append(element('summary', 'Conferir fatura e teto compartilhado'), result, download, next);
  async function load(cursor) {
    if (loading) return;
    loading = true;
    next.disabled = true;
    result.textContent = 'Consultando fatura…';
    try {
      const query = cursor ? `?${new URLSearchParams({ cursor })}` : '';
      const report = await api(`${path}${query}`);
      const { invoice, summary, currency, returns } = report;
      const amount = value => value === null ? 'Sem evidência' : accountingMoney(value, currency);
      result.replaceChildren(makeTable(['Valor da fatura', 'Saldo em aberto', 'Teto atual da fatura',
        'Devoluções', 'Crédito residual', 'Elegível a reembolso no conjunto', 'Reembolsos a conciliar', 'Reembolsos conciliados'], [[
        amount(invoice.totalMinor), amount(invoice.outstandingMinor), amount(invoice.refundableMinor), summary.returnCount,
        amount(summary.residualCreditMinor), amount(summary.eligibleRefundMinor), amount(summary.pendingRefundMinor),
        amount(summary.reconciledRefundMinor),
      ]]));
      if (returns.length) result.append(makeTable(['Devolução', 'Data', 'Crédito', 'Crédito residual'], returns.map(record => [
        record.returnId, record.returnedOn, amount(record.creditMinor), amount(record.residualCreditMinor),
      ])));
      download.href = `${path}/export${query}`;
      nextCursor = report.nextCursor;
      next.hidden = !nextCursor;
      loaded = true;
    } catch (error) { result.textContent = error.message; }
    finally { loading = next.disabled = false; }
  }
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  return details;
}
