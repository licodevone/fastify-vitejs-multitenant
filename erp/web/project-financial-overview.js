export function renderProjectFinancialOverview(project, { api, element, field, makeTable, accountingMoney }) {
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar execução', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência', { type: 'month', optional: true }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  const formatInteger = new Intl.NumberFormat('pt-BR');
  const formatAmount = (amount, currency) => currency === 'BRL' ? accountingMoney(amount, currency) : formatInteger.format(BigInt(amount));

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando a execução financeira…';
    try {
      const path = `/api/projects/${encodeURIComponent(project.id)}/financial-overview`;
      const period = new FormData(form).get('period');
      const query = period ? `?${new URLSearchParams({ period })}` : '';
      const { budget, currencies } = await api(path + query);
      const download = element('a', 'Baixar execução financeira em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'execucao-financeira-projeto.json';
      const budgetMoney = amount => formatAmount(amount, budget.currency);
      output.replaceChildren(element('h4', 'Orçamento acumulado na moeda do projeto'),
        makeTable(['Moeda', 'Orçamento', 'Custos aprovados', 'Saldo estimado'], [[budget.currency,
          budgetMoney(budget.amountMinor), budgetMoney(budget.approvedCostMinor), budgetMoney(budget.remainingMinor)]]),
        element('h4', period ? `Execução da competência ${period}` : 'Execução de todas as competências'));
      if (!currencies.length) output.append(element('p', 'Nenhum custo aprovado ou preparo de cobrança nesse recorte.'));
      else output.append(makeTable(['Moeda', 'Mão de obra aprovada', 'Indiretos aprovados', 'Total de custos',
        'Cobranças em revisão', 'Cobranças aprovadas', 'Cobranças rejeitadas'], currencies.map(row => {
        const money = amount => formatAmount(amount, row.currency);
        return [row.currency, money(row.laborMinor), money(row.indirectMinor), money(row.approvedCostMinor),
          money(row.billingPendingMinor), money(row.billingApprovedMinor), money(row.billingRejectedMinor)];
      })), element('p', 'Os preparos internos de cobrança usam o mês da medição de origem. Uma medição pode aparecer em mais de uma situação quando um preparo rejeitado é substituído.'));
      if (budget.currency !== 'BRL' || currencies.some(row => row.currency !== 'BRL')) {
        output.append(element('p', 'Moedas diferentes de BRL são exibidas em unidades monetárias mínimas.'));
      }
      output.append(download, renderIndirectPostingCoverage(`${path}/indirect-postings`, period, {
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

function renderIndirectPostingCoverage(path, period, { api, element, field, makeTable, formatAmount }) {
  const section = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar contabilização', 'secondary');
  submit.type = 'submit';
  const labels = { NO_PROPOSAL: 'Sem proposta', PENDING: 'Proposta em revisão', REJECTED: 'Proposta rejeitada',
    POSTED: 'Conferida no razão', LEDGER_MISMATCH: 'Divergência no razão' };
  form.append(field('status', 'Situação', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    const params = new URLSearchParams();
    if (period) params.set('period', period);
    const status = new FormData(form).get('status');
    if (status) params.set('status', status);
    const query = params.size ? `?${params}` : '';
    output.textContent = 'Conferindo a contabilização…';
    try {
      const report = await api(path + query);
      output.replaceChildren(report.summary.length ? makeTable(['Situação', 'Moeda', 'Custos aprovados', 'Valor'],
        report.summary.map(row => [labels[row.status], row.currency, row.count, formatAmount(row.amountMinor, row.currency)]))
        : element('p', 'Nenhum custo indireto aprovado neste período.'));
      if (report.costs.length) output.append(makeTable(['Evidência', 'Competência', 'Moeda', 'Valor', 'Situação', 'Lançamento'],
        report.costs.map(row => [row.evidenceReference, row.period, row.currency, formatAmount(row.amountMinor, row.currency),
          labels[row.status], row.ledgerEntryId ?? '—'])));
      else if (report.summary.length) output.append(element('p', 'Nenhum custo aprovado nesta situação.'));
      if (report.truncated) output.append(element('p', 'Exibindo até 50 custos. Use o filtro de situação para refinar a lista.'));
      const download = element('a', 'Baixar cobertura contábil em JSON', 'secondary');
      params.set('download', '1');
      download.href = `${path}?${params}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  section.append(element('summary', 'Contabilização dos custos indiretos'), form, output);
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  return section;
}
