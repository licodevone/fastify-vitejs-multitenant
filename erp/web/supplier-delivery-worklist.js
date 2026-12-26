const labels = { OVERDUE: 'Em atraso', DUE_TODAY: 'Vence hoje', UPCOMING: 'Próximos', NO_TARGET: 'Sem prazo informado' };
const path = '/api/procurement/supplier-delivery/worklist';

export function renderSupplierDeliveryWorklist({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar pendências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação do prazo', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('orderId', 'UUID do pedido', { optional: true, maxLength: 36 }), field('sku', 'SKU pendente', { optional: true, maxLength: 120 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando entregas pendentes…';
    try {
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      const { orders, asOf, timeZone, truncated } = await api(`${path}?${params}`);
      const rows = orders.map(order => {
        const items = element('details');
        items.append(element('summary', 'Ver itens pendentes'), element('p', `UUID do pedido: ${order.id}`), makeTable(['SKU', 'Pedido', 'Recebido', 'Pendente'],
          order.items.map(item => [item.sku, item.orderedQuantity, item.receivedQuantity, item.pendingQuantity])));
        return [order.id.slice(0, 8).toUpperCase(), order.supplierName, order.deliveryDueDate ?? '—', labels[order.deliveryStatus], items];
      });
      output.replaceChildren(element('p', `Data da filial ${asOf} · ${timeZone}`),
        rows.length ? makeTable(['Pedido', 'Fornecedor', 'Entrega prevista', 'Situação', 'Itens'], rows)
          : element('p', 'Nenhuma entrega pendente no recorte consultado.'));
      if (truncated) output.append(element('p', 'Exibindo os primeiros 100 pedidos. Refine os filtros para encontrar outros pedidos.'));
      const download = element('a', 'Baixar fila de entregas em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'fila-entregas-fornecedores.json';
      output.append(download);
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
