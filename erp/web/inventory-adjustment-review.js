import { downloadJson } from './migration-pilot.js';

export function renderInventoryAdjustmentReview({ actor, api, element, field, button, makeTable, activityDate, openOperationalForm }) {
  const path = '/api/stock/inventory-adjustments';
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir ajustes', 'secondary');
  submit.type = 'submit';
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let current;
  let cursor;
  const next = button('Próxima página de ajustes', () => {
    const params = new URLSearchParams(current);
    params.set('cursor', cursor);
    void load(params);
  });
  next.hidden = true;
  const statuses = { TRACE_CONFIRMED: 'Movimento conferido', ZERO_DIFFERENCE: 'Sem diferença',
    MISSING_MOVEMENT: 'Movimento ausente', DIVERGENT: 'Movimento divergente' };
  const periods = { OPEN: 'Aberta', CLOSED: 'Encerrada', PERIOD_MISSING: 'Sem cadastro', POLICY_MISSING: 'Sem política contábil' };
  const evidenceLabels = { traceStatus: 'Movimento físico', periodStatus: 'Situação da competência', rule: 'Regra de lançamento',
    basis: 'Base documental', reconciliation: 'Conciliação da valoração', ledgerAmount: 'Valor do razão',
    pendingWithdrawalId: 'Retirada pendente', blockers: 'Bloqueios', status: 'Prontidão', period: 'Competência',
    postingDraft: 'Minuta de partidas', quantityDelta: 'Diferença de quantidade', officialValuation: 'Valoração oficial' };
  const steps = { VERIFY_MOVEMENT: 'Conferir o movimento físico', REVIEW_CALENDAR: 'Verificar o calendário contábil',
    REVIEW_POSTING_RULE: 'Preparar ou revisar a regra de lançamento', REVIEW_VALUATION_BASIS: 'Preparar ou revisar a base documental',
    REVIEW_POSTING_AMOUNT: 'Conferir o valor por partida',
    RECONCILE_VALUATION: 'Conferir a declaração de valoração', AWAIT_OFFICIAL_VALUATION: 'Consultar a valoração oficial',
    AWAIT_POSTING: 'Conferir lançamento', POSTED: 'Lançado no razão', REVERSED: 'Estornado no razão',
    NO_ADJUSTMENT: 'Sem ajuste a preparar' };
  form.append(field('from', 'Data inicial', { type: 'date', optional: true }),
    field('to', 'Data final', { type: 'date', optional: true }), field('sku', 'SKU', { maxLength: 120, optional: true }),
    field('countId', 'ID completo da contagem', { maxLength: 36, optional: true }),
    field('status', 'Rastreio', { choices: [['', 'Todos'], ...Object.entries(statuses)], optional: true }),
    field('period', 'Competência contábil', { type: 'month', optional: true }),
    field('periodStatus', 'Situação da competência', { choices: [['', 'Todas'], ...Object.entries(periods)], optional: true }),
    field('reviewStep', 'Próxima etapa', { choices: [['', 'Todas'], ...Object.entries(steps)], optional: true }), submit);
  const valuation = { PENDING_COST_BASIS: 'Base de custo pendente', DOCUMENTED_COST_BASIS: 'Base documental aprovada',
    NOT_REQUIRED: 'Sem quantidade a valorar' };
  const postingBlockers = {
    PHYSICAL_TRACE_UNCONFIRMED: 'Movimento físico a conferir',
    ACCOUNTING_POLICY_MISSING: 'Política contábil ausente',
    ACCOUNTING_PERIOD_MISSING: 'Competência contábil ausente',
    ACCOUNTING_PERIOD_CLOSED: 'Competência contábil encerrada',
    STOCK_VALUATION_REQUIRED: 'Valoração de estoque pendente',
    POSTING_RULE_REQUIRED: 'Regra de contabilização pendente',
    LEDGER_AMOUNT_OUT_OF_RANGE: 'Valor superior ao limite por partida do razão',
  };

  function reversalPreview(countId, postingLinesTable) {
    const form = element('form', undefined, 'filter');
    const submit = element('button', 'Pré-conferir estorno', 'secondary');
    submit.type = 'submit';
    const output = element('div');
    output.setAttribute('aria-live', 'polite');
    const url = `${path}/${encodeURIComponent(countId)}/accounting-cycle`;
    form.append(field('reversalOn', 'Data contábil do estorno', { type: 'date' }), submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      output.textContent = 'Conferindo estorno…';
      const params = new URLSearchParams(new FormData(form));
      try {
        const { reversalPreview: preview } = await api(`${url}?${params}`);
        output.replaceChildren(element('p', preview.status === 'READY'
          ? `Estorno apto na competência ${preview.period} · ${preview.currency}.` : preview.message));
        if (preview.status === 'READY') {
          output.append(element('p', `Razão original ${preview.originalLedgerEntryId} · ${activityDate(preview.occurredAt)}`),
            postingLinesTable(preview.lines));
        }
        const download = element('a', 'Baixar pré-conferência em JSON', 'secondary');
        params.set('download', '1');
        download.href = `${url}?${params}`;
        output.append(download);
      } catch (error) { output.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    const section = element('div');
    section.append(form, output);
    return section;
  }

  function valuationScenario(countId) {
    const scenario = element('form', undefined, 'filter');
    const calculate = element('button', 'Simular valoração', 'secondary');
    calculate.type = 'submit';
    const result = element('div');
    result.setAttribute('aria-live', 'polite');
    scenario.append(field('currency', 'Moeda do cenário', { maxLength: 3 }),
      field('unitCostMinor', 'Custo unitário em unidades monetárias mínimas', { maxLength: 26 }), calculate);
    scenario.addEventListener('submit', async event => {
      event.preventDefault();
      if (calculate.disabled) return;
      calculate.disabled = true;
      result.textContent = 'Calculando cenário…';
      try {
        const fields = new FormData(scenario);
        const report = await api(`${path}/${encodeURIComponent(countId)}/valuation-preview`, {
          currency: fields.get('currency').trim().toUpperCase(),
          unitCostMinor: fields.get('unitCostMinor').trim(),
        });
        const download = element('button', 'Baixar cenário em JSON', 'secondary');
        download.type = 'button';
        download.addEventListener('click', () => downloadJson(element, report, 'cenario-valoracao-ajuste.json'));
        result.replaceChildren(element('p', `Variação simulada de ${report.valueDeltaMinor} unidades monetárias mínimas em ${report.currency}.`), download);
      } catch (error) { result.textContent = error.message; }
      finally { calculate.disabled = false; }
    });
    const section = element('section');
    section.append(scenario, result);
    return section;
  }

  const postingLinesTable = lines => makeTable(['Conta', 'Débito em unidades mínimas', 'Crédito em unidades mínimas'],
    lines.map(line => [line.account, line.debitMinor, line.creditMinor]));

  const reviewBlockerLabels = {
    INVENTORY_POSTING_EVIDENCE_OUTDATED: 'A documentação mudou. Registre uma minuta atual antes de aprovar.',
    INVENTORY_POSTING_EVIDENCE_REVIEWED: 'A minuta já recebeu parecer.',
    INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED: 'O registro não contém uma minuta de partidas.',
    INVENTORY_POSTING_EVIDENCE_SEGREGATION: 'O parecer exige revisão independente.',
    INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED: 'O parecer exige acesso de gestão contábil.',
  };

  function reviewPanel(record, recordEndpoint, allowActions = true) {
    const panel = element('div');
    if (record.review) {
      const { decision, reason, reviewedBy, reviewedAt } = record.review;
      panel.append(element('p', decision === 'APPROVED' ? 'Minuta aprovada' : 'Minuta rejeitada'),
        element('p', `${reviewedBy} · ${activityDate(reviewedAt)} · ${reason}`));
    } else if (record.hasPostingDraft) {
      panel.append(element('p', 'Aguardando parecer'));
      if (allowActions && actor.role === 'accounting_manager' && actor.id !== record.recordedBy) {
        const notice = element('p');
        notice.setAttribute('role', 'status');
        const review = button('Conferir e emitir parecer', async () => {
          review.disabled = true;
          notice.textContent = 'Verificando decisões disponíveis…';
          try {
            const { reviewReadiness } = await api(`${recordEndpoint}/comparison?reviewReadiness=1`);
            const choices = [];
            if (!reviewReadiness.approveBlockedBy) choices.push(['approve', 'Aprovar']);
            if (!reviewReadiness.rejectBlockedBy) choices.push(['reject', 'Rejeitar']);
            notice.textContent = reviewBlockerLabels[reviewReadiness.approveBlockedBy] ?? '';
            if (choices.length) openOperationalForm('Emitir parecer sobre a minuta',
              `${recordEndpoint}/review`, [{ name: 'decision', label: 'Decisão', options: { choices } },
                { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
              'O parecer registra a conferência interna da minuta.');
          } catch (error) { notice.textContent = error.message; }
          finally { review.disabled = false; }
        });
        panel.append(review, notice);
      }
    } else panel.textContent = '—';
    return panel;
  }

  function postingDraftQueue() {
    const endpoint = `${path}/posting-drafts`;
    const panel = element('details');
    const form = element('form', undefined, 'filter');
    const results = element('div');
    results.setAttribute('aria-live', 'polite');
    const search = element('button', 'Consultar minutas', 'secondary');
    search.type = 'submit';
    form.append(field('sku', 'SKU', { maxLength: 120, optional: true }),
      field('period', 'Competência da minuta', { type: 'month', optional: true }),
      field('currency', 'Moeda da minuta', { maxLength: 3, optional: true }),
      field('minAmountMinor', 'Valor mínimo em unidades monetárias mínimas', { maxLength: 30, inputMode: 'numeric', optional: true }),
      field('maxAmountMinor', 'Valor máximo em unidades monetárias mínimas', { maxLength: 30, inputMode: 'numeric', optional: true }),
      field('asOf', 'Data de corte dos pareceres (UTC)', { type: 'date', optional: true }),
      field('reviewedFrom', 'Data inicial do parecer (UTC)', { type: 'date', optional: true }),
      field('reviewedTo', 'Data final do parecer (UTC)', { type: 'date', optional: true }),
      field('latest', 'Registros por contagem', { choices: [['', 'Todas as minutas'], ['1', 'Última minuta'],
        ['APPROVED', 'Última minuta aprovada']], optional: true }),
      field('minPendingDays', 'Dias completos aguardando parecer', { type: 'number', min: 0, max: 3650, optional: true }),
      field('decision', 'Situação do parecer', { choices: [['', 'Todas'], ['PENDING', 'Pendente'],
        ['APPROVED', 'Aprovado'], ['REJECTED', 'Rejeitado']], optional: true }),
      field('draftValidity', 'Vigência atual', { choices: [['', 'Todas'], ['CURRENT', 'Vigentes'],
        ['OUTDATED', 'Desatualizadas']], optional: true }),
      field('changedField', 'Evidência alterada', {
        choices: [['', 'Qualquer vigência'], ...Object.entries(evidenceLabels)], optional: true,
      }), search);
    async function load(params, cursor) {
      if (search.disabled) return;
      search.disabled = true;
      const query = new URLSearchParams(params);
      query.set('validity', '1');
      query.set('validityDetails', '1');
      query.set('amountSummary', '1');
      if (cursor) query.set('cursor', cursor);
      results.textContent = 'Conferindo minutas…';
      try {
        const report = await api(`${endpoint}?${query}`);
        const { pending, approved, rejected, pendingAtMinimumAge } = report.summary;
        const showPendingDays = pendingAtMinimumAge !== undefined;
        const file = element('a', 'Baixar página em JSON', 'secondary');
        file.href = `${endpoint}?${query}&download=1`;
        results.replaceChildren(element('p', `${pending} pendente(s), ${approved} aprovada(s) e ${rejected} rejeitada(s) no recorte.`));
        if (report.filters.asOf) results.append(element('p',
          `Registros e pareceres até ${report.filters.asOf} (UTC). A vigência e os dossiês refletem a consulta atual.`));
        if (showPendingDays) results.append(element('p',
          `${pendingAtMinimumAge} minuta(s) aguardam parecer há pelo menos ${report.filters.minPendingDays} dia(s).`));
        if (report.draftAmountTotals.length) {
          const decisions = { PENDING: 'Pendente', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
          results.append(element('h4', 'Valores documentais antes dos filtros de parecer, idade e vigência'),
            makeTable(['Moeda', 'Situação do parecer', 'Minutas no recorte', 'Valor em unidades mínimas'],
              report.draftAmountTotals.map(row => [row.currency, decisions[row.decision], row.draftCount, row.amountMinor])));
        }
        const { examined, matched, byField } = report.changeSummary;
        if (report.validitySummary) {
          const { current, outdated, matched } = report.validitySummary;
          results.append(element('p', `${current} vigente(s) e ${outdated} desatualizada(s) na página examinada. ${matched} atende(m) à seleção.`));
        }
        if (report.filters.changedField) results.append(element('p',
          `${matched} de ${examined} minuta(s) examinada(s) nesta página têm alteração na evidência selecionada.`));
        if (byField.length) results.append(makeTable(['Evidência alterada', 'Minutas afetadas na página examinada'],
          byField.map(({ field, count }) => [evidenceLabels[field] ?? field, count])));
        if (report.approvedDraftTotals?.length) {
          results.append(makeTable(['Moeda', 'Aprovadas vigentes na página examinada', 'Valor vigente em unidades mínimas',
            'Aprovadas desatualizadas na página examinada', 'Valor desatualizado em unidades mínimas'],
          report.approvedDraftTotals.map(row => [row.currency, row.currentCount, row.currentMinor, row.outdatedCount, row.outdatedMinor])));
        }
        if (report.records.length) {
          results.append(makeTable(['SKU', 'Competência', 'Valor em unidades mínimas', 'Registro', 'Vigência', 'Evidências alteradas', 'Parecer',
            ...(showPendingDays ? ['Dias pendentes'] : []), 'Dossiê'],
            report.records.map(record => {
              const recordEndpoint = `${path}/${encodeURIComponent(record.countId)}/posting-evidence/records/${encodeURIComponent(record.id)}`;
              const link = element('a', 'Baixar dossiê em JSON');
              link.href = `${recordEndpoint}?download=1`;
              const files = element('div');
              files.append(link);
              if (record.validity === 'OUTDATED') {
                const comparison = element('a', 'Baixar comparação em JSON');
                comparison.href = `${recordEndpoint}/comparison?download=1`;
                files.append(element('br'), comparison);
              }
              return [record.sku, record.draft.period, `${record.draft.amountMinor} ${record.draft.currency}`,
                activityDate(record.recordedAt), record.validity === 'CURRENT' ? 'Vigente' : 'Desatualizada',
                record.changedFields.map(key => evidenceLabels[key] ?? key).join(', ') || '—',
                reviewPanel({ ...record, hasPostingDraft: true }, recordEndpoint, !report.filters.asOf),
                ...(showPendingDays ? [record.pendingDays] : []), files];
            })));
        } else results.append(element('p', 'Nenhuma minuta desta página corresponde aos filtros.'));
        results.append(file);
        if (cursor) results.append(button('Primeira página', () => void load(params)));
        if (report.nextCursor) results.append(button('Próxima página', () => void load(params, report.nextCursor)));
      } catch (error) { results.textContent = error.message; }
      finally { search.disabled = false; }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const params = new URLSearchParams([...new FormData(form)]
        .map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
      if (params.has('currency')) params.set('currency', params.get('currency').toUpperCase());
      void load(params);
    });
    panel.append(element('summary', 'Fila de minutas e pareceres da filial'), form, results);
    return panel;
  }

  function postingScenario(countId) {
    const section = element('div');
    const result = element('div');
    result.setAttribute('aria-live', 'polite');
    const preview = button('Consultar prévia de partidas', async () => {
      preview.disabled = true;
      result.textContent = 'Consultando prévia…';
      try {
        const report = await api(`${path}/${encodeURIComponent(countId)}/posting-preview`);
        const { status, maxLineAmountMinor } = report.adjustment.postingReadiness.ledgerAmount;
        result.replaceChildren(element('p', `${report.period} · ${report.currency} · Prévia de partidas`));
        if (status === 'OUT_OF_RANGE') {
          result.append(element('p', `O valor de ${report.amountMinor} excede o limite de ${maxLineAmountMinor} unidades monetárias mínimas por partida do razão.`));
        }
        result.append(report.lines.length ? postingLinesTable(report.lines)
            : element('p', 'A base aprovada resulta em valor zero.'),
          button('Baixar prévia em JSON', () => downloadJson(element, report, 'previa-partidas-ajuste.json')));
      } catch (error) { result.textContent = error.message; }
      finally { preview.disabled = false; }
    });
    section.append(preview, result);
    return section;
  }

  function postingEvidence(countId) {
    const section = element('div');
    const result = element('div');
    result.setAttribute('aria-live', 'polite');
    const url = `${path}/${encodeURIComponent(countId)}/posting-evidence`;
    const names = { ...postingBlockers, DOCUMENTARY_BASIS_REQUIRED: 'Base documental aprovada pendente',
      VALUATION_RECONCILIATION_REQUIRED: 'Conferência da declaração pendente',
      ZERO_DOCUMENTED_AMOUNT: 'Base documental com valor zero',
      RECEIPT_SOURCE_UNCONFIRMED: 'Recebimento de origem sem confirmação atual', BASIS_WITHDRAWAL_PENDING: 'Retirada da base aguardando parecer',
      LEDGER_COST_SOURCE_REQUIRED: 'Base sem vínculo com recebimento e lançamento no razão',
      APPROVED_POSTING_DRAFT_REQUIRED: 'Minuta aguardando aprovação independente',
      APPROVED_POSTING_DRAFT_OUTDATED: 'A última minuta aprovada está desatualizada' };
    const inspect = button('Consultar prontidão documental do ajuste', async () => {
      inspect.disabled = true;
      result.textContent = 'Conferindo a documentação…';
      try {
        const report = await api(url);
        const states = { NOT_REQUIRED: 'Sem ajuste a preparar', DOCUMENTARY_READY: 'Documentação interna conferida',
          BLOCKED: 'Documentação interna com pendências' };
        const download = element('a', 'Baixar prontidão documental em JSON', 'secondary');
        download.href = `${url}?download=1`;
        result.replaceChildren(element('p', states[report.status]));
        if (report.blockers.length) {
          const list = element('ul');
          list.append(...report.blockers.map(code => element('li', names[code] ?? code)));
          result.append(list);
        }
        if (report.postingDraft) {
          result.append(element('p', `Minuta de partidas · ${report.postingDraft.period} · ${report.postingDraft.currency}`),
            postingLinesTable(report.postingDraft.lines));
        }
        result.append(download);
        if (report.status === 'DOCUMENTARY_READY' && actor.role === 'controller') {
          result.append(button('Registrar prontidão documental', () => openOperationalForm('Registrar evidência do ajuste',
            `${url}/records`, [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
            'O registro preserva a conferência interna que fundamenta a valoração oficial.')));
        }
      } catch (error) { result.textContent = error.message; }
      finally { inspect.disabled = false; }
    });
    const readinessOutput = element('div');
    readinessOutput.setAttribute('aria-live', 'polite');
    const readinessUrl = `${path}/${encodeURIComponent(countId)}/valuation-readiness`;
    const inspectValuation = button('Conferir evidências para integração da valoração', async () => {
      inspectValuation.disabled = true;
      readinessOutput.textContent = 'Conferindo origem e aprovação…';
      try {
        const selection = `${readinessUrl}?valuationAction=1`;
        const report = await api(selection);
        const states = { NOT_REQUIRED: 'Sem ajuste a valorar', BLOCKED: 'Evidências com pendências',
          EVIDENCE_COMPLETE: 'Evidências conferidas para integração' };
        readinessOutput.replaceChildren(element('p', states[report.status]));
        if (report.blockers.length) {
          const list = element('ul');
          list.append(...report.blockers.map(code => element('li', names[code] ?? code)));
          readinessOutput.append(list);
        }
        if (report.basis?.receiptSource) {
          readinessOutput.append(element('p', `Recebimento ${report.basis.receiptSource.receiptId} · ${report.basis.currency}`));
        }
        if (report.approval) readinessOutput.append(element('p', `Minuta aprovada em ${activityDate(report.approval.reviewedAt)}.`));
        if (report.officialValuation === 'PENDING') readinessOutput.append(element('p', 'Valoração oficial pendente.'));
        if (report.valuation) {
          const { postingDraft, recordedAt, recordedBy, reason, validity } = report.valuation;
          const label = validity === 'CURRENT' ? 'Evidências vigentes' : 'Evidências desatualizadas';
          readinessOutput.append(element('p',
            `Valoração oficial registrada em ${activityDate(recordedAt)} por ${recordedBy}. ${label}.`),
          element('p', `Valor absoluto em unidades mínimas de ${postingDraft.currency} · ${postingDraft.amountMinor}`),
          element('p', reason), postingLinesTable(postingDraft.lines));
        } else if (report.valuationAction.allowed) {
          readinessOutput.append(button('Registrar valoração oficial', () => openOperationalForm('Registrar valoração oficial',
            `${path}/${encodeURIComponent(countId)}/official-valuation`,
            [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
            'A valoração usa os valores da minuta aprovada. A gestão contábil realiza o lançamento em uma etapa posterior.',
            { evidenceId: report.approval.id })));
        } else if (report.status !== 'NOT_REQUIRED') {
          const valuationBlockers = {
            INVENTORY_OFFICIAL_VALUATION_ACCESS_DENIED: 'A controladoria registra a valoração oficial.',
            INVENTORY_OFFICIAL_VALUATION_NOT_READY: 'A última minuta aprovada precisa estar vigente.',
            INVENTORY_OFFICIAL_VALUATION_SEGREGATION: 'Outra pessoa da controladoria precisa registrar a valoração.',
          };
          const message = valuationBlockers[report.valuationAction.blocker];
          if (message) readinessOutput.append(element('p', message));
        }
        if (report.posting) {
          const { ledgerEntryId, period, postedAt, postedBy, reason, reversal } = report.posting;
          readinessOutput.append(element('p',
            `Lançamento ${ledgerEntryId} no razão de ${period}, registrado por ${postedBy} em ${activityDate(postedAt)}.`),
          element('p', reason));
          if (reversal) {
            readinessOutput.append(element('p',
              `Estorno ${reversal.ledgerEntryId} no razão de ${reversal.period}, registrado por ${reversal.reversedBy} em ${activityDate(reversal.reversedAt)}.`),
            element('p', reversal.reason));
          } else if (actor.role === 'controller' && actor.id !== postedBy) {
            readinessOutput.append(reversalPreview(countId, postingLinesTable),
              button('Estornar lançamento no razão', () => openOperationalForm('Estornar lançamento no razão',
              `${path}/${encodeURIComponent(countId)}/reverse-posting`, [
                { name: 'effectiveOn', label: 'Data contábil', options: { type: 'date' } },
                { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } },
              ], 'O estorno inverte a partida original e preserva o estoque físico.')));
          }
        } else if (report.valuation?.validity === 'CURRENT' && actor.role === 'accounting_manager'
          && actor.id !== report.valuation.recordedBy) {
          readinessOutput.append(button('Lançar ajuste no razão', () => openOperationalForm('Lançar ajuste no razão',
            `${path}/${encodeURIComponent(countId)}/post`,
            [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
            'O lançamento segue a competência do ajuste e as partidas da valoração oficial.',
            { evidenceId: report.valuation.evidenceId })));
        }
        const download = element('a', 'Baixar evidências para integração em JSON', 'secondary');
        download.href = `${selection}&download=1`;
        readinessOutput.append(download);
      } catch (error) { readinessOutput.textContent = error.message; }
      finally { inspectValuation.disabled = false; }
    });
    const history = element('details');
    const cycleUrl = `${path}/${encodeURIComponent(countId)}/accounting-cycle`;
    const cycleQuery = new URLSearchParams({ compareAmounts: '1' });
    const amountComparisonTable = rows => makeTable(['Moeda', 'Conta', 'Valor', 'Débito', 'Crédito', 'Saldo líquido'],
      rows.flatMap(row => [['Esperado', row.expected], ['Razão', row.posted], ['Diferença', row.difference]]
        .map(([label, amounts]) => [row.currency ?? '—', row.account, label, amounts.debitMinor, amounts.creditMinor, amounts.netMinor])));
    const cycleOutput = element('div');
    cycleOutput.setAttribute('aria-live', 'polite');
    const inspectCycle = button('Conferir ciclo contábil', async () => {
      inspectCycle.disabled = true;
      cycleOutput.textContent = 'Conferindo partidas do ajuste…';
      try {
        const report = await api(`${cycleUrl}?${cycleQuery}`);
        const statuses = { NOT_REQUIRED: 'Sem ajuste', AWAIT_VALUATION: 'Aguardando valoração', AWAIT_POSTING: 'Aguardando lançamento',
          POSTED: 'Lançado no razão', REVERSED: 'Estornado no razão', DIVERGENT: 'Divergência no razão' };
        const fields = { MISSING_ENTRY: 'Partida ausente', EXTRA_ENTRY: 'Partida sem evidência', sourceType: 'Tipo da origem',
          sourceReference: 'Referência da origem', reversalOf: 'Vínculo com o lançamento', occurredAt: 'Data contábil',
          period: 'Competência', currency: 'Moeda', lines: 'Partidas' };
        cycleOutput.replaceChildren(element('p', statuses[report.status]));
        for (const { expected, posted, differences, amountComparison } of report.trail) {
          const title = !expected ? 'Partida adicional' : expected.reversalOf ? 'Estorno' : 'Lançamento';
          cycleOutput.append(element('h5', title), element('p', differences.length
            ? differences.map(field => fields[field]).join(' · ') : 'Partida conferida.'));
          if (expected) cycleOutput.append(element('p', `${expected.actor} · ${activityDate(expected.recordedAt)} · ${expected.reason}`));
          if (posted) cycleOutput.append(element('p', `Razão ${posted.ledgerEntryId} · ${posted.period} · ${posted.currency}`),
            postingLinesTable(posted.lines));
          if (expected && differences.length) {
            cycleOutput.append(element('p', `Partida esperada · ${expected.period} · ${expected.currency}`), postingLinesTable(expected.lines));
          }
          if (differences.length && amountComparison.length) cycleOutput.append(amountComparisonTable(amountComparison));
        }
        if (report.amountComparison.length) cycleOutput.append(element('h5', 'Conferência do ciclo por conta em unidades mínimas'),
          amountComparisonTable(report.amountComparison));
        const download = element('a', 'Baixar ciclo contábil em JSON', 'secondary');
        download.href = `${cycleUrl}?${cycleQuery}&download=1`;
        cycleOutput.append(download);
      } catch (error) { cycleOutput.textContent = error.message; }
      finally { inspectCycle.disabled = false; }
    });
    const entries = element('div');
    entries.setAttribute('aria-live', 'polite');
    const comparisonNotice = element('p');
    comparisonNotice.setAttribute('aria-live', 'polite');
    const historicalComparison = element('div');
    historicalComparison.setAttribute('aria-live', 'polite');
    let baseline;
    let comparisonVersion = 0;
    const comparisonButtons = new Map();
    function accountChangesTable(changes, beforeLabel, afterLabel) {
      const amounts = line => line ? `${line.debitMinor} / ${line.creditMinor}` : '—';
      return makeTable(['Conta', beforeLabel, afterLabel, 'Variação (débito / crédito)'], changes.map(row => [
        row.account, amounts(row.from), amounts(row.to),
        row.debitDeltaMinor === null ? '—' : `${row.debitDeltaMinor} / ${row.creditDeltaMinor}`,
      ]));
    }
    function evidenceValue(value) {
      if (value === null) return '—';
      if (typeof value !== 'object') return String(value);
      const detail = element('details');
      detail.append(element('summary', value.id ? String(value.id) : 'Ver evidência'),
        element('pre', JSON.stringify(value, null, 2)));
      return detail;
    }
    function updateComparisonButtons() {
      for (const [id, control] of comparisonButtons) control.disabled = !baseline || baseline.id === id;
    }
    function compareHistoricalDraft(record) {
      const compare = button('Comparar com a referência', async () => {
        const version = ++comparisonVersion;
        const params = new URLSearchParams({ from: baseline.id, to: record.id });
        const endpoint = `${url}/records/comparison?${params}`;
        historicalComparison.textContent = 'Comparando minutas registradas…';
        try {
          const { from, to, changedFields, amountDeltaMinor, accountChanges } = await api(endpoint);
          if (version !== comparisonVersion) return;
          const download = element('a', 'Baixar comparação histórica em JSON', 'secondary');
          download.href = `${endpoint}&download=1`;
          const value = record => `${record.report.postingDraft.amountMinor} ${record.report.postingDraft.currency}`;
          const original = (record, label) => {
            const link = element('a', label);
            link.href = `${url}/records/${encodeURIComponent(record.id)}?download=1`;
            return link;
          };
          historicalComparison.replaceChildren(element('p', `Referência: ${activityDate(from.recordedAt)}. Comparada: ${activityDate(to.recordedAt)}.`),
            element('p', changedFields.length ? `Mudanças: ${changedFields.map(key => evidenceLabels[key] ?? key).join(', ')}.`
              : 'As duas minutas têm a mesma documentação.'),
            makeTable(['Referência em unidades mínimas', 'Comparada em unidades mínimas', 'Variação'],
              [[value(from), value(to), amountDeltaMinor ?? 'Moedas distintas']]));
          if (accountChanges.length) historicalComparison.append(accountChangesTable(accountChanges,
            'Referência (débito / crédito)', 'Comparada (débito / crédito)'));
          const evidence = record => [record.report.rule?.id ?? '—', record.report.basis?.id ?? '—',
            record.report.reconciliation?.id ?? '—'];
          historicalComparison.append(makeTable(['Registro', 'Regra', 'Base documental', 'Conferência de valoração'], [
            [original(from, 'Baixar registro de referência'), ...evidence(from)],
            [original(to, 'Baixar registro comparado'), ...evidence(to)],
          ]), download);
        } catch (error) { if (version === comparisonVersion) historicalComparison.textContent = error.message; }
      });
      comparisonButtons.set(record.id, compare);
      const controls = element('div');
      controls.append(button('Usar como referência', () => {
        baseline = record;
        comparisonVersion += 1;
        comparisonNotice.textContent = `Referência selecionada: minuta de ${activityDate(record.recordedAt)}.`;
        historicalComparison.replaceChildren();
        updateComparisonButtons();
      }), compare);
      return controls;
    }
    let loading = false;
    async function loadHistory(cursor) {
      if (loading) return;
      loading = true;
      try {
        const params = new URLSearchParams({ validity: '1' });
        if (cursor) params.set('cursor', cursor);
        const endpoint = `${url}/records`;
        const report = await api(`${endpoint}?${params}`);
        comparisonButtons.clear();
        const rows = report.records.map(record => {
          const recordEndpoint = `${url}/records/${encodeURIComponent(record.id)}`;
          const endpoint = `${recordEndpoint}/comparison?reviewReadiness=1`;
          const recordDownload = element('a', 'Baixar registro documental em JSON', 'secondary');
          recordDownload.href = `${recordEndpoint}?download=1`;
          const details = element('details');
          const output = element('div');
          output.setAttribute('aria-live', 'polite');
          details.append(element('summary', 'Comparar com a documentação vigente'), output);
          details.addEventListener('toggle', async () => {
            if (!details.open || details.dataset.loading) return;
            details.dataset.loading = '1';
            output.textContent = 'Comparando documentos…';
            try {
              const comparison = await api(endpoint);
              const download = element('a', 'Baixar comparação em JSON', 'secondary');
              download.href = `${endpoint}&download=1`;
              output.replaceChildren(element('p', comparison.status === 'CURRENT' ? 'A documentação permanece igual ao registro.'
                : `Mudanças detectadas em ${comparison.changedFields.map(key => evidenceLabels[key] ?? key).join(', ')}.`));
              const blocker = reviewBlockerLabels[comparison.reviewReadiness.approveBlockedBy];
              if (blocker) output.append(element('p', blocker));
              if (comparison.documentChanges.length) output.append(makeTable(['Evidência alterada', 'Registrada', 'Atual'],
                comparison.documentChanges.map(({ field, recorded, current }) =>
                  [evidenceLabels[field] ?? field, evidenceValue(recorded), evidenceValue(current)])));
              const { added, removed } = comparison.blockerChanges;
              if (added.length || removed.length) output.append(makeTable(['Novos bloqueios', 'Bloqueios resolvidos'],
                [[added.map(code => names[code] ?? code).join(', ') || '—', removed.map(code => names[code] ?? code).join(', ') || '—']]));
              const draft = comparison.draftComparison;
              if (draft.recordedAvailable && !draft.currentAvailable) output.append(element('p', 'Minuta atual indisponível.'));
              if (draft.recordedAvailable && draft.currentAvailable && comparison.changedFields.includes('postingDraft')) {
                const before = comparison.recorded.report.postingDraft;
                const current = comparison.current.postingDraft;
                output.append(makeTable(['Valor registrado em unidades mínimas', 'Valor atual em unidades mínimas', 'Variação'],
                  [[`${before.amountMinor} ${before.currency}`, `${current.amountMinor} ${current.currency}`,
                    draft.amountDeltaMinor ?? 'Moedas distintas']]));
              }
              if (draft.accountChanges.length) output.append(accountChangesTable(draft.accountChanges,
                'Registro (débito / crédito)', 'Atual (débito / crédito)'));
              output.append(download);
            } catch (error) { output.textContent = error.message; }
            finally { delete details.dataset.loading; }
          });
          return [activityDate(record.recordedAt), record.recordedBy, record.reason,
            record.validity === 'CURRENT' ? 'Vigente' : 'Desatualizado',
            record.hasPostingDraft ? 'Registrada' : 'Sem minuta registrada', reviewPanel(record, recordEndpoint), recordDownload, details,
            record.hasPostingDraft ? compareHistoricalDraft(record) : '—'];
        });
        updateComparisonButtons();
        const { current, outdated } = report.validitySummary;
        const download = element('a', 'Baixar página do histórico em JSON', 'secondary');
        download.href = `${endpoint}?${params}&download=1`;
        entries.replaceChildren(rows.length ? element('p', `Nesta página: ${current} vigente(s) e ${outdated} desatualizado(s).`)
          : element('p', 'Nenhum registro documental para este ajuste.'));
        if (rows.length) entries.append(makeTable(['Data', 'Responsável', 'Justificativa', 'Vigência', 'Minuta', 'Parecer', 'Registro',
          'Comparação atual', 'Comparação histórica'], rows));
        entries.append(download);
        if (cursor) entries.append(button('Primeira página', () => void loadHistory()));
        if (report.nextCursor) entries.append(button('Próxima página', () => void loadHistory(report.nextCursor)));
      } catch (error) { entries.textContent = error.message; }
      finally { loading = false; }
    }
    history.append(element('summary', 'Histórico de prontidão documental'), comparisonNotice, entries, historicalComparison);
    history.addEventListener('toggle', () => { if (history.open) void loadHistory(); });
    section.append(inspect, result, inspectValuation, readinessOutput, inspectCycle, cycleOutput, history);
    return section;
  }

  function loadFirstPage() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    return load(params);
  }

  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    next.hidden = true;
    output.textContent = 'Consultando ajustes…';
    try {
      const { from, to, timeZone, summary, workflow, valuationImpact, adjustments, nextCursor, countId,
        period: accountingPeriod } = await api(`${path}?${params}`);
      const dateRange = from && to ? `${from} a ${to}` : from ? `Desde ${from}` : to ? `Até ${to}` : '';
      const period = element('p', [countId && `Contagem ${countId}`, dateRange, timeZone,
        accountingPeriod && `Competência ${accountingPeriod}`].filter(Boolean).join(' · '));
      const rows = adjustments.map(row => {
        const details = element('details');
        const dossier = element('a', 'Baixar dossiê da contagem em JSON', 'secondary');
        dossier.href = `${path}/${encodeURIComponent(row.countId)}/export`;
        details.append(element('summary', `Contagem ${row.countId.slice(0, 8).toUpperCase()}`),
          element('p', `Decisão por ${row.approvedBy} · ${activityDate(row.approvedAt)} · ${row.reason}`), dossier, postingEvidence(row.countId));
        if (row.movements.length) details.append(makeTable(['Movimento', 'SKU', 'Data', 'Ajuste físico', 'Ajuste de reserva'],
          row.movements.map(move => [move.id, move.sku, activityDate(move.occurredAt), move.onHandDelta, move.reservedDelta])));
        if (BigInt(row.movementCount) > BigInt(row.movements.length)) details.append(element('p', `Exibindo ${row.movements.length} de ${row.movementCount} movimentos.`));
        const traceConfirmed = row.status === 'TRACE_CONFIRMED';
        if (traceConfirmed) details.append(valuationScenario(row.countId),
          renderCostSources(`${path}/${encodeURIComponent(row.countId)}`,
            { actor, api, element, field, button, makeTable, activityDate, openOperationalForm }));
        details.append(renderValuationBases(`${path}/${encodeURIComponent(row.countId)}/valuation-bases`,
          { actor, api, element, button, makeTable, activityDate, openOperationalForm, traceConfirmed }));
        const { period, periodStatus, blockers, rule, valuationBasis } = row.postingReadiness;
        if (rule) details.append(element('p', `Regra aprovada · Débito ${rule.debitAccount} · Crédito ${rule.creditAccount} · Revisão por ${rule.reviewedBy}`));
        if (valuationBasis) details.append(renderValuationReconciliations(`${path}/${encodeURIComponent(row.countId)}/valuation-reconciliations`,
          { actor, api, element, button, makeTable, activityDate, openOperationalForm }));
        if (row.status === 'TRACE_CONFIRMED' && rule && valuationBasis && periodStatus === 'OPEN') {
          details.append(postingScenario(row.countId));
        }
        const posting = blockers.length ? [period, ...blockers.map(code => postingBlockers[code] ?? code)].filter(Boolean).join(' · ')
          : 'Sem lançamento a preparar';
        return [row.sku, row.approvedOn, row.expectedQuantity, row.countedQuantity, row.expectedDelta,
          statuses[row.status], valuation[row.valuationStatus], posting, steps[row.reviewStep], details];
      });
      const overview = makeTable(['Contagens no recorte', 'Movimento conferido', 'Sem diferença', 'Movimento ausente', 'Movimento divergente'],
        [[summary.total, summary.traceConfirmed, summary.zeroDifference, summary.missingMovement, summary.divergent]]);
      output.replaceChildren(period, overview);
      if (valuationImpact.length) {
        output.append(element('h3', 'Impacto documental dos movimentos conferidos'),
          makeTable(['Competência', 'Moeda', 'Ajustes', 'Bases aprovadas', 'Declarações conciliadas',
            'Faltas em unidades mínimas', 'Sobras em unidades mínimas', 'Impacto líquido em unidades mínimas'],
          valuationImpact.map(row => [row.period ?? 'Sem competência', row.currency ?? 'Sem base aprovada', row.adjustmentCount,
            row.documentedCount, row.reconciledCount, row.currency ? row.shortageMinor : '—',
            row.currency ? row.surplusMinor : '—', row.currency ? row.netMinor : '—'])));
      }
      if (workflow.length) {
        const counts = new Map(workflow.map(row => [row.reviewStep, row.count]));
        output.append(makeTable(['Próxima etapa', 'Contagens antes do filtro de etapa', 'Ação'], Object.entries(steps)
          .filter(([key]) => counts.has(key)).map(([key, label]) => [label, counts.get(key), button('Consultar etapa', () => {
            form.elements.namedItem('reviewStep').value = key;
            const selection = new URLSearchParams(params);
            selection.delete('cursor');
            selection.set('reviewStep', key);
            void load(selection);
          })])));
      }
      output.append(rows.length ? makeTable(['SKU', 'Data', 'Saldo esperado', 'Contado', 'Diferença', 'Rastreio', 'Valoração', 'Contabilização', 'Próxima etapa', 'Evidências'], rows)
        : element('p', 'Nenhuma contagem aprovada no recorte.'));
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (countId) params.set('countId', countId);
      const download = element('a', 'Baixar ajustes em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      download.download = 'ajustes-inventario.json';
      output.append(download);
      current = params;
      cursor = nextCursor;
      next.hidden = !cursor;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = next.disabled = false; }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void loadFirstPage(); });
  section.append(element('h3', 'Conferência de ajustes de inventário'), postingDraftQueue(), form, output, next);
  void loadFirstPage();
  return section;
}

function renderValuationReconciliations(path, {
  actor, api, element, button, makeTable, activityDate, openOperationalForm, allowCreate = true, asOf,
}) {
  const details = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const fields = { MOVEMENT: 'Movimento', CURRENCY: 'Moeda', QUANTITY: 'Quantidade', AMOUNT: 'Valor' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loading = false;
  let loaded = false;
  const cutoffParams = new URLSearchParams(asOf ? { asOf } : {});
  const cutoffQuery = asOf ? `?${cutoffParams}` : '';
  details.append(element('summary', 'Conferências de referência de valoração'), output);
  details.addEventListener('toggle', async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando referências de valoração…';
    try {
      const { reconciliations, truncated, timeZone } = await api(`${path}${cutoffQuery}`);
      const canDeclare = !asOf && allowCreate && actor.role === 'accounting_manager'
        && !reconciliations.some(record => ['PENDING', 'APPROVED'].includes(record.status));
      const declarationFields = [
        { name: 'valuationReference', label: 'Referência da valoração', options: { maxLength: 160 } },
        { name: 'movementId', label: 'Identificador do movimento' },
        { name: 'currency', label: 'Moeda', options: { maxLength: 3 } },
        { name: 'quantityDelta', label: 'Variação de quantidade com sinal' },
        { name: 'valueDeltaMinor', label: 'Variação em unidades monetárias mínimas com sinal' }, reason,
      ];
      const rows = reconciliations.map(record => {
        const controls = element('div', undefined, 'filter');
        const dossier = element('a', 'Baixar dossiê em JSON', 'secondary');
        dossier.href = `${path}/${encodeURIComponent(record.id)}/export${cutoffQuery}`;
        controls.append(dossier);
        for (const [id, label] of [[record.supersedesId, 'Baixar declaração anterior'], [record.supersededById, 'Baixar reapresentação']]) {
          if (!id) continue;
          const link = element('a', label, 'secondary');
          link.href = `${path}/${encodeURIComponent(id)}/export${cutoffQuery}`;
          controls.append(link);
        }
        if (canDeclare && record.status === 'REJECTED' && !record.supersededById) {
          controls.append(button('Reapresentar declaração', () => openOperationalForm('Reapresentar declaração de valoração',
            path, declarationFields, `Declaração rejeitada: ${record.valuationReference}.`, { supersedesId: record.id })));
        }
        if (!asOf && actor.role === 'controller' && record.status === 'PENDING' && record.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
            if (decision === 'approve' && record.mismatches.length) continue;
            controls.append(button(label, () => openOperationalForm(`${label} conferência da valoração`,
              `${path}/${encodeURIComponent(record.id)}/review`, [reason], '', { decision })));
          }
        }
        return [record.valuationReference, record.movementId, `${record.quantityDelta}`, `${record.valueDeltaMinor} ${record.currency}`,
          statuses[record.status], record.mismatches.map(code => fields[code] ?? code).join(' · ') || '—',
          `${record.createdBy} · ${activityDate(record.createdAt)} · ${record.reason}`,
          record.reviewedBy ? `${record.reviewedBy} · ${activityDate(record.reviewedAt)} · ${record.reviewReason}` : '—', controls];
      });
      output.replaceChildren();
      if (asOf) output.append(element('p', `Histórico até ${asOf} · ${timeZone}`));
      const downloadParams = new URLSearchParams(cutoffParams);
      downloadParams.set('download', '1');
      const download = element('a', 'Baixar conferências da contagem em JSON', 'secondary');
      download.href = `${path}?${downloadParams}`;
      output.append(download);
      if (canDeclare && !reconciliations.length) {
        output.append(button('Declarar referência de valoração', () =>
          openOperationalForm('Declarar referência de valoração', path, declarationFields)));
      }
      output.append(rows.length ? makeTable(['Referência', 'Movimento', 'Variação', 'Valor em unidades mínimas', 'Situação', 'Divergências',
        'Declaração', 'Revisão', 'Ações'], rows) : element('p', 'Nenhuma referência declarada.'));
      if (truncated) output.append(element('p', 'Exibindo as conferências mais recentes.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}

export function renderInventoryValuationReconciliationQueue(context) {
  const { api, element, field, button, makeTable, activityDate, accountingMoney } = context;
  const base = '/api/stock/inventory-adjustments';
  const path = `${base}/valuation-reconciliations`;
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const fields = { MOVEMENT: 'Movimento', CURRENCY: 'Moeda', QUANTITY: 'Quantidade', AMOUNT: 'Valor' };
  const traceLabels = { TRACE_CONFIRMED: 'Movimento conferido', DIVERGENT: 'Movimento divergente',
    MISSING_MOVEMENT: 'Movimento ausente', ZERO_DIFFERENCE: 'Sem diferença' };
  const reviewBands = [
    ['DAYS_0_TO_2', 'Até 2 dias', 'days0To2'],
    ['DAYS_3_TO_7', 'De 3 a 7 dias', 'days3To7'],
    ['DAYS_8_OR_MORE', '8 dias ou mais', 'days8OrMore'],
    ['CREATED_AFTER', 'Criadas após a data de referência', 'createdAfter'],
  ];
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const status = element('p');
  status.setAttribute('role', 'status');
  const output = element('div');
  const submit = element('button', 'Consultar conferências', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true, value: 'PENDING' }),
    field('sku', 'SKU', { maxLength: 120, optional: true }),
    field('reference', 'Trecho da referência da valoração', { maxLength: 160, optional: true }),
    field('createdFrom', 'Criada a partir de', { type: 'date', optional: true }),
    field('createdTo', 'Criada até', { type: 'date', optional: true }),
    field('reviewedFrom', 'Parecer a partir de', { type: 'date', optional: true }),
    field('reviewedTo', 'Parecer até', { type: 'date', optional: true }),
    field('asOf', 'Situação ao fim de', { type: 'date', optional: true }),
    field('reviewAsOf', 'Data de referência para dias em revisão', { type: 'date', optional: true }),
    field('reviewAgeBand', 'Faixa de tempo em revisão', { choices: [['', 'Todas'], ...reviewBands.map(([band, label]) => [band, label])], optional: true }),
    field('currency', 'Moeda da base documental', { maxLength: 3, optional: true }),
    field('minVarianceMinor', 'Diferença absoluta mínima em unidades monetárias mínimas', { maxLength: 43, inputMode: 'numeric', optional: true }),
    field('maxVarianceMinor', 'Diferença absoluta máxima em unidades monetárias mínimas', { maxLength: 43, inputMode: 'numeric', optional: true }),
    field('direction', 'Diferença física', { choices: [['', 'Todas'], ['SHORTAGE', 'Falta'], ['SURPLUS', 'Sobra']], optional: true }),
    field('comparison', 'Comparação com a base documental', { choices: [['', 'Todas'], ['MATCHED', 'Sem divergências'],
      ['MISMATCHED', 'Com divergências']], optional: true }),
    field('mismatch', 'Tipo de divergência', { choices: [['', 'Todos'], ...Object.entries(fields)], optional: true }),
    field('trace', 'Rastreio atual da declaração', { choices: [['', 'Todos'], ['CONFIRMED', 'Movimento confirmado'],
      ['UNCONFIRMED', 'Movimento não confirmado']], optional: true }), submit);
  let current;
  let cursor;
  let loaded = false;
  const next = button('Próxima página', () => {
    const params = new URLSearchParams(current);
    params.set('cursor', cursor);
    void load(params);
  });
  next.hidden = true;
  function selectReviewBand(band) {
    const params = new URLSearchParams(current);
    params.delete('cursor');
    const select = form.elements.namedItem('reviewAgeBand');
    select.value = band;
    select.focus();
    if (band) params.set('reviewAgeBand', band);
    else params.delete('reviewAgeBand');
    void load(params);
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = next.disabled = true;
    status.textContent = 'Consultando conferências…';
    try {
      const report = await api(`${path}?${params}`);
      const pending = report.pendingAging;
      const { asOf } = report.filters;
      if (pending?.asOf) params.set('reviewAsOf', pending.asOf);
      const rows = report.reconciliations.map(row => {
        const countPath = `${base}/${encodeURIComponent(row.countId)}/valuation-reconciliations`;
        const dossier = element('a', 'Baixar dossiê em JSON', 'secondary');
        dossier.href = `${countPath}/${encodeURIComponent(row.id)}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ''}`;
        const controls = element('div');
        controls.append(dossier);
        controls.append(renderValuationReconciliations(countPath, { ...context, allowCreate: false, asOf }));
        const comparison = element('details');
        const { declared, documented } = row;
        comparison.append(element('summary', row.mismatches.map(code => fields[code] ?? code).join(' · ') || 'Sem divergências'),
          makeTable(['Campo', 'Declarado', 'Base documental'], [
            ['Movimento', declared.movementId, documented.movementId],
            ['Moeda', declared.currency, documented.currency],
            ['Quantidade', declared.quantityDelta, documented.quantityDelta],
            ['Valor', accountingMoney(declared.valueDeltaMinor, declared.currency),
              accountingMoney(documented.valueDeltaMinor, documented.currency)],
          ]));
        comparison.append(element('p', row.amountVarianceMinor === null ? 'Diferença monetária indisponível para moedas distintas.'
          : `O valor declarado menos a base documental resulta em ${accountingMoney(row.amountVarianceMinor, documented.currency)}.`));
        const trace = row.currentTrace.status === 'TRACE_CONFIRMED' && !row.currentTrace.movementConfirmed
          ? 'Movimento declarado difere do atual' : traceLabels[row.currentTrace.status];
        return [
          row.sku, row.valuationReference, statuses[row.status], comparison,
          trace, `${row.createdBy} · ${activityDate(row.createdAt)}`, row.reviewAgeDays ?? '—',
          row.reviewedAt ? activityDate(row.reviewedAt) : '—', controls,
        ];
      });
      const download = element('a', 'Baixar página em JSON', 'secondary');
      download.href = `${path}/export?${params}`;
      const { total, matched, mismatched, traceConfirmed, traceUnconfirmed, byMismatch } = report.summary;
      const summary = makeTable(['Total no recorte', 'Sem divergências documentais', 'Com divergências documentais',
        'Movimento confirmado', 'Movimento não confirmado'], [[total, matched, mismatched, traceConfirmed, traceUnconfirmed]]);
      const breakdown = makeTable(['Campo divergente', 'Conferências no recorte'],
        Object.entries(fields).map(([code, label]) => [label, byMismatch[code]]));
      output.replaceChildren(summary, breakdown, element('p', 'Uma conferência pode ter divergências em vários campos.'));
      if (report.timeZone) output.prepend(element('p', `Filtros de data no fuso da filial (${report.timeZone}).`));
      if (asOf) output.prepend(element('p', `Declarações e pareceres até o fim de ${asOf}. O rastreio físico mostra a situação atual.`));
      const hasReviewDates = report.filters.reviewedFrom || report.filters.reviewedTo;
      if (pending?.asOf && !hasReviewDates && (!report.filters.status || report.filters.status === 'PENDING')) {
        output.append(element('h4', 'Tempo em revisão das pendências no recorte'),
          element('p', `Dias corridos até ${pending.asOf} no fuso ${pending.timeZone}. Os totais do quadro incluem todas as faixas.`),
          makeTable(['Faixa', 'Pendências', 'Consulta'], reviewBands.map(([band, label, key]) => [
            label, pending[key], report.filters.reviewAgeBand === band ? 'Faixa selecionada'
              : button(`Ver pendências — ${label}`, () => selectReviewBand(band)),
          ])));
        if (report.filters.reviewAgeBand) output.append(button('Consultar todas as faixas', () => selectReviewBand('')));
      }
      if (report.totalsByCurrency.length) output.append(
        element('h4', 'Valores documentais por moeda'),
        makeTable(['Moeda', 'Conferências', 'Bases distintas', 'Valor das faltas', 'Valor das sobras'],
          report.totalsByCurrency.map(row => [row.currency, row.reconciliationCount, row.basisCount,
            accountingMoney(row.shortageMinor, row.currency), accountingMoney(row.surplusMinor, row.currency)])));
      if (report.varianceByCurrency.length) output.append(
        element('h4', 'Diferença entre os valores declarados e as bases documentais'),
        makeTable(['Moeda da base', 'Declarações na mesma moeda', 'Declarações em outra moeda',
          'Acima da base', 'Abaixo da base', 'Diferença líquida'],
        report.varianceByCurrency.map(row => [row.currency, row.sameCurrencyCount, row.differentCurrencyCount,
          accountingMoney(row.aboveDocumentedMinor, row.currency), accountingMoney(row.belowDocumentedMinor, row.currency),
          accountingMoney(row.netMinor, row.currency)])));
      output.append(
        rows.length ? makeTable(['SKU', 'Referência', 'Situação', 'Divergências documentais', 'Rastreio atual', 'Declaração',
          'Dias em revisão', 'Data de revisão', 'Conferências'], rows)
        : element('p', 'Nenhuma conferência no recorte.'), download);
      status.textContent = `${rows.length} conferência(s) nesta página.`;
      current = params;
      cursor = report.nextCursor;
      next.hidden = !cursor;
      loaded = true;
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = next.disabled = false; }
  }
  function loadFirstPage() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    void load(params);
  }
  form.addEventListener('submit', event => { event.preventDefault(); loadFirstPage(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) loadFirstPage(); });
  details.append(element('summary', 'Fila de conferências de valoração da filial'), form, status, output, next);
  return details;
}

function renderCostSources(adjustmentPath, { actor, api, element, field, button, makeTable, activityDate, openOperationalForm }) {
  const path = `${adjustmentPath}/cost-sources`;
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar recebimentos', 'secondary');
  submit.type = 'submit';
  form.append(field('purchaseId', 'Identificador do pedido de compra', { optional: true, maxLength: 36 }),
    field('receiptId', 'Identificador do recebimento', { optional: true, maxLength: 120 }),
    field('receivedFrom', 'Data inicial do recebimento (UTC)', { optional: true, type: 'date' }),
    field('receivedTo', 'Data final do recebimento (UTC)', { optional: true, type: 'date' }),
    field('currency', 'Moeda (ex.: BRL)', { optional: true, maxLength: 3 }),
    field('includeReversed', 'Origens de custo', { optional: true, choices: [['', 'Recebimentos vigentes'], ['1', 'Incluir origens estornadas']] }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { INCOMPLETE_RECEIPT: 'Evidência incompleta', MISSING_LEDGER: 'Lançamento ausente',
    LEDGER_MISMATCH: 'Divergência no razão', CONFIRMED_REFERENCE: 'Referência conferida',
    REVERSED_REFERENCE: 'Recebimento ou lançamento estornado' };
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando referências de compra…';
    try {
      const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
      if (params.has('currency')) params.set('currency', params.get('currency').toUpperCase());
      const report = await api(`${path}?${params}`);
      const download = element('a', 'Baixar referências em JSON', 'secondary');
      params.set('download', '1');
      download.href = `${path}?${params}`;
      output.replaceChildren(report.references.length ? makeTable(
        ['Pedido', 'Recebimento', 'Data', 'Moeda', 'Preço unitário em unidades mínimas', 'Impacto indicativo em unidades mínimas', 'Conferência', 'Ações'],
        report.references.map(row => [row.purchaseId, row.receiptId, activityDate(row.occurredAt), row.currency ?? '—',
          row.unitPriceMinor ?? '—', row.indicativeValueMinor ?? '—', labels[row.status],
          actor.role === 'accounting_manager' && row.status === 'CONFIRMED_REFERENCE' ? button('Propor como base documental', () =>
            openOperationalForm('Propor base a partir do recebimento', `${adjustmentPath}/valuation-bases`,
              [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }],
              'A controladoria revisa a referência documental antes de aprová-la.',
              { receiptSource: { purchaseId: row.purchaseId, receiptId: row.receiptId } })) : '—']))
        : element('p', 'Nenhum recebimento no recorte do SKU até a aprovação da contagem.'), download);
      if (report.truncated) output.append(element('p', 'Exibindo os 50 recebimentos mais recentes. Refine os filtros para encontrar outros recebimentos.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  details.append(element('summary', 'Referências de custo por recebimento'), form, output);
  return details;
}

function renderValuationBases(path, { actor, api, element, button, makeTable, activityDate, openOperationalForm, traceConfirmed }) {
  const details = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada', WITHDRAWN: 'Retirada' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;
  details.append(element('summary', 'Bases documentais de custo'), output);
  details.addEventListener('toggle', async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando bases documentais…';
    try {
      const { bases, truncated } = await api(path);
      const rows = bases.map(basis => {
        const controls = element('div', undefined, 'filter');
        const dossier = element('a', 'Baixar dossiê da base em JSON', 'secondary');
        dossier.href = `${path}/${encodeURIComponent(basis.id)}/export`;
        controls.append(dossier);
        if (actor.role === 'controller' && basis.status === 'PENDING' && basis.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
            if (decision === 'approve' && !traceConfirmed) continue;
            controls.append(button(label,
              () => openOperationalForm(`${label} base de custo`, `${path}/${encodeURIComponent(basis.id)}/review`, [reason], '', { decision })));
          }
        }
        const evidence = element('div', basis.evidenceReference);
        if (basis.receiptSource) evidence.append(element('p', `Pedido ${basis.receiptSource.purchaseId} · Razão ${basis.receiptSource.entryId}`));
        if (basis.receiptSourceStatus) {
          const sourceStatuses = { CONFIRMED_REFERENCE: 'Recebimento vigente e conferido', REVERSED_REFERENCE: 'Recebimento ou razão estornado',
            MISSING_RECEIPT: 'Recebimento vinculado indisponível', INCOMPLETE_RECEIPT: 'Evidência do recebimento incompleta',
            MISSING_LEDGER: 'Lançamento ausente', LEDGER_MISMATCH: 'Divergência com o razão', CHANGED_REFERENCE: 'Referência diferente da aprovada' };
          evidence.append(element('p', sourceStatuses[basis.receiptSourceStatus]));
        }
        const withdrawal = basis.latestWithdrawal;
        const withdrawalPath = `${path}/${encodeURIComponent(basis.id)}/withdrawals`;
        if (withdrawal) evidence.append(element('p', `Retirada documental · ${statuses[withdrawal.status]} · ${withdrawal.reason}`));
        if (actor.role === 'accounting_manager' && basis.status === 'APPROVED' && basis.receiptSourceStatus
          && basis.receiptSourceStatus !== 'CONFIRMED_REFERENCE' && withdrawal?.status !== 'PENDING') {
          controls.append(button('Solicitar retirada', () => openOperationalForm('Solicitar retirada da base', withdrawalPath, [reason],
            'A controladoria reconfirma a perda de validade da origem antes de liberar uma nova proposta.')));
        }
        if (actor.role === 'controller' && withdrawal?.status === 'PENDING' && withdrawal.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar retirada'], ['reject', 'Rejeitar retirada']]) {
            controls.append(button(label, () => openOperationalForm(label,
              `${withdrawalPath}/${encodeURIComponent(withdrawal.id)}/review`, [reason], '', { decision })));
          }
        }
        return [evidence, `${basis.unitCostMinor} ${basis.currency}`, basis.valueDeltaMinor, statuses[basis.status],
          `${basis.createdBy} · ${activityDate(basis.createdAt)} · ${basis.reason}`,
          basis.reviewedBy ? `${basis.reviewedBy} · ${activityDate(basis.reviewedAt)} · ${basis.reviewReason}` : '—', controls];
      });
      output.replaceChildren();
      if (traceConfirmed && actor.role === 'accounting_manager' && !bases.some(basis => basis.status === 'PENDING' || basis.status === 'APPROVED')) {
        output.append(button('Propor base documental', () => openOperationalForm('Propor base de custo do ajuste', path, [
          { name: 'currency', label: 'Moeda', options: { maxLength: 3 } },
          { name: 'unitCostMinor', label: 'Custo unitário em unidades monetárias mínimas', options: { maxLength: 26 } },
          { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } }, reason,
        ])));
      }
      output.append(rows.length ? makeTable(['Evidência', 'Custo unitário em unidades mínimas', 'Impacto em unidades mínimas',
        'Situação', 'Proposta', 'Revisão', 'Ações'], rows) : element('p', 'Nenhuma base documental registrada.'));
      if (truncated) output.append(element('p', 'Exibindo as bases mais recentes.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}

export function renderInventoryAdjustmentPostingRules({ actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/stock/inventory-adjustment-rules';
  const directions = { SURPLUS: 'Sobra', SHORTAGE: 'Falta' };
  const statuses = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  const details = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar regras', 'secondary');
  submit.type = 'submit';
  form.append(field('direction', 'Direção', { choices: [['', 'Todas'], ...Object.entries(directions)], optional: true }),
    field('status', 'Situação', { choices: [['', 'Todas'], ...Object.entries(statuses)], optional: true }), submit);
  if (actor.role === 'accounting_manager') form.append(button('Propor regra', () => openOperationalForm('Propor regra de ajuste', path, [
    { name: 'direction', label: 'Direção', options: { choices: Object.entries(directions) } },
    { name: 'debitAccount', label: 'Código da conta de débito' },
    { name: 'creditAccount', label: 'Código da conta de crédito' }, reason,
  ], 'Sobra: débito em ativo e crédito em receita. Falta: débito em despesa e crédito em ativo.')));
  let loaded = false;
  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando regras…';
    try {
      const query = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
      const { rules, truncated } = await api(`${path}?${query}`);
      const rows = rules.map(rule => {
        const controls = element('div', undefined, 'filter');
        if (actor.role === 'controller' && rule.status === 'PENDING' && actor.id !== rule.createdBy) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) controls.append(button(label,
            () => openOperationalForm(`${label} regra de ajuste`, `${path}/${encodeURIComponent(rule.id)}/review`, [reason], '', { decision })));
        }
        return [directions[rule.direction], rule.debitAccount, rule.creditAccount, statuses[rule.status],
          `${rule.createdBy} · ${activityDate(rule.createdAt)} · ${rule.reason}`,
          rule.reviewedBy ? `${rule.reviewedBy} · ${activityDate(rule.reviewedAt)} · ${rule.reviewReason}` : '—', controls];
      });
      output.replaceChildren(rows.length ? makeTable(['Direção', 'Débito', 'Crédito', 'Situação', 'Proposta', 'Revisão', 'Ações'], rows)
        : element('p', 'Nenhuma regra neste recorte.'));
      if (truncated) output.append(element('p', 'Há mais regras no recorte. Refine os filtros.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
  details.append(element('summary', 'Regras contábeis para ajustes de inventário'), form, output);
  return details;
}
