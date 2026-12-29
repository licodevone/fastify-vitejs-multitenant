const receiptStatus = { RECORDED: 'Registrado', REVERSED: 'Estornado' };
const dependencyStatus = { DEPENDENT_INVOICES: 'Com dependência de notas', NO_INVOICE_DEPENDENCY: 'Sem dependência de notas',
  ALREADY_REVERSED: 'Já estornado' };
const invoiceStatus = { OPEN: 'Em aberto', PARTIALLY_PAID: 'Pagamento parcial', PAID: 'Paga', BLOCKED: 'Bloqueada', REVERSED: 'Estornada' };
const coverageLabels = { CONSISTENT: 'Pagamentos conferidos com a nota', NOT_PAYABLE: 'Nota sem saldo a pagar',
  REQUIRES_REVIEW: 'Pagamentos requerem conferência' };
const issueLabels = { PAID_AMOUNT_UNAVAILABLE: 'O valor pago registrado está indisponível.',
  PAID_AMOUNT_MISMATCH: 'A soma dos pagamentos vigentes difere do valor pago da nota.',
  OVERPAYMENT: 'Os pagamentos vigentes excedem o total da nota.',
  INVOICE_STATUS_MISMATCH: 'A situação da nota diverge dos pagamentos vigentes.',
  PAYMENTS_ON_INACTIVE_INVOICE: 'Há pagamentos vigentes em uma nota bloqueada ou estornada.' };
const invoiceDependencyLabels = { ALREADY_REVERSED: 'Nota estornada', DEPENDENT_PAYMENTS: 'Estorne os pagamentos vinculados antes da nota',
  NO_PAYMENT_DEPENDENCY: 'Sem pagamentos vigentes para estornar' };

function renderPaymentCoverage({ purchasePath, invoiceId, api, element, makeTable, accountingMoney }) {
  const section = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  section.append(element('summary', 'Conferir pagamentos da nota'), output);
  let loading = false;
  section.addEventListener('toggle', async () => {
    if (!section.open || loading) return;
    loading = true;
    output.textContent = 'Conferindo pagamentos…';
    try {
      const query = new URLSearchParams({ invoiceId, reversal: '1' });
      const path = `${purchasePath}/invoices/payment-coverage?${query}`;
      const { currency, coverage, reversalDependency } = await api(path);
      const amount = value => value === null ? '—' : accountingMoney(value, currency);
      output.replaceChildren(element('p', coverageLabels[coverage.status]),
        makeTable(['Valor da nota', 'Pago na nota', 'Pagamentos vigentes', 'Saldo a pagar'],
          [[coverage.totalMinor, coverage.registeredPaidMinor, coverage.paidMinor, coverage.outstandingMinor].map(amount)]),
        makeTable(['A conciliar', 'Com vínculo no extrato', 'Conciliado por referência', 'Estornado'],
          [[coverage.recordedMinor, coverage.statementLinkedMinor, coverage.referenceOnlyMinor, coverage.reversedMinor].map(amount)]));
      if (coverage.issues.length) {
        const issues = element('ul');
        issues.append(...coverage.issues.map(code => element('li', issueLabels[code])));
        output.append(issues);
      }
      output.append(element('p', invoiceDependencyLabels[reversalDependency.status]));
      if (reversalDependency.payments.length) output.append(makeTable(['Pagamento', 'Valor', 'Referência do contralançamento bancário'],
        reversalDependency.payments.map(row => [row.paymentId, amount(row.amountMinor), row.requiresBankReference ? 'Exigida' : 'Dispensada'])));
      const download = element('a', 'Baixar conferência dos pagamentos em JSON', 'secondary');
      download.href = `${path}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return section;
}

function renderReleaseReadiness({ purchasePath, invoiceId, api, element, makeTable, accountingMoney }) {
  const path = `${purchasePath}/invoices/release-readiness`;
  const labels = { NOT_BLOCKED: 'A nota já não está bloqueada.',
    PURCHASE_APPROVAL_REQUIRED: 'O pedido precisa de aprovação.',
    INSUFFICIENT_RECEIPTS: 'Os recebimentos vigentes são insuficientes para liberar a nota.',
    PRICE_REVIEW_REQUIRED: 'O saldo físico confere. A diferença de preço requer justificativa da Controladoria.',
    AWAITING_CONTROLLER: 'O saldo físico e o preço conferem. A nota aguarda liberação pela Controladoria.' };
  const actionLabels = { ...labels, ACCESS_DENIED: 'A liberação exige o perfil de Controladoria.',
    PURCHASE_CANCELLED: 'O pedido está cancelado.' };
  const section = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  section.append(element('summary', 'Conferir liberação da nota'), output);
  let loading = false;
  section.addEventListener('toggle', async () => {
    if (!section.open || loading) return;
    loading = true;
    output.textContent = 'Recalculando divergências…';
    const query = new URLSearchParams({ invoiceId, detail: '1', releaseAction: '1' });
    try {
      const { status, currency, currentIssues, items, releaseAction } = await api(`${path}?${query}`);
      output.replaceChildren(element('p', labels[status]));
      if (releaseAction.allowed) output.append(element('p', 'Liberação disponível para seu perfil mediante justificativa.'));
      else if (releaseAction.blocker !== status) output.append(element('p', actionLabels[releaseAction.blocker] ?? releaseAction.blocker));
      if (currentIssues.length) {
        output.append(makeTable(['SKU', 'Divergência atual', 'Esperado', 'Na nota'], currentIssues.map(({ sku, code, expected, actual }) =>
          code === 'PRICE' ? [sku, 'Preço unitário', accountingMoney(expected, currency), accountingMoney(actual, currency)]
            : [sku, 'Quantidade', expected, actual])));
      }
      if (items.length) output.append(makeTable(['SKU', 'Recebido', 'Já faturado', 'Disponível', 'Na nota', 'Falta receber'], items.map(row => [
        row.sku, row.receivedQuantity, row.invoicedQuantity, row.availableQuantity, row.invoiceQuantity, row.shortageQuantity,
      ])));
      const download = element('a', 'Baixar conferência da liberação em JSON', 'secondary');
      download.href = `${path}?${query}&download=1`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return section;
}

export function renderPurchaseReceiptReview(purchase, { api, element, field, makeTable, activityDate, accountingMoney }) {
  const section = element('details', undefined, 'accounting-section');
  const purchasePath = `/api/purchases/${encodeURIComponent(purchase.id)}`;
  const path = `${purchasePath}/receipt-review`;
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar conferência', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU da conferência', { optional: true,
    choices: [['', 'Todos os SKUs'], ...purchase.items.map(({ sku }) => [sku, sku])] }),
    field('receiptId', 'ID completo do recebimento', { optional: true, maxLength: 120 }),
    field('receiptStatus', 'Situação dos recebimentos no histórico', { optional: true,
      choices: [['', 'Todas'], ...Object.entries(receiptStatus)] }),
    field('dependencyStatus', 'Dependência de notas para estorno', {
      choices: [['ALL', 'Todas'], ...Object.entries(dependencyStatus)],
    }),
    field('invoiceId', 'ID completo da nota', { optional: true, maxLength: 120 }),
    field('invoiceStatus', 'Situação das notas no histórico', { optional: true,
      choices: [['', 'Todas'], ['ACTIVE', 'Vigentes'], ['BLOCKED', 'Bloqueadas'], ['REVERSED', 'Estornadas']] }),
    field('invoiceIssue', 'Divergência no registro da nota', { optional: true,
      choices: [['', 'Todas'], ['PRICE', 'Preço'], ['QUANTITY', 'Quantidade'], ['NONE', 'Sem divergência registrada']] }),
    field('from', 'Registrados a partir de (UTC)', { type: 'date', optional: true }),
    field('to', 'Registrados até (UTC)', { type: 'date', optional: true }),
    field('reversedFrom', 'Estornados a partir de (UTC)', { type: 'date', optional: true }),
    field('reversedTo', 'Estornados até (UTC)', { type: 'date', optional: true }),
    field('releasedFrom', 'Notas liberadas a partir de (UTC)', { type: 'date', optional: true }),
    field('releasedTo', 'Notas liberadas até (UTC)', { type: 'date', optional: true }), submit);
  let loading = false;
  async function load() {
    if (!section.open || loading) return;
    loading = true;
    submit.disabled = true;
    const data = new FormData(form);
    const params = new URLSearchParams([...data].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    const documentFiltered = (params.has('dependencyStatus') && params.get('dependencyStatus') !== 'ALL')
      || ['receiptId', 'receiptStatus', 'invoiceId', 'invoiceStatus', 'invoiceIssue', 'from', 'to', 'reversedFrom', 'reversedTo',
        'releasedFrom', 'releasedTo']
        .some(key => params.has(key));
    params.set('amounts', '1');
    params.set('invoiceDependency', '1');
    const query = params.size ? `?${params}` : '';
    output.textContent = 'Consultando recebimentos e notas…';
    try {
      const { items, receipts, invoiceReview, currency, amountReview, dependencyCounts } = await api(path + query);
      const amount = value => value == null ? '—' : currency ? accountingMoney(value, currency) : value;
      output.replaceChildren(makeTable(['SKU', 'Pedido', 'Recebido vigente', 'Estornado', 'Pendente'], items.map(row => [
        row.sku, row.orderedQuantity, row.receivedQuantity, row.reversedQuantity, row.pendingQuantity,
      ])));
      if (documentFiltered) output.append(element('p', 'Os totais por SKU consideram todo o histórico do item.'));
      if (dependencyCounts) output.append(makeTable(['Dependência de notas para estorno', 'Recebimentos antes do filtro de dependência'],
        Object.entries(dependencyStatus).map(([code, label]) => [label, dependencyCounts[code]])));
      if (receipts.length) {
        const evidence = receipts.flatMap(receipt => {
          const { status, blockers } = receipt.invoiceDependency;
          let dependency = status === 'ALREADY_REVERSED' ? 'Recebimento estornado' : 'Sem dependência de notas contabilizadas';
          if (blockers.length) {
            dependency = element('ul');
            dependency.append(...blockers.map(row => element('li',
              `${row.sku} · Restariam ${row.remainingQuantity} de ${row.invoicedQuantity} faturadas · Faltariam ${row.shortageQuantity}`)));
          }
          return receipt.items.map(({ sku, quantity, unitPriceMinor, totalMinor }, index) => [
            receipt.id, sku, quantity, amount(unitPriceMinor), amount(totalMinor), receiptStatus[receipt.status] ?? receipt.status,
            receipt.occurredAt ? activityDate(receipt.occurredAt) : '—',
            receipt.reversedAt ? activityDate(receipt.reversedAt) : '—', receipt.reversalReason ?? '—', index === 0 ? dependency : '—',
          ]);
        });
        output.append(makeTable(['Recebimento', 'SKU', 'Quantidade', 'Valor unitário', 'Valor da linha', 'Situação',
          'Registrado em', 'Estornado em', 'Justificativa do estorno', 'Dependência de notas para estorno'], evidence));
      } else output.append(element('p', 'Nenhum recebimento no recorte.'));
      const { summary, invoices } = invoiceReview;
      output.append(element('h4', 'Conferência das notas por SKU'),
        element('p', `${summary.active} vigente(s), ${summary.blocked} bloqueada(s) e ${summary.reversed} estornada(s).`),
        makeTable(['SKU', 'Pedido', 'Recebido vigente', 'Faturado vigente', 'Em notas bloqueadas', 'Em notas estornadas',
          'Pedido menos faturado', 'Recebido menos faturado'], invoiceReview.items.map(row => [row.sku, row.orderedQuantity,
          row.receivedQuantity, row.invoicedQuantity, row.blockedInvoiceQuantity, row.reversedInvoiceQuantity,
          row.orderedMinusInvoicedQuantity, row.receivedMinusInvoicedQuantity])));
      if (amountReview.length) {
        const showAmount = ({ knownMinor, missingLines }) => missingLines ? `${amount(knownMinor)} · ${missingLines} sem valor` : amount(knownMinor);
        output.append(element('h4', 'Valores registrados por SKU'),
          makeTable(['SKU', 'Recebido vigente', 'Recebimento estornado', 'Faturado vigente', 'Nota bloqueada', 'Nota estornada',
            'Recebido menos faturado'], amountReview.map(row => [row.sku,
            ...[row.received, row.reversedReceipt, row.invoiced, row.blockedInvoice, row.reversedInvoice].map(showAmount),
            amount(row.receivedMinusInvoicedMinor)])));
      }
      output.append(element('h4', 'Histórico das notas'));
      const describeIssue = ({ code, expected, actual }) => code === 'PRICE'
        ? `Preço unitário esperado ${amount(expected)} · informado ${amount(actual)}`
        : `Quantidade disponível ${expected} · informada ${actual}`;
      const notes = (invoice, sku) => {
        const list = element('ul');
        for (const issue of (invoice.issues ?? []).filter(item => item.sku === sku)) {
          list.append(element('li', `No registro: ${describeIssue(issue)}`));
        }
        if (invoice.resolution) {
          const { reason, actorId, occurredAt, acceptedIssues } = invoice.resolution;
          list.append(element('li', `Liberação: ${reason} · ${actorId} · ${activityDate(occurredAt)}`));
          for (const issue of acceptedIssues.filter(item => item.sku === sku)) {
            list.append(element('li', `Aceita na liberação: ${describeIssue(issue)}`));
          }
        }
        if (invoice.reversalReason) list.append(element('li', `Estorno: ${invoice.reversalReason}`));
        return list.children.length ? list : '—';
      };
      if (invoices.length) output.append(makeTable(['Nota', 'SKU', 'Quantidade', 'Valor unitário', 'Valor da linha', 'Situação',
        'Registrada em', 'Estornada em', 'Evidências', 'Dossiê'],
        invoices.flatMap(invoice => {
          const dossier = element('a', `Baixar dossiê da nota ${invoice.id}`, 'secondary');
          dossier.href = `${purchasePath}/invoices/export?${new URLSearchParams({ invoiceId: invoice.id })}`;
          const actions = element('div');
          if (invoice.status === 'BLOCKED') {
            actions.append(renderReleaseReadiness({ purchasePath, invoiceId: invoice.id, api, element, makeTable, accountingMoney }));
          }
          actions.append(renderPaymentCoverage({ purchasePath, invoiceId: invoice.id, api, element, makeTable, accountingMoney }), dossier);
          return invoice.items.map(({ sku, quantity, unitPriceMinor, totalMinor }, index) => [
            invoice.id, sku, quantity, amount(unitPriceMinor), amount(totalMinor),
            invoiceStatus[invoice.status] ?? invoice.status, invoice.occurredAt ? activityDate(invoice.occurredAt) : '—',
            invoice.reversedAt ? activityDate(invoice.reversedAt) : '—', notes(invoice, sku), index === 0 ? actions : '—',
          ]);
        })));
      else output.append(element('p', 'Nenhuma nota no recorte do histórico.'));
      const download = element('a', 'Baixar conferência em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'conferencia-recebimentos-compra.json';
      output.append(download);
    } catch (error) {
      output.textContent = error.message;
    } finally {
      loading = false;
      submit.disabled = false;
    }
  }
  section.addEventListener('toggle', load);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });

  section.append(element('summary', 'Conferência de recebimentos e notas por SKU'), form, output);
  return section;
}
