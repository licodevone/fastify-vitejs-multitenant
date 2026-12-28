export function renderProjectFinancialOverview(project, { api, element, field, makeTable, accountingMoney }) {
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar execução', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência inicial ou única', { type: 'month', optional: true }),
    field('toPeriod', 'Competência final', { type: 'month', optional: true }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }),
    field('byPeriod', 'Detalhamento', { optional: true, choices: [['', 'Totais por moeda'], ['1', 'Totais e competências']] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  const formatInteger = new Intl.NumberFormat('pt-BR');
  const formatAmount = (amount, currency) => currency === 'BRL' ? accountingMoney(amount, currency) : formatInteger.format(BigInt(amount));
  const amountColumns = ['Moeda', 'Mão de obra aprovada', 'Indiretos aprovados', 'Total de custos',
    'Cobranças em revisão', 'Cobranças aprovadas', 'Cobranças rejeitadas'];
  const amountCells = row => [row.currency, ...[row.laborMinor, row.indirectMinor, row.approvedCostMinor,
    row.billingPendingMinor, row.billingApprovedMinor, row.billingRejectedMinor].map(amount => formatAmount(amount, row.currency))];

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando a execução financeira…';
    try {
      const path = `/api/projects/${encodeURIComponent(project.id)}/financial-overview`;
      const data = new FormData(form);
      const period = data.get('period');
      const toPeriod = data.get('toPeriod');
      const params = new URLSearchParams([...data].filter(([, value]) => value));
      const query = params.size ? `?${params}` : '';
      const { budget, currencies, periods, asOf } = await api(path + query);
      const download = element('a', 'Baixar execução financeira em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'execucao-financeira-projeto.json';
      const budgetMoney = amount => formatAmount(amount, budget.currency);
      const scope = toPeriod && period && toPeriod !== period ? `Execução de ${period} a ${toPeriod}`
        : period ? `Execução da competência ${period}` : toPeriod ? `Execução até ${toPeriod}` : 'Execução de todas as competências';
      output.replaceChildren(...(asOf ? [element('p', `Situação registrada até o fim de ${asOf} (UTC).`)] : []),
        element('h4', 'Orçamento acumulado na moeda do projeto'),
        makeTable(['Moeda', 'Orçamento', 'Custos aprovados', 'Saldo estimado'], [[budget.currency,
          budgetMoney(budget.amountMinor), budgetMoney(budget.approvedCostMinor), budgetMoney(budget.remainingMinor)]]),
        element('h4', scope));
      if (!currencies.length) output.append(element('p', 'Nenhum custo aprovado ou preparo de cobrança nesse recorte.'));
      else output.append(makeTable(amountColumns, currencies.map(amountCells)),
        element('p', 'Os preparos internos de cobrança usam o mês da medição de origem. Uma medição pode aparecer em mais de uma situação quando um preparo rejeitado é substituído.'));
      if (periods?.length) {
        output.append(element('h4', 'Execução por competência'),
          makeTable(['Competência', ...amountColumns], periods.map(row => [row.period, ...amountCells(row)])));
      }
      if (budget.currency !== 'BRL' || currencies.some(row => row.currency !== 'BRL')) {
        output.append(element('p', 'Moedas diferentes de BRL são exibidas em unidades monetárias mínimas.'));
      }
      output.append(download);
      if (!asOf) output.append(renderIndirectPostingCoverage(`${path}/indirect-postings`, { period, toPeriod }, {
        api, element, field, makeTable, formatAmount,
      }));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }

  details.append(element('summary', 'Execução financeira'), form, output);
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  return details;
}

function renderIndirectPostingCoverage(path, { period, toPeriod }, { api, element, field, makeTable, formatAmount }) {
  const section = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar contabilização', 'secondary');
  submit.type = 'submit';
  const labels = { NO_PROPOSAL: 'Sem proposta', PENDING: 'Proposta em revisão', REJECTED: 'Proposta rejeitada',
    POSTED: 'Conferida no razão', LEDGER_MISMATCH: 'Divergência no razão' };
  form.append(field('period', 'Competência inicial ou única', { type: 'month', optional: true, value: period || undefined }),
    field('toPeriod', 'Competência final', { type: 'month', optional: true, value: toPeriod || undefined }),
    field('evidenceReference', 'Referência exata da evidência', { optional: true, maxLength: 120 }),
    field('status', 'Situação', { optional: true, choices: [['', 'Todas'], ['UNRESOLVED', 'Todas as pendências'], ...Object.entries(labels)] }),
    submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  output.tabIndex = -1;
  let loaded = false;
  function selections() {
    return new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  }
  async function load(params = selections(), navigate = false) {
    if (submit.disabled) return;
    submit.disabled = true;
    const query = params.size ? `?${params}` : '';
    output.textContent = 'Conferindo a contabilização…';
    try {
      const report = await api(path + query);
      output.replaceChildren(report.summary.length ? makeTable(['Situação', 'Moeda', 'Custos aprovados', 'Valor'],
        report.summary.map(row => [labels[row.status], row.currency, row.count, formatAmount(row.amountMinor, row.currency)]))
        : element('p', 'Nenhum custo indireto aprovado neste recorte.'));
      if (report.costs.length) output.append(makeTable(['Evidência', 'Competência', 'Moeda', 'Valor', 'Situação', 'Lançamento'],
        report.costs.map(row => [row.evidenceReference, row.period, row.currency, formatAmount(row.amountMinor, row.currency),
          labels[row.status], row.ledgerEntryId ?? '—'])));
      else if (report.summary.length) output.append(element('p', 'Nenhum custo aprovado nesta página.'));
      const download = element('a', 'Baixar página da conferência em JSON', 'secondary');
      const exportParams = new URLSearchParams(params);
      exportParams.set('download', '1');
      download.href = `${path}?${exportParams}`;
      output.append(download);
      if (params.has('cursor')) {
        const firstPage = element('button', 'Primeira página', 'secondary');
        firstPage.type = 'button';
        firstPage.addEventListener('click', () => {
          const first = new URLSearchParams(params);
          first.delete('cursor');
          void load(first, true);
        });
        output.append(firstPage);
      }
      if (report.nextCursor) {
        const nextPage = element('button', 'Próxima página', 'secondary');
        nextPage.type = 'button';
        nextPage.addEventListener('click', () => {
          const next = new URLSearchParams(params);
          next.set('cursor', report.nextCursor);
          void load(next, true);
        });
        output.append(nextPage);
      }
      if (navigate) output.focus();
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.append(element('summary', 'Contabilização dos custos indiretos'), form, output);
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  return section;
}
