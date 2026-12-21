const receiptStatus = { RECORDED: 'Registrado', REVERSED: 'Estornado' };
const invoiceStatus = { OPEN: 'Em aberto', PARTIALLY_PAID: 'Pagamento parcial', PAID: 'Paga', BLOCKED: 'Bloqueada', REVERSED: 'Estornada' };

export function renderPurchaseReceiptReview(purchase, { api, element, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const path = `/api/purchases/${encodeURIComponent(purchase.id)}/receipt-review`;
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loading = false;

  section.addEventListener('toggle', async () => {
    if (!section.open || loading) return;
    loading = true;
    output.textContent = 'Consultando recebimentos e notas…';
    try {
      const { items, receipts, invoiceReview } = await api(path);
      output.replaceChildren(makeTable(['SKU', 'Pedido', 'Recebido vigente', 'Estornado', 'Pendente'], items.map(row => [
        row.sku, row.orderedQuantity, row.receivedQuantity, row.reversedQuantity, row.pendingQuantity,
      ])));
      if (receipts.length) {
        const evidence = receipts.flatMap(receipt => receipt.items.map(({ sku, quantity }) => [
          receipt.id, sku, quantity, receiptStatus[receipt.status] ?? receipt.status,
          receipt.occurredAt ? activityDate(receipt.occurredAt) : '—',
          receipt.reversedAt ? activityDate(receipt.reversedAt) : '—',
        ]));
        output.append(makeTable(['Recebimento', 'SKU', 'Quantidade', 'Situação', 'Registrado em', 'Estornado em'], evidence));
      } else output.append(element('p', 'Nenhum recebimento registrado para esta compra.'));
      const { summary, invoices } = invoiceReview;
      output.append(element('h4', 'Conferência das notas por SKU'),
        element('p', `${summary.active} vigente(s), ${summary.blocked} bloqueada(s) e ${summary.reversed} estornada(s).`),
        makeTable(['SKU', 'Pedido', 'Recebido vigente', 'Faturado vigente', 'Em notas bloqueadas', 'Em notas estornadas',
          'Pedido menos faturado', 'Recebido menos faturado'], invoiceReview.items.map(row => [row.sku, row.orderedQuantity,
          row.receivedQuantity, row.invoicedQuantity, row.blockedInvoiceQuantity, row.reversedInvoiceQuantity,
          row.orderedMinusInvoicedQuantity, row.receivedMinusInvoicedQuantity])));
      if (invoices.length) output.append(makeTable(['Nota', 'SKU', 'Quantidade', 'Situação', 'Registrada em', 'Estornada em'],
        invoices.flatMap(invoice => invoice.items.map(({ sku, quantity }) => [invoice.id, sku, quantity,
          invoiceStatus[invoice.status] ?? invoice.status, invoice.occurredAt ? activityDate(invoice.occurredAt) : '—',
          invoice.reversedAt ? activityDate(invoice.reversedAt) : '—']))));
      const download = element('a', 'Baixar conferência em JSON', 'secondary');
      download.href = `${path}/export`;
      download.download = 'conferencia-recebimentos-compra.json';
      output.append(download);
    } catch (error) {
      output.textContent = error.message;
    } finally {
      loading = false;
    }
  });

  section.append(element('summary', 'Conferência de recebimentos e notas por SKU'), output);
  return section;
}
