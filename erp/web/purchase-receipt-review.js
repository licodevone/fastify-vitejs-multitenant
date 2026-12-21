const receiptStatus = { RECORDED: 'Registrado', REVERSED: 'Estornado' };

export function renderPurchaseReceiptReview(purchase, { api, element, makeTable, activityDate }) {
  const section = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loading = false;

  section.addEventListener('toggle', async () => {
    if (!section.open || loading) return;
    loading = true;
    output.textContent = 'Consultando recebimentos…';
    try {
      const { items, receipts } = await api(`/api/purchases/${encodeURIComponent(purchase.id)}/receipt-review`);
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
    } catch (error) {
      output.textContent = error.message;
    } finally {
      loading = false;
    }
  });

  section.append(element('summary', 'Conferência de recebimentos por SKU'), output);
  return section;
}
