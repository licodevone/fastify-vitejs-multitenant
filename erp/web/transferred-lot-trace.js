export function renderTransferredLotTrace({ api, element, field, makeTable, activityDate }) {
  const path = '/api/stock/transferred-lots/trace';
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar origem do lote', 'secondary');
  submit.type = 'submit';
  form.append(field('sku', 'SKU', { maxLength: 80 }), field('lotCode', 'Código do lote', { maxLength: 80 }),
    field('originBranchId', 'Identificador da filial de origem', { maxLength: 120, optional: true }),
    field('reportId', 'UUID do apontamento de produção', { maxLength: 36, optional: true }),
    field('dispatchStatus', 'Conferência dos despachos', { optional: true,
      choices: [['', 'Todos'], ['MATCHED', 'Sem divergências'], ['DIVERGENT', 'Com divergências']] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { APPROVED: 'Aprovada', REJECTED: 'Rejeitada', PENDING: 'Pendente' };
  const dispatchIssues = {
    RECEIPT_OVER_DISPATCH: 'Recebimentos acima do despacho',
    CUSTODY_RECEIPT_MISMATCH: 'Custódia diverge dos comprovantes',
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando a custódia do lote…';
    try {
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      params.set('reconcileDispatches', '1');
      const { sku, lotCode, lots, truncated, filters } = await api(`${path}?${params}`);
      output.replaceChildren();
      if (!lots.length) output.append(element('p', 'Nenhum lote expedido para esta filial corresponde aos filtros.'));
      for (const lot of lots) {
        const history = element('details');
        history.append(element('summary', `${lot.originBranchName} · apontamento ${lot.reportId} · ${lot.protectedQuantity} em custódia`),
          element('p', `Ordem ${lot.productionOrderId} · fabricação ${activityDate(lot.producedAt)}`),
          makeTable(['Despachado', 'Em trânsito', 'Recebido', 'Liberado para saldo genérico', 'Baixa líquida', 'Estornado', 'Saldo protegido'], [[lot.dispatchedQuantity,
            lot.inTransitQuantity, lot.receivedQuantity, lot.releasedQuantity, lot.issuedQuantity, lot.reversedQuantity, lot.protectedQuantity]]));
        if (lot.expiresOn) history.append(element('p', `Validade registrada na origem até ${lot.expiresOn}.`));
        if (lot.qualityHeld) history.append(element('p', 'Lote com bloqueio de qualidade ativo.'));
        history.append(element('h4', 'Conferência dos despachos'));
        if (lot.dispatchSummary) history.append(element('p',
          `Despachos da origem. ${lot.dispatchSummary.matched} sem divergências e ${lot.dispatchSummary.divergent} com divergências.`));
        history.append(lot.dispatches.length ? makeTable([
          'Transferência', 'Despachado', 'Recebido nos comprovantes', 'Recebido na custódia', 'Pendente de recebimento',
          'Conferência', 'Data', 'Responsável',
        ], lot.dispatches.map(row => [
          row.reference, row.quantity, row.reconciliation.documentedReceivedQuantity, row.reconciliation.custodyReceivedQuantity,
          row.reconciliation.pendingReceiptQuantity, row.reconciliation.issues.map(issue => dispatchIssues[issue]).join(' · ') || 'Conferido',
          activityDate(row.dispatchedAt), row.dispatchedBy,
        ])) : element('p', 'Nenhum despacho nesta situação.'));
        if (lot.receipts.length) history.append(element('h4', 'Recebimentos'), makeTable(['Transferência', 'Comprovante', 'Quantidade', 'Saldo protegido', 'Data', 'Responsável'],
          lot.receipts.map(row => [row.transferReference, row.receiptReference ?? row.receiptId, row.quantity, row.protectedQuantity, activityDate(row.receivedAt), row.receivedBy])));
        for (const [title, rows] of [['Liberações de custódia', lot.releases], ['Baixas identificadas', lot.issues], ['Estornos de baixas', lot.reversals]]) {
          if (rows.length) history.append(element('h4', title), makeTable(['Evidência', 'Quantidade', 'Estado', 'Solicitação', 'Revisão'],
            rows.map(row => [row.evidenceReference, row.quantity, statuses[row.status], `${activityDate(row.createdAt)} · ${row.createdBy}`,
              row.reviewedAt ? `${activityDate(row.reviewedAt)} · ${row.reviewedBy}` : '—'])));
        }
        if (lot.historyTruncated) history.append(element('p', 'Cada tabela exibe até 50 registros recentes. Os totais cobrem todo o histórico.'));
        output.append(history);
      }
      if (truncated) output.append(element('p', 'Exibindo as primeiras 25 origens encontradas.'));
      const download = element('a', 'Baixar rastreabilidade em JSON', 'secondary');
      download.href = `${path}/export?${new URLSearchParams({ sku, lotCode, ...filters })}`;
      download.download = 'rastreabilidade-lote-transferido.json';
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element('h3', 'Rastreabilidade de lotes recebidos por transferência'), form, output);
  return section;
}
