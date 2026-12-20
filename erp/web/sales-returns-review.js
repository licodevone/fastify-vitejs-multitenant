export function renderSalesReturnsReview({ api, element, field, makeTable, accountingMoney }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar devoluções', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data inicial da devolução', { type: 'date', optional: true }),
    field('to', 'Data final da devolução', { type: 'date', optional: true }),
    field('currency', 'Moeda', { maxLength: 3, optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'A conciliar', RECONCILED: 'Conciliado', LINK_UNCONFIRMED: 'Vínculo bancário divergente' };
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando devoluções…';
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim().toUpperCase());
    try {
      const { from, to, timeZone, summary, returns, truncated } = await api(`/api/sales/returns-review?${params}`);
      output.replaceChildren(element('p', `De ${from} a ${to} · ${timeZone}`));
      if (!returns.length) output.append(element('p', 'Nenhuma devolução no recorte.'));
      else {
        output.append(makeTable(['Moeda', 'Devoluções', 'Créditos registrados', 'Reembolsos sem conciliação confirmada', 'Reembolsos conciliados'],
          summary.map(row => [row.currency, row.returnCount, ...[row.creditMinor, row.pendingRefundMinor, row.reconciledRefundMinor]
            .map(amount => accountingMoney(amount, row.currency))])));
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
          return [row.returnedOn, row.orderId.slice(0, 8).toUpperCase(), row.invoiceId, row.returnId,
            accountingMoney(row.creditMinor, row.currency), evidence];
        });
        output.append(makeTable(['Data', 'Pedido', 'Fatura', 'Devolução', 'Crédito', 'Evidências'], rows));
      }
      if (truncated) output.append(element('p', 'A tabela exibe as devoluções mais recentes. Os totais cobrem todo o recorte.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.append(element('summary', 'Conferência de devoluções e reembolsos'), form, output);
  return section;
}
