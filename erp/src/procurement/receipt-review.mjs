export function summarizePurchaseReceipts(purchase) {
  const totals = new Map();
  const receipts = purchase.receipts.map(receipt => {
    const items = receipt.items.map(({ sku, quantity }) => {
      const amount = BigInt(quantity);
      const total = totals.get(sku) ?? { received: 0n, reversed: 0n };
      if (receipt.status === 'RECORDED') total.received += amount;
      if (receipt.status === 'REVERSED') total.reversed += amount;
      totals.set(sku, total);
      return { sku, quantity: amount.toString() };
    });
    return { id: receipt.id, status: receipt.status, occurredAt: receipt.occurredAt ?? null,
      reversedAt: receipt.reversal?.occurredAt ?? null, items };
  });
  const items = purchase.items.map(({ sku, quantity }) => {
    const ordered = BigInt(quantity);
    const { received, reversed } = totals.get(sku) ?? { received: 0n, reversed: 0n };
    const pending = ordered - received;
    return { sku, orderedQuantity: ordered.toString(), receivedQuantity: received.toString(),
      reversedQuantity: reversed.toString(), pendingQuantity: (pending > 0n ? pending : 0n).toString() };
  });
  return { items, receipts };
}
