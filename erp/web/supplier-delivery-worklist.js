const labels = { OVERDUE: 'Em atraso', DUE_TODAY: 'Vence hoje', UPCOMING: 'Próximos', NO_TARGET: 'Sem prazo informado' };
const receiptProgressLabels = { AWAITING_FIRST_RECEIPT: 'Aguardando recebimento vigente', PARTIALLY_RECEIVED: 'Recebido em parte' };
const path = '/api/procurement/supplier-delivery/worklist';

export function renderSupplierDeliveryWorklist({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar pendências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação do prazo', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('receiptProgress', 'Etapa do recebimento', { optional: true, choices: [['', 'Todas'], ...Object.entries(receiptProgressLabels)] }),
    field('receiptReversal', 'Estorno de recebimento', { optional: true,
      choices: [['', 'Todos os pedidos'], ['WITH_REVERSAL', 'Com estorno'], ['WITHOUT_REVERSAL', 'Sem estorno']] }),
    field('supplierId', 'UUID do fornecedor', { optional: true, maxLength: 36 }),
    field('orderId', 'UUID do pedido', { optional: true, maxLength: 36 }), field('sku', 'SKU pendente', { optional: true, maxLength: 120 }),
    field('minPendingQuantity', 'Quantidade pendente mínima do SKU', { optional: true, inputMode: 'numeric', maxLength: 30 }),
    field('maxPendingQuantity', 'Quantidade pendente máxima do SKU', { optional: true, inputMode: 'numeric', maxLength: 30 }),
    field('minOverdueDays', 'Mínimo de dias em atraso', { optional: true, inputMode: 'numeric', maxLength: 7 }),
    field('maxOverdueDays', 'Máximo de dias em atraso', { optional: true, inputMode: 'numeric', maxLength: 7 }),
    field('minReceiptIdleDays', 'Mínimo de dias sem receber', { optional: true, type: 'number', min: 0, max: 3652058 }),
    field('dueFrom', 'Entrega prevista a partir de', { type: 'date', optional: true }),
    field('dueTo', 'Entrega prevista até', { type: 'date', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  function readFilters() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('receiptActivity', '1');
    return params;
  }

  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando entregas pendentes…';
    try {
      const { orders, summary, skuSummary, asOf, timeZone, nextCursor } = await api(`${path}?${params}`);
      const receiptDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone });
      const rows = orders.map(order => {
        const items = element('details');
        const review = element('a', 'Baixar conferência dos recebimentos em JSON', 'secondary');
        review.href = `/api/purchases/${encodeURIComponent(order.id)}/receipt-review/export`;
        review.setAttribute('aria-label', `Baixar conferência dos recebimentos do pedido ${order.id} em JSON`);
        items.append(element('summary', 'Ver itens pendentes e recebimentos'), element('p', `Pedido ${order.id}`),
          makeTable(['Recebimentos vigentes', 'Recebimentos estornados', 'Último recebimento vigente', 'Marco da contagem'],
            [[order.activeReceiptCount, order.reversedReceiptCount, order.lastReceiptAt ? receiptDate.format(new Date(order.lastReceiptAt)) : '—',
              order.receiptActivityOn ? `${order.receiptActivitySource === 'APPROVAL' ? 'Aprovação' : 'Recebimento'} em ${order.receiptActivityOn}` : '—']]),
          makeTable(['SKU', 'Pedido', 'Recebido', 'Pendente'],
            order.items.map(item => [item.sku, item.orderedQuantity, item.receivedQuantity, item.pendingQuantity])), review);
        return [order.id.slice(0, 8).toUpperCase(), order.supplierName, order.deliveryDueDate ?? '—', labels[order.deliveryStatus],
          order.daysOverdue ?? '—', receiptProgressLabels[order.receiptProgress], order.receiptIdleDays ?? '—', items];
      });
      output.replaceChildren(element('p', `Data da filial ${asOf} · ${timeZone}`));
      if (summary.length) output.append(makeTable(['Situação', 'Pedidos no recorte', 'Linhas pendentes no recorte'],
        summary.map(row => [labels[row.deliveryStatus], row.orderCount, row.pendingLineCount])));
      if (skuSummary) output.append(makeTable(['SKU', 'Quantidade pendente', 'Quantidade em atraso'],
        [[skuSummary.sku, skuSummary.pendingQuantity, skuSummary.overdueQuantity]]));
      output.append(rows.length ? makeTable(['Pedido', 'Fornecedor', 'Entrega prevista', 'Situação do prazo', 'Dias em atraso', 'Recebimento',
        'Dias sem receber', 'Detalhes'], rows)
        : element('p', 'Nenhum pedido pendente nesta página.'));
      const navigation = element('div', undefined, 'filter');
      if (params.has('cursor')) {
        const first = element('button', 'Primeira página', 'secondary');
        first.type = 'button';
        const firstPage = new URLSearchParams(params);
        firstPage.delete('cursor');
        first.addEventListener('click', () => void load(firstPage));
        navigation.append(first);
      }
      if (nextCursor) {
        const next = element('button', 'Próximos pedidos', 'secondary');
        next.type = 'button';
        const nextPage = new URLSearchParams(params);
        nextPage.set('cursor', nextCursor);
        next.addEventListener('click', () => void load(nextPage));
        navigation.append(next);
      }
      const download = element('a', 'Baixar página da fila de entregas em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'fila-entregas-fornecedores.json';
      navigation.append(download);
      output.append(navigation);
      loaded = true;
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  section.append(element('summary', 'Fila de entregas pendentes'), form, output);
  return section;
}
