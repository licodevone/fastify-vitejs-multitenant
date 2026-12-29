import { renderBranchPilotAcceptances, renderCutoverEvidenceBundle, renderPilotAcceptanceReadiness, renderWaveClosureReadiness } from './rollout-evidence-bundle.js';
import { renderEvidenceAttestations } from './rollout-evidence-attestations.js';
import { renderEvidenceAttestationWorklist } from './rollout-attestation-worklist.js';

export function renderEcdPreflight(container, { actor, api, element, field, makeTable, accountingMoney, initialMonth }) {
  const endpoint = '/api/sped/ecd/preflight';
  const title = element('h2', 'Pré-conferência contábil');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar período', 'secondary');
  submit.type = 'submit';
  const issueLabels = { NO_LINES: 'Sem partidas', INSUFFICIENT_LINES: 'Partidas insuficientes',
    UNBALANCED: 'Débito e crédito divergentes', ZERO_TOTAL: 'Total nulo' };
  form.append(field('period', 'Período', { type: 'month', value: initialMonth }),
    field('issue', 'Pendência de integridade', { optional: true, choices: [['', 'Todas'], ...Object.entries(issueLabels)] }),
    field('currency', 'Moeda da pendência', { optional: true, maxLength: 3 }),
    field('entryId', 'ID do lançamento com pendência', { optional: true, maxLength: 19, inputMode: 'numeric' }), submit);
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  container.replaceChildren(title, element('p', 'O pacote interno ajuda a revisar os movimentos do razão. A transmissão da ECD exige um arquivo oficial e a validação no programa da Receita Federal.'), form, result);
  function filters() {
    const params = new URLSearchParams({ limit: '100' });
    for (const [key, value] of new FormData(form)) {
      const selected = value.trim();
      if (selected) params.set(key, key === 'currency' ? selected.toUpperCase() : selected);
    }
    return params;
  }
  async function load(params = filters(), focusIntegrity = false) {
    if (submit.disabled) return;
    const url = `${endpoint}?${params}`;
    submit.disabled = true;
    result.textContent = 'Consultando razão e reconciliação…';
    try {
      const { report } = await api(url);
      const link = element('a', 'Baixar pacote interno JSON');
      link.href = `${url}&download=1`;
      const names = { OPEN: 'Aberto', CLOSED: 'Fechado', UNREGISTERED: 'Sem registro' };
      result.replaceChildren(element('h3', `${report.branch.name} · ${report.period}`),
        element('p', `Período ${names[report.periodStatus]?.toLowerCase() ?? report.periodStatus}. ${report.status === 'BLOCKED' ? 'Há pendências na conferência.' : 'Movimentos disponíveis para revisão interna.'}`),
        link, makeTable(['Verificação', 'Resultado'], report.checks.map(check => [check.message, check.status === 'PASS' ? 'Conferida' : 'Requer atenção'])));
      if (report.currencyTotals.length) result.append(makeTable(['Moeda', 'Débito', 'Crédito', 'Movimento líquido'], report.currencyTotals.map(row => [row.currency,
        ...[row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, row.currency)),
      ])));
      const integrity = report.ledgerIntegrity;
      const integrityTitle = element('h3', 'Integridade dos lançamentos');
      result.append(integrityTitle,
        element('p', `${integrity.issueCount} de ${integrity.entryCount} lançamentos requerem conferência.`));
      if (integrity.issueSummary.length) result.append(makeTable(['Moeda', 'Pendência', 'Lançamentos no período'],
        integrity.issueSummary.map(row => [row.currency, issueLabels[row.issue], row.count])));
      result.append(element('p', `${integrity.filteredIssueCount} lançamentos no recorte de integridade.`));
      if (integrity.issues.length) result.append(makeTable(['Lançamento', 'Origem', 'Moeda', 'Partidas', 'Débito', 'Crédito', 'Pendência'],
        integrity.issues.map(row => [row.entryId, row.module, row.currency, row.lineCount,
          accountingMoney(row.debitMinor, row.currency), accountingMoney(row.creditMinor, row.currency), issueLabels[row.issue]])));
      const navigation = element('div', undefined, 'filter');
      const addPage = (label, cursor) => {
        const button = element('button', label, 'secondary');
        button.type = 'button';
        button.addEventListener('click', () => {
          const next = new URLSearchParams(params);
          if (cursor) next.set('cursor', cursor);
          else next.delete('cursor');
          void load(next, true);
        });
        navigation.append(button);
      };
      if (params.has('cursor')) addPage('Primeira página de pendências');
      if (integrity.nextCursor) addPage('Próxima página de pendências', integrity.nextCursor);
      if (navigation.childElementCount) result.append(navigation);
      if (focusIntegrity) {
        integrityTitle.tabIndex = -1;
        integrityTitle.focus();
      }
      const balances = report.openingBalances.balances;
      result.append(element('h3', 'Saldos internos por conta'), balances.length
        ? makeTable(['Conta', 'Moeda', 'Saldo anterior', 'Abertura do mês', 'Saldo inicial', 'Movimento líquido', 'Saldo final'],
          balances.map(row => [row.account, row.currency, ...[row.previousMinor, row.openingAdjustmentMinor, row.openingMinor,
            row.movementMinor, row.closingMinor].map(value => accountingMoney(value, row.currency))]))
        : element('p', 'Sem lançamentos acumulados para esta filial e período.'));
      const continuity = report.balanceContinuity;
      const continuityMessage = {
        MATCHED: `${continuity.comparedCount} saldos por conta e moeda conferiram com o fechamento de ${continuity.previousPeriod}.`,
        DIVERGENT: `${continuity.differenceCount} de ${continuity.comparedCount} saldos por conta e moeda divergem do fechamento de ${continuity.previousPeriod}.`,
        NO_DATA: 'Sem saldos acumulados para comparar entre as competências.',
        FIRST_SUPPORTED_PERIOD: 'A conferência começa na primeira competência que permite consultar o mês anterior.',
      };
      result.append(element('h3', 'Continuidade dos saldos internos'), element('p', continuityMessage[continuity.status]));
      if (continuity.differences.length) result.append(makeTable(['Conta', 'Moeda', 'Fechamento anterior', 'Saldo anterior do mês atual', 'Diferença'],
        continuity.differences.map(row => [row.account, row.currency,
          ...[row.previousClosingMinor, row.currentPreviousMinor, row.differenceMinor].map(value => accountingMoney(value, row.currency))])));
      if (continuity.truncated) result.append(element('p', 'Exibindo as primeiras 100 diferenças.'));
      const missing = element('ul');
      for (const item of report.missingOfficialData) missing.append(element('li', item.description));
      result.append(element('h3', 'Informações ainda necessárias para a escrituração'), missing);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  if (actor.role === 'accounting_manager') container.append(renderCompanyEcdPreflight({ api, element, field, makeTable, accountingMoney, initialMonth }));
  void load();
}

function renderCompanyEcdPreflight({ api, element, field, makeTable, accountingMoney, initialMonth }) {
  const path = '/api/sped/ecd/company-preflight';
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Conferir filiais', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência da empresa', { type: 'month', value: initialMonth }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const states = { OPEN: 'Aberta', CLOSED: 'Fechada', UNREGISTERED: 'Sem registro' };
  const labels = { ENTRY_TOTALS: 'Integridade das partidas', SOURCE_RECONCILIATION: 'Conciliação das origens',
    BALANCE_CONTINUITY: 'Continuidade dos saldos' };
  const continuityStates = { MATCHED: 'Conferida', DIVERGENT: 'Divergente', NO_DATA: 'Sem saldos',
    FIRST_SUPPORTED_PERIOD: 'Sem competência anterior no sistema' };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams(new FormData(form));
    params.set('continuity', '1');
    submit.disabled = true;
    output.textContent = 'Conferindo a escrituração interna das filiais…';
    try {
      const { report } = await api(`${path}?${params}`);
      const download = element('a', 'Baixar conferência da empresa em JSON', 'secondary');
      download.href = `${path}?${params}&download=1`;
      output.replaceChildren(element('h3', `${report.company.name} · ${report.period}`),
        element('p', `Competência ${states[report.periodStatus].toLowerCase()}. ${report.status === 'BLOCKED'
          ? 'Há pendências na conferência interna.' : 'Conferência interna disponível.'}`),
        makeTable(['Filial', 'Movimentos', 'Lançamentos', 'Lançamentos com pendência', 'Conciliação', 'Pendências'], report.branches.map(branch =>
          [branch.name, branch.movement === 'NO_MOVEMENTS' ? 'Sem movimentos' : 'Registrados', branch.entryCount, branch.issueCount,
            branch.reconciliationBalanced ? 'Conferida' : 'Divergente', branch.blockers.map(code => labels[code]).join(', ') || '—'])));
      if (report.currencyTotals.length) output.append(makeTable(['Moeda', 'Débito', 'Crédito', 'Movimento líquido'], report.currencyTotals.map(row =>
        [row.currency, ...[row.debitMinor, row.creditMinor, row.netMinor].map(value => accountingMoney(value, row.currency))])));
      const continuity = element('details');
      continuity.append(element('summary', 'Continuidade dos saldos por filial'));
      if (report.previousPeriod) continuity.append(element('p', `Fechamento de ${report.previousPeriod} e saldo anterior de ${report.period}.`));
      continuity.append(makeTable(['Filial', 'Conferência', 'Saldos comparados', 'Saldos divergentes'], report.branches.map(branch => {
          const row = branch.balanceContinuity;
          return [branch.name, continuityStates[row.status], row.comparedCount, row.differenceCount];
        })));
      for (const branch of report.branches) {
        const { differences, truncated } = branch.balanceContinuity;
        if (!differences.length) continue;
        continuity.append(element('h4', branch.name), makeTable(['Conta', 'Moeda', 'Fechamento anterior', 'Saldo anterior do mês atual', 'Diferença'],
          differences.map(row => [row.account, row.currency,
            ...[row.previousClosingMinor, row.currentPreviousMinor, row.differenceMinor].map(value => accountingMoney(value, row.currency))])));
        if (truncated) continuity.append(element('p', 'Exibindo as primeiras 100 diferenças da filial.'));
      }
      output.append(continuity);
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element('summary', 'Conferência da escrituração por empresa'), form, output);
  return section;
}

export function renderServiceFiscal(container, { data, actor, api, element, field, button, makeTable, accountingMoney, activityDate, openOperationalForm }) {
  const base = '/api/fiscal/services';
  const heading = element('div', undefined, 'panel-head');
  heading.append(element('h2', 'Documentos de serviços em preparação'));
  const models = { NATIONAL_SANDBOX: 'Nacional · testes', MUNICIPAL_SANDBOX: 'Municipal · testes' };
  const latest = new Map();
  for (const profile of data.profiles) {
    if ((latest.get(profile.municipalityCode)?.version ?? 0) < profile.version) latest.set(profile.municipalityCode, profile);
  }
  if (actor.role === 'fiscal_reviewer') heading.append(button('Versionar perfil municipal', () => openOperationalForm('Registrar perfil de teste', `${base}/profiles`, [
    { name: 'municipalityCode', label: 'Código do município' }, { name: 'municipalityName', label: 'Município' },
    { name: 'authorityLabel', label: 'Identificação declarada do emissor' }, { name: 'integrationModel', label: 'Modelo do cenário', options: { choices: Object.entries(models) } },
  ])));
  if (actor.role === 'billing' && latest.size) heading.append(button('Preparar serviço', () => openOperationalForm('Preparar documento de serviço', `${base}/drafts`, [
    { name: 'profileId', label: 'Perfil municipal de teste', options: { choices: [...latest.values()].map(profile => [profile.id, `${profile.municipalityName} · v${profile.version}`]) } },
    { name: 'customerId', customer: true, country: 'BR' }, { name: 'reference', label: 'Referência interna do serviço' },
    { name: 'description', label: 'Descrição do serviço para o cenário' }, { name: 'performedOn', label: 'Data da prestação', options: { type: 'date' } },
    { name: 'amountMinor', label: 'Valor do serviço (R$)', minor: true, options: { inputMode: 'decimal' } },
  ])));
  const states = { DRAFT: 'Em preparação', READY: 'Revisado para simulação', CANCELLED: 'Cancelado internamente' };
  const profileStates = { CURRENT: 'Vigente', SUPERSEDED: 'Substituído' };
  const sourceStates = { CURRENT: 'Correspondente', STALE: 'Versão municipal substituída',
    CHANGED: 'Cadastro alterado', UNAVAILABLE: 'Cadastro indisponível para revisão' };
  const lifecycleActions = { PREPARED: 'Preparação registrada', REVIEWED: 'Revisada para simulação', CANCELLED: 'Cancelada internamente' };
  function renderDraftPreflight(path) {
    const details = element('details');
    const result = element('div');
    result.setAttribute('aria-live', 'polite');
    details.append(element('summary', 'Pré-conferir cadastro e perfil'), result);
    let loading = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loading) return;
      loading = true;
      result.textContent = 'Consultando dados vigentes…';
      try {
        const { status, municipalProfile, customer, canReview } = await api(path);
        const download = element('a', 'Baixar pré-conferência em JSON', 'secondary');
        download.href = `${path}?download=1`;
        result.replaceChildren(element('p', states[status]),
          makeTable(['Origem', 'Versão no rascunho', 'Versão atual', 'Conferência'], [
            ['Perfil municipal de teste', municipalProfile.recordedVersion, municipalProfile.currentVersion, sourceStates[municipalProfile.status]],
            ['Cadastro do cliente', customer.recordedVersion, customer.currentVersion ?? '—', sourceStates[customer.status]],
          ]));
        if (canReview) result.append(element('p', 'A preparação pode seguir para decisão interna de revisão.'));
        result.append(download);
      } catch (error) { result.textContent = error.message; }
      finally { loading = false; }
    });
    return details;
  }
  function renderDraftDossier(path, historical) {
    const details = element('details');
    const result = element('div');
    result.setAttribute('aria-live', 'polite');
    details.append(element('summary', historical ? 'Ver dossiê atual da preparação' : 'Ver histórico da preparação'), result);
    let loading = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loading) return;
      loading = true;
      result.textContent = 'Consultando histórico…';
      try {
        const { draft, events } = await api(path);
        const download = element('a', 'Baixar dossiê em JSON', 'secondary');
        download.href = `${path}?download=1`;
        result.replaceChildren(element('p', `Perfil municipal ${draft.municipalityCode} · v${draft.profileVersion} · ${models[draft.integrationModel]}`),
          makeTable(['Ação', 'Responsável', 'Data'], events.map(event =>
            [lifecycleActions[event.action], event.actorId, activityDate(event.occurredAt)])), download);
      } catch (error) { result.textContent = error.message; }
      finally { loading = false; }
    });
    return details;
  }
  const draftRow = (draft, historical) => {
    const tools = element('div', undefined, 'filter');
    const path = `${base}/drafts/${encodeURIComponent(draft.id)}`;
    if (!historical) tools.append(renderDraftPreflight(`${path}/preflight`));
    tools.append(renderDraftDossier(`${path}/dossier`, historical));
    if (!historical && actor.role === 'fiscal_reviewer' && draft.status !== 'CANCELLED') {
      for (const [action, label] of [['ready', 'Revisar prontidão'], ['cancel', 'Cancelar preparação']]) {
        if (action === 'ready' && draft.status !== 'DRAFT') continue;
        tools.append(button(label, () => openOperationalForm(label, `${path}/actions/${action}`, [
          { name: 'reason', label: 'Justificativa' },
        ])));
      }
    }
    const profile = `v${draft.profile.version}${draft.profileState ? ` · ${profileStates[draft.profileState]}` : ''}`;
    return [draft.reference, draft.customer.name, draft.performedOn, draft.profile.municipalityName, profile,
      accountingMoney(draft.amountMinor, draft.currency),
      states[draft.status] ?? draft.status, tools];
  };
  const results = element('div');
  const downloadDrafts = element('a', 'Baixar metadados das preparações em JSON', 'secondary');
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar preparações', 'secondary');
  submit.type = 'submit';
  filters.append(field('status', 'Situação da preparação', { optional: true, choices: [['', 'Todas'], ...Object.entries(states)] }),
    field('asOf', 'Situação até (UTC)', { type: 'date', optional: true }),
    field('municipalityCode', 'Código do município', { optional: true, maxLength: 7, inputMode: 'numeric' }),
    field('integrationModel', 'Modelo de teste', { optional: true, choices: [['', 'Todos'], ...Object.entries(models)] }),
    field('profileState', 'Versão do perfil municipal', { optional: true, choices: [['', 'Todas'], ...Object.entries(profileStates)] }),
    field('performedFrom', 'Prestação inicial', { type: 'date', optional: true }),
    field('performedTo', 'Prestação final', { type: 'date', optional: true }),
    field('summary', 'Resumo por situação e perfil', { optional: true, choices: [['', 'Ocultar'], ['1', 'Exibir']] }), submit);

  function showDrafts({ drafts, filteredCount, nextCursor, asOf, summary }, params) {
    results.replaceChildren();
    if (summary?.length) results.append(element('h3', 'Resumo do recorte completo'),
      makeTable(['Situação', 'Modelo de teste', 'Versão do perfil', 'Preparações'], summary.map(group => [
        states[group.status], models[group.integrationModel], profileStates[group.profileState], group.count,
      ])));
    results.append(drafts.length
      ? makeTable(['Referência', 'Cliente', 'Prestação', 'Município', 'Versão do perfil', 'Valor', 'Situação', 'Ações'],
        drafts.map(draft => draftRow(draft, Boolean(asOf))))
      : element('p', 'Nenhuma preparação neste recorte da filial.'));
    notice.textContent = `${filteredCount} preparação(ões) no recorte.${asOf ? ` Situação até ${asOf} (UTC).` : ''}`;
    downloadDrafts.href = `${base}/drafts/export?${params}`;
    if (params.has('cursor')) results.append(button('Primeira página', () => {
      const first = new URLSearchParams(params);
      first.delete('cursor');
      void loadDrafts(first);
    }));
    if (nextCursor) results.append(button('Próxima página', () => {
      const next = new URLSearchParams(params);
      next.set('cursor', nextCursor);
      void loadDrafts(next);
    }));
  }

  async function loadDrafts(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = 'Consultando preparações…';
    try {
      showDrafts(await api(`${base}?${params}`), params);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  filters.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '100');
    void loadDrafts(params);
  });
  showDrafts(data, new URLSearchParams({ limit: '100' }));
  container.replaceChildren(heading, element('p', 'Preparação interna com dados de teste. Os perfis declarados não confirmam integração com o município.'),
    filters, notice, results, downloadDrafts);
  if (data.profiles.length) container.append(element('h3', 'Perfis municipais cadastrados'),
    makeTable(['Município', 'Código', 'Emissor declarado', 'Modelo', 'Versão'], data.profiles.map(profile => [profile.municipalityName,
      profile.municipalityCode, profile.authorityLabel, models[profile.integrationModel], profile.version])));
  const download = element('a', 'Baixar perfis municipais de teste em JSON', 'secondary');
  download.href = `${base}/profiles/export`;
  container.append(download);
}

export function renderRollout(container, { data, actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const base = '/api/rollout/waves';
  const heading = element('div', undefined, 'panel-head');
  heading.append(element('h2', 'Ondas de implantação da filial'));
  if (actor.role === 'rollout_planner') heading.append(button('Planejar onda', () => openOperationalForm('Planejar onda', base, [
    { name: 'name', label: 'Nome' }, { name: 'plannedStartDate', label: 'Início planejado', options: { type: 'date', optional: true } },
  ])));
  const statuses = { DRAFT: 'Rascunho', APPROVED: 'Aprovada', IN_PROGRESS: 'Em execução', PAUSED: 'Pausada', CONCLUDED: 'Concluída' };
  const criteria = { TRAINING: 'Treinamento', MIGRATION: 'Migração', RECONCILIATION: 'Reconciliação', ROLLBACK: 'Plano de retorno' };
  const labels = { create: 'Abertura', record_evidence: 'Registrar evidência', clear_evidence: 'Retirar evidência', approve: 'Aprovar onda',
    start: 'Registrar início', pause: 'Pausar onda', resume: 'Retomar onda', conclude: 'Concluir acompanhamento' };
  container.replaceChildren(heading, element('p', 'O acompanhamento registra o estado da implantação. Nenhuma ação nesta tela publica software ou migra dados.'));
  container.append(renderEvidenceAttestationWorklist({ api, actor, element, field, button, makeTable, openOperationalForm }));
  container.append(renderBranchPilotAcceptances({ api, element, field, button, makeTable, activityDate, waveStatuses: statuses }));
  container.append(renderBranchSupportOverview({ api, element, field, button, makeTable, activityDate }));
  const renderWave = wave => {
    const path = `${base}/${encodeURIComponent(wave.id)}`;
    const section = element('section', undefined, 'accounting-section');
    const controls = element('div', undefined, 'filter');
    let actions = [];
    if (actor.role === 'rollout_planner' && ['DRAFT','PAUSED'].includes(wave.status)) actions = ['record_evidence', 'clear_evidence'];
    if (actor.role === 'rollout_approver') {
      const complete = wave.checklist.filter(item => item.evidenceReference).length === 4;
      if (wave.status === 'IN_PROGRESS') actions = ['pause'];
      else if (complete) actions = ({ DRAFT: ['approve'], APPROVED: ['start'], PAUSED: ['resume'] })[wave.status] ?? [];
    }
    for (const action of actions) {
      const fields = [{ name: 'reason', label: 'Justificativa' }];
      if (['record_evidence','clear_evidence'].includes(action)) {
        const choices = Object.entries(criteria).filter(([criterion]) => action === 'record_evidence' || wave.checklist.some(item => item.criterion === criterion && item.evidenceReference));
        if (!choices.length) continue;
        fields.unshift({ name: 'criterion', label: 'Critério', options: { choices } });
      }
      if (action === 'record_evidence') fields.push({ name: 'evidenceReference', label: 'Referência' });
      controls.append(button(labels[action], () => openOperationalForm(labels[action], `${path}/actions/${action}`, fields)));
    }
    const history = element('details');
    history.append(element('summary', 'Histórico da onda'));
    history.addEventListener('toggle', async () => {
      if (!history.open || history.dataset.loaded) return;
      const progress = element('p', 'Carregando…');
      history.replaceChildren(history.firstChild, progress);
      try {
        const { wave: detail } = await api(path);
        progress.replaceWith(makeTable(['Ação', 'Data', 'Justificativa', 'Evidência'], detail.history.map(event => [
          labels[event.action] ?? event.action, activityDate(event.occurredAt), event.reason, event.evidenceReference ?? '—',
        ])));
        history.dataset.loaded = 'true';
      } catch (error) { progress.textContent = error.message; }
    });
    section.append(element('h3', wave.name), element('p', `${statuses[wave.status] ?? wave.status}${wave.plannedStartDate ? ` · ${wave.plannedStartDate}` : ''}`),
      controls, makeTable(['Critério', 'Evidência'], Object.entries(criteria).map(([criterion, name]) => [
        name, wave.checklist.find(item => item.criterion === criterion)?.evidenceReference ?? 'Pendente',
      ])), history, renderParallelRun(wave, path, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }),
      renderCutoverEvidenceBundle(path, { api, element, makeTable }),
      renderWaveClosureReadiness(path, { api, element, button, makeTable, openOperationalForm, activityDate }),
      renderPilotAcceptanceReadiness(path, { api, actor, button, element, field, makeTable, openOperationalForm, activityDate }),
      renderEvidenceAttestations(path, { api, actor, element, field, button, makeTable, openOperationalForm, activityDate }));
    return section;
  };
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar ondas', 'secondary');
  submit.type = 'submit';
  filters.append(field('status', 'Situação da onda', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }), submit);
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const results = element('div');
  const download = element('a', 'Baixar este recorte de ondas em JSON', 'secondary');
  function show(waves, query = '') {
    results.replaceChildren(...(waves.length ? waves.map(renderWave) : [element('p', 'Nenhuma onda neste recorte da filial.')]));
    download.href = `${base}/export${query}`;
    notice.textContent = waves.length === 100 ? 'Exibindo até 100 ondas.' : '';
  }
  filters.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const status = new FormData(filters).get('status');
    const query = status ? `?${new URLSearchParams({ status })}` : '';
    submit.disabled = true;
    notice.textContent = 'Consultando ondas…';
    try {
      const { waves } = await api(base + query);
      show(waves, query);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  show(data.waves);
  container.append(filters, notice, download, results);
}

function renderBranchSupportOverview({ api, element, field, button, makeTable, activityDate }) {
  const path = '/api/rollout/support/overview';
  const panel = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar pendências', 'secondary');
  submit.type = 'submit';
  const stage = { OPEN: 'Aberta', IN_PROGRESS: 'Em atendimento', RESOLVED: 'Aguardando validação' };
  const category = { DOCUMENT_REJECTION: 'Rejeição de documento', RECONCILIATION: 'Conciliação', PERFORMANCE: 'Desempenho', OPERATIONAL: 'Operacional' };
  const severity = { LOW: 'Baixa', MEDIUM: 'Média', HIGH: 'Alta', CRITICAL: 'Crítica' };
  form.append(field('status', 'Etapa', { optional: true, choices: [['', 'Todas'], ...Object.entries(stage)] }),
    field('category', 'Categoria', { optional: true, choices: [['', 'Todas'], ...Object.entries(category)] }),
    field('severity', 'Gravidade', { optional: true, choices: [['', 'Todas'], ...Object.entries(severity)] }),
    field('asOf', 'Situação ao fim de (UTC)', { optional: true, type: 'date' }),
    field('targetHours', 'Meta de encerramento desde a abertura (h)', { optional: true, type: 'number', min: 1, max: 87600 }),
    field('targetStatus', 'Cumprimento da meta', { optional: true, choices: [
      ['', 'Todos'], ['OVERDUE', 'Fora da meta'], ['WITHIN_TARGET', 'Dentro da meta'],
    ] }), submit);
  const download = element('a', 'Baixar visão da filial em JSON', 'secondary');
  download.hidden = true;
  let loaded = false;
  async function load(query) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando pendências…';
    download.hidden = true;
    try {
      const report = await api(`${path}?${query}`);
      const { waves, pending, open, inProgress, resolved, high, critical } = report.summary;
      output.replaceChildren(element('p', `${pending} pendências em ${waves} ondas no recorte.`), makeTable(
        ['Abertas', 'Em atendimento', 'Aguardando validação', 'Altas', 'Críticas'], [[open, inProgress, resolved, high, critical]],
      ));
      if (report.filters.asOf) output.prepend(element('p', `Situação ao fim de ${report.filters.asOf} (UTC).`));
      const target = report.targetSummary;
      if (target) output.append(element('p', `Meta de ${report.filters.targetHours} h no recorte, antes do filtro de cumprimento.`),
        makeTable(['Dentro da meta', 'Fora da meta'], [[target.withinTarget, target.overdue]]));
      if (report.waves.length) {
        const detailFilters = new URLSearchParams(query);
        detailFilters.delete('cursor');
        output.append(makeTable(['Onda', 'Pendências', 'Abertas', 'Em atendimento', 'Aguardando validação', 'Altas', 'Críticas',
          ...(target ? ['Dentro da meta', 'Fora da meta'] : []), 'Mais antiga', 'Abertura'],
          report.waves.map(row => {
            const link = element('a', row.oldestReference);
            const filters = new URLSearchParams(detailFilters);
            filters.set('reference', row.oldestReference);
            link.href = `/api/rollout/waves/${encodeURIComponent(row.waveId)}/support/export?${filters}`;
            link.setAttribute('aria-label', `Baixar pendências de ${row.name} com referência ${row.oldestReference}`);
            const oldest = element('span');
            oldest.append(report.filters.asOf ? row.oldestReference : link,
              element('span', ` · ${severity[row.oldestSeverity]} · ${stage[row.oldestStatus]}`));
            return [row.name, row.pending, row.open, row.inProgress, row.resolved, row.high, row.critical,
              ...(target ? [row.targetSummary.withinTarget, row.targetSummary.overdue] : []), oldest, activityDate(row.oldestOpenedAt)];
          })));
      }
      if (report.nextCursor) output.append(button('Próximas ondas', () => {
        const next = new URLSearchParams(query);
        next.set('cursor', report.nextCursor);
        void load(next);
      }));
      const downloadQuery = new URLSearchParams(query);
      downloadQuery.set('download', '1');
      download.href = `${path}?${downloadQuery}`;
      download.hidden = false;
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void load(new URLSearchParams([...new FormData(form)].filter(([, value]) => value)));
  });
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(new URLSearchParams()); });
  panel.append(element('summary', 'Pendências pós-corte da filial'), form, output, download);
  return panel;
}

function renderParallelRevisionComparison(path, { api, element, makeTable }) {
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Comparar com a revisão anterior'), result);
  const statuses = { ADDED: 'Incluída', REMOVED: 'Removida', CHANGED: 'Alterada' };
  const fields = { legacyReference: 'Legado', erpReference: 'ERP' };
  panel.addEventListener('toggle', async () => {
    if (!panel.open || panel.dataset.loading || panel.dataset.loaded) return;
    panel.dataset.loading = 'true';
    result.textContent = 'Consultando a revisão anterior…';
    try {
      const { current, previous, metrics, references } = await api(path);
      result.replaceChildren(element('p', previous
        ? `Revisão ${previous.revision} → ${current.revision} · ${current.businessDate}`
        : 'Esta observação é a primeira revisão da data.'));
      if (metrics.length) {
        const values = row => row ? `${row.legacyCount} / ${row.erpCount} / ${row.difference}` : '—';
        result.append(makeTable(['Métrica', 'Mudança', 'Anterior (Legado / ERP / Diferença)',
          'Selecionada (Legado / ERP / Diferença)', 'Variação (Legado / ERP / Diferença)'], metrics.map(row =>
          [row.metric, statuses[row.status], values(row.before), values(row.after), values(row.variation)])));
      }
      if (references.length) result.append(makeTable(['Referência', 'Anterior', 'Selecionada'],
        references.map(row => [fields[row.field], row.before, row.after])));
      if (previous && !metrics.length && !references.length) result.append(element('p', 'As métricas e referências permanecem iguais.'));
      const download = element('a', 'Baixar comparação de revisões em JSON', 'secondary');
      download.href = `${path}?download=1`;
      result.append(download);
      panel.dataset.loaded = 'true';
    } catch (error) { result.textContent = error.message; }
    finally { delete panel.dataset.loading; }
  });
  return panel;
}

function renderCutoverAuthorizationAudit(path, { api, element, makeTable }) {
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('role', 'status');
  details.append(element('summary', 'Conferir evidências da autorização'), output);
  details.addEventListener('toggle', async () => {
    if (!details.open || details.dataset.loading || details.dataset.loaded) return;
    details.dataset.loading = 'true';
    output.textContent = 'Conferindo evidências da autorização…';
    try {
      const report = await api(path);
      const states = { CONSISTENT: 'As comparações registradas conferem com as evidências elegíveis no momento da autorização.',
        DIVERGENT: 'As evidências da operação paralela apresentam inconsistências na autorização.',
        NOT_AUTHORIZED: 'A onda ainda não tem autorização registrada.' };
      const kinds = { MISSING: 'Ausente na autorização', UNEXPECTED: 'Sem evidência elegível', DUPLICATE: 'Vínculo duplicado' };
      output.replaceChildren(element('p', states[report.status]));
      if (report.cutoverId) {
        output.append(makeTable(['Vínculos registrados', 'Dias elegíveis', 'Dias bloqueados', 'Mínimo exigido'],
          [[report.recordedCount, report.eligibleDays, report.blockedDays, report.requiredDays]]));
      }
      if (report.issues.length) output.append(makeTable(['Ocorrência', 'Comparação', 'Data de negócio', 'Quantidade'],
        report.issues.map(issue => [kinds[issue.kind], issue.observationId ?? '—', issue.businessDate ?? '—', issue.occurrences])));
      if (report.truncated) output.append(element('p', `${report.issues.length} de ${report.issueCount} ocorrências exibidas.`));
      const download = element('a', 'Baixar conferência da autorização em JSON', 'secondary');
      download.href = `${path}?download=1`;
      output.append(download);
      details.dataset.loaded = 'true';
    } catch (error) {
      output.textContent = error.message;
    } finally {
      delete details.dataset.loading;
    }
  });
  return details;
}

function renderParallelRun(wave, wavePath, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/parallel-run`;
  const details = element('details');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovada', REJECTED: 'Rejeitada' };
  const reconciliationLabels = { MATCHED: 'Sem divergências', DIVERGENT: 'Com divergências' };
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar comparações', 'secondary');
  submit.type = 'submit';
  form.append(field('from', 'Data de negócio a partir de', { type: 'date', optional: true }),
    field('to', 'Data de negócio até', { type: 'date', optional: true }),
    field('registeredFrom', 'Data de registro a partir de (UTC)', { type: 'date', optional: true }),
    field('registeredTo', 'Data de registro até (UTC)', { type: 'date', optional: true }),
    field('reviewedFrom', 'Data de parecer a partir de (UTC)', { type: 'date', optional: true }),
    field('reviewedTo', 'Data de parecer até (UTC)', { type: 'date', optional: true }),
    field('status', 'Situação da revisão', { choices: [['', 'Todas'], ...Object.entries(labels)], optional: true }),
    field('revision', 'Revisões por data de negócio', { choices: [
      ['', 'Todas'], ['LATEST', 'Última de cada dia'], ['SUPERSEDED', 'Substituídas'],
    ], optional: true }),
    field('reconciliation', 'Conciliação da observação', { choices: [['', 'Todas'], ...Object.entries(reconciliationLabels)], optional: true }),
    field('metric', 'Trecho do nome da métrica', { optional: true, maxLength: 120 }),
    field('metricResult', 'Resultado da métrica', { choices: [['', 'Todos'], ['MATCHED', 'Sem divergência'], ['DIVERGENT', 'Com divergência']],
      optional: true }), submit);
  details.append(element('summary', 'Operação paralela e autorização de corte'), form, output);
  async function load(selection) {
    if (details.dataset.loading) return;
    const query = selection ?? new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    const suffix = query.size ? `?${query}` : '';
    details.dataset.loading = 'true';
    submit.disabled = true;
    output.textContent = 'Consultando comparações da onda…';
    try {
      const { observations, readiness, cutover, nextCursor, summary } = await api(path + suffix);
      const notices = element('div', undefined, 'filter');
      const inProgress = ['IN_PROGRESS', 'PAUSED'].includes(wave.status);
      const reason = { name: 'reason', label: 'Justificativa' };
      if (actor.role === 'rollout_planner' && inProgress && !cutover) notices.append(button('Registrar comparação diária',
        () => openOperationalForm('Registrar comparação da operação paralela', `${path}/observations`, [
          { name: 'businessDate', label: 'Data da comparação', options: { type: 'date' } },
          { name: 'legacyReference', label: 'Referência da evidência do legado' }, { name: 'erpReference', label: 'Referência da evidência do ERP' },
          { name: 'checks', label: 'Comparações em JSON', jsonArray: true, options: { multiline: true, maxLength: 12000,
            placeholder: '[{"metric":"Pedidos conferidos","legacyCount":100,"erpCount":100}]' } }, reason,
        ], 'Informe cada métrica e a contagem declarada nos dois sistemas.')));
      if (actor.role === 'rollout_approver' && readiness.ready && !cutover) notices.append(button('Autorizar corte',
        () => openOperationalForm('Autorizar corte da onda', `${path}/authorize`, [reason], 'A autorização registra a decisão. A operação de corte segue seu processo externo.')));
      const rows = observations.map(row => {
        const controls = element('div', undefined, 'filter');
        const evidence = element('details');
        const matched = row.checks.every(check => BigInt(check.difference) === 0n);
        evidence.append(element('summary', 'Ver comparação'), makeTable(['Métrica', 'Legado', 'ERP', 'Diferença'], row.checks.map(check => [
          check.metric, check.legacyCount, check.erpCount, check.difference,
        ])));
        if (row.revision > 1) evidence.append(renderParallelRevisionComparison(
          `${path}/observations/${encodeURIComponent(row.id)}/comparison`, { api, element, makeTable },
        ));
        if (actor.role === 'rollout_approver' && inProgress && row.status === 'PENDING' && !cutover) {
          const decisions = matched ? [['approve', 'Aprovar'], ['reject', 'Rejeitar']]
            : [['reject', 'Rejeitar']];
          for (const [decision, label] of decisions) controls.append(button(label, () => openOperationalForm(
            `${label} comparação`, `${path}/observations/${encodeURIComponent(row.id)}/review`, [reason], '', { decision },
          )));
        }
        const reviewedDate = row.reviewedAt ? new Date(row.reviewedAt).toISOString().slice(0, 10) : '—';
        return [row.businessDate, new Date(row.createdAt).toISOString().slice(0, 10), reviewedDate, row.revision, row.legacyReference, row.erpReference, labels[row.status],
          reconciliationLabels[matched ? 'MATCHED' : 'DIVERGENT'], evidence, row.reviewReason ?? row.reason, controls];
      });
      const readinessText = cutover ? `Corte autorizado em ${activityDate(cutover.authorizedAt)} · ${cutover.reason}`
        : readiness.ready ? 'Conferência da operação paralela concluída para autorização.'
          : `${readiness.reviewedDays} dia(s) aprovados. São necessários pelo menos ${readiness.requiredDays} dias e a conformidade de todas as comparações registradas.`;
      output.replaceChildren(element('p', readinessText), notices,
        makeTable(['Total no recorte', 'Em revisão', 'Aprovadas', 'Rejeitadas', 'Sem divergências', 'Com divergências'],
          [[summary.total, summary.pending, summary.approved, summary.rejected, summary.matched, summary.divergent]]), rows.length
        ? makeTable(['Data de negócio', 'Registro (UTC)', 'Parecer (UTC)', 'Revisão', 'Legado', 'ERP', 'Situação', 'Conciliação', 'Comparação', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhuma comparação no recorte consultado.'));
      if (readiness.blockingDays.length) {
        const { dayCounts, blockingDays, blockingDaysTruncated } = readiness;
        const diagnostics = element('div');
        diagnostics.append(element('h4', 'Datas que impedem a autorização de corte'),
          makeTable(['Dias observados', 'Dias com bloqueio', 'Em revisão', 'Rejeitados', 'Com divergências'],
            [[dayCounts.total, dayCounts.blocked, dayCounts.pending, dayCounts.rejected, dayCounts.divergent]]),
          makeTable(['Data de negócio', 'Última revisão', 'Situação', 'Conciliação'], blockingDays.map(day => [
            day.businessDate, day.revision, labels[day.status], reconciliationLabels[day.hasDifference ? 'DIVERGENT' : 'MATCHED'],
          ])));
        if (blockingDaysTruncated) diagnostics.append(element('p', `${blockingDays.length} datas mais recentes de ${dayCounts.blocked} com bloqueio.`));
        output.prepend(diagnostics);
      }
      if (query.size) output.append(element('p', 'A análise de prontidão considera a última revisão de cada dia em toda a onda.'));
      const download = element('a', 'Baixar página de comparações em JSON', 'secondary');
      download.href = `${path}/export${suffix}`;
      output.append(download);
      if (!cutover && readiness.blockingCodes.length) {
        const blockers = {
          WAVE_NOT_IN_PROGRESS: 'A onda precisa estar em execução.',
          CHECKLIST_INCOMPLETE: 'O checklist da onda está incompleto.',
          INSUFFICIENT_REVIEWED_DAYS: 'Faltam dias de operação paralela revisados.',
          LATEST_REVISIONS_NOT_APPROVED: 'Há comparações mais recentes sem aprovação.',
          UNRESOLVED_DIFFERENCES: 'Há diferenças entre as contagens do legado e do ERP.',
          CUTOVER_ALREADY_AUTHORIZED: 'O corte já foi autorizado.',
        };
        const list = element('ul');
        list.append(...readiness.blockingCodes.map(code => element('li', blockers[code] ?? code)));
        output.append(list);
      }
      if (query.has('cursor')) output.append(button('Primeira página', () => {
        const first = new URLSearchParams(query);
        first.delete('cursor');
        void load(first);
      }));
      if (nextCursor) output.append(button('Próxima página', () => {
        const next = new URLSearchParams(query);
        next.set('cursor', nextCursor);
        void load(next);
      }));
      if (cutover) {
        const options = { actor, api, element, field, button, makeTable, openOperationalForm, activityDate };
        output.append(renderCutoverAuthorizationAudit(`${path}/authorization-audit`, options));
        output.append(...await Promise.all([
          renderCutoverWindows(wave, wavePath, options), renderRehearsals(wave, wavePath, options), renderRolloutSupport(wavePath, options),
        ]));
      }
      details.dataset.loaded = 'true';
    } catch (error) { output.textContent = error.message; }
    finally {
      delete details.dataset.loading;
      submit.disabled = false;
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  details.addEventListener('toggle', () => {
    if (details.open && !details.dataset.loaded) void load();
  });
  return details;
}

async function renderRolloutSupport(wavePath, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/support`;
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h4', 'Ocorrências pós-corte'));
  const categories = { DOCUMENT_REJECTION: 'Rejeição de documento', RECONCILIATION: 'Conciliação', PERFORMANCE: 'Desempenho', OPERATIONAL: 'Operacional' };
  const severities = { LOW: 'Baixa', MEDIUM: 'Média', HIGH: 'Alta', CRITICAL: 'Crítica' };
  const statuses = { OPEN: 'Aberta', IN_PROGRESS: 'Em atendimento', RESOLVED: 'Resolvida', CLOSED: 'Encerrada' };
  const labels = { create: 'Registro', start: 'Iniciar atendimento', resolve: 'Resolver', close: 'Encerrar', reopen: 'Reabrir' };
  const pendingRoles = { rollout_planner: 'Equipe de implantação', rollout_approver: 'Aprovação independente' };
  const planner = actor.role === 'rollout_planner';
  const register = planner ? button('Registrar ocorrência', () => openOperationalForm('Registrar ocorrência pós-corte', path, [
    { name: 'category', label: 'Categoria', options: { choices: Object.entries(categories) } },
    { name: 'severity', label: 'Gravidade', options: { choices: Object.entries(severities) } },
    { name: 'reference', label: 'Referência externa ou interna' },
    { name: 'summary', label: 'Descrição da ocorrência', options: { multiline: true, maxLength: 400 } },
  ])) : null;
  if (register) section.append(register);
  try {
    const exceptionPath = `${wavePath}/exceptions`;
    const initialFilters = new URLSearchParams({ minimumReopens: '0', idleHours: '1', stageTiming: '1', triageSummary: '1' });
    const [initial, decisionData] = await Promise.all([api(`${path}?${initialFilters}`), api(`${exceptionPath}?limit=100`)]);
    const renderIssue = (issue, historical) => {
      const controls = element('div', undefined, 'filter');
      const actions = historical ? [] : planner ? ({ OPEN: ['start'], IN_PROGRESS: ['resolve'] })[issue.status] ?? []
        : issue.status === 'RESOLVED' && issue.createdBy !== actor.id ? ['close', 'reopen'] : [];
      for (const action of actions) {
        const fields = [{ name: 'reason', label: 'Justificativa', options: { maxLength: 400 } }];
        if (action === 'resolve') fields.push({ name: 'evidenceReference', label: 'Referência da evidência de resolução' });
        controls.append(button(labels[action], () => openOperationalForm(labels[action],
          `${path}/${encodeURIComponent(issue.id)}/actions/${action}`, fields)));
      }
      const history = element('details');
      const events = [['Registro', activityDate(issue.createdAt), issue.createdBy, '—', '—'], ...issue.history.map(event => [
        labels[event.action] ?? event.action, activityDate(event.occurredAt), event.actorId, event.reason ?? '—', event.evidenceReference ?? '—',
      ])];
      history.append(element('summary', 'Ver histórico'), makeTable(['Ação', 'Data', 'Responsável', 'Justificativa', 'Evidência'], events));
      if (issue.stageMinutes) history.append(makeTable(['Etapa', 'Minutos completos'], [
        ['Aguardando atendimento', issue.stageMinutes.open],
        ['Em atendimento', issue.stageMinutes.inProgress],
        ['Aguardando validação', issue.stageMinutes.resolved],
      ]));
      return [issue.reference, categories[issue.category], severities[issue.severity], issue.summary, statuses[issue.status], issue.reopenCount ?? '—',
        activityDate(issue.lastActivityAt ?? issue.history.at(-1)?.occurredAt ?? issue.createdAt), issue.idleHours ?? '—',
        pendingRoles[issue.pendingRole] ?? '—', history, historical ? '—' : controls];
    };
    const form = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar ocorrências', 'secondary');
    submit.type = 'submit';
    form.append(field('status', 'Situação da ocorrência', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }),
      field('pendingRole', 'Perfil da próxima ação', { optional: true, choices: [['', 'Todos'], ...Object.entries(pendingRoles)] }),
      field('category', 'Categoria', { optional: true, choices: [['', 'Todas'], ...Object.entries(categories)] }),
      field('severity', 'Gravidade', { optional: true, choices: [['', 'Todas'], ...Object.entries(severities)] }),
      field('reference', 'Trecho da referência', { optional: true, maxLength: 160 }),
      field('openedFrom', 'Abertura inicial (UTC)', { optional: true, type: 'date' }),
      field('openedTo', 'Abertura final (UTC)', { optional: true, type: 'date' }),
      field('activityFrom', 'Última atividade a partir de (UTC)', { optional: true, type: 'date' }),
      field('activityTo', 'Última atividade até (UTC)', { optional: true, type: 'date' }),
      field('asOf', 'Situação até (UTC)', { optional: true, type: 'date' }),
      field('minimumReopens', 'Mínimo de reaberturas', { type: 'number', min: 0, max: 2147483647, value: 0 }),
      field('minimumIdleHours', 'Mínimo de horas sem atividade', { optional: true, type: 'number', min: 0, max: 87600 }),
      field('maximumIdleHours', 'Máximo de horas sem atividade', { optional: true, type: 'number', min: 0, max: 87600 }),
      field('targetHours', 'Meta de encerramento desde a abertura (h)', { optional: true, type: 'number', min: 1, max: 87600 }),
      field('targetStatus', 'Cumprimento da meta', { optional: true,
        choices: [['', 'Todas'], ['OVERDUE', 'Prazo excedido'], ['WITHIN_TARGET', 'Dentro do prazo']] }), submit);
    const notice = element('p');
    notice.setAttribute('role', 'status');
    const output = element('div');
    function show({ issues, nextCursor, counts, triageSummary, targetSummary, targetBreakdown }, params = new URLSearchParams()) {
      const asOf = params.get('asOf');
      if (register) register.hidden = Boolean(asOf);
      output.replaceChildren(element('p', `${counts.total} no recorte · Abertas ${counts.open} · Em atendimento ${counts.inProgress} · Resolvidas ${counts.resolved} · Encerradas ${counts.closed} · Com reabertura ${counts.reopenedIssues}`));
      if (asOf) output.prepend(element('p', `Ocorrências e atividades registradas até ${asOf} (UTC).`));
      if (triageSummary.length) output.append(element('h5', 'Triagem das ocorrências pendentes'),
        makeTable(['Gravidade', 'Situação', 'Próxima ação de', 'Pendências no recorte', 'Maior tempo sem atividade (h)',
          'Ocorrência há mais tempo sem atividade', 'Última atividade'], triageSummary.map(row => [
          severities[row.severity], statuses[row.status], pendingRoles[row.pendingRole], row.count, row.maxIdleHours,
          row.leastRecentReference, activityDate(row.leastRecentActivityAt),
        ])));
      const columns = ['Referência', 'Categoria', 'Gravidade', 'Ocorrência', 'Situação', 'Reaberturas', 'Última atividade',
        'Horas sem atividade', 'Próxima ação de', 'Histórico', 'Ações'];
      if (targetSummary) {
        columns.push('Meta de encerramento', 'Prazo');
        output.append(makeTable(['Prazo excedido', 'Dentro do prazo'], [[targetSummary.overdue, targetSummary.withinTarget]]));
      }
      if (targetBreakdown?.length) output.append(element('h5', 'Cumprimento da meta por gravidade e etapa'),
        makeTable(['Gravidade', 'Situação', 'Próxima ação de', 'Prazo excedido', 'Dentro do prazo', 'Pendência mais atrasada', 'Prazo'],
          targetBreakdown.map(row => [
            severities[row.severity], statuses[row.status], pendingRoles[row.pendingRole], row.overdue, row.withinTarget,
            row.oldestOverdue?.reference ?? '—', row.oldestOverdue ? activityDate(row.oldestOverdue.dueAt) : '—',
          ])));
      output.append(
        issues.length ? makeTable(columns, issues.map(issue => {
          const row = renderIssue(issue, Boolean(asOf));
          if (targetSummary) row.push(issue.targetStatus === 'OVERDUE' ? 'Prazo excedido'
            : issue.targetStatus === 'WITHIN_TARGET' ? 'Dentro do prazo' : '—', issue.targetDueAt ? activityDate(issue.targetDueAt) : '—');
          return row;
        }))
          : element('p', 'Nenhuma ocorrência nesta página.'));
      const controls = element('div', undefined, 'filter');
      const download = element('a', 'Baixar página de ocorrências em JSON', 'secondary');
      download.href = `${path}/export${params.size ? `?${params}` : ''}`;
      controls.append(download);
      if (params.has('cursor')) {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        controls.append(button('Primeira página', () => load(first)));
      }
      if (nextCursor) {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        controls.append(button('Próximas ocorrências', () => load(next)));
      }
      output.append(controls);
    }
    async function load(params) {
      if (submit.disabled) return;
      const query = params.size ? `?${params}` : '';
      submit.disabled = true;
      notice.textContent = 'Consultando ocorrências…';
      try {
        show(await api(`${path}${query}`), params);
        notice.textContent = '';
      } catch (error) { notice.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      params.set('idleHours', '1');
      params.set('stageTiming', '1');
      params.set('triageSummary', '1');
      if (params.has('targetHours')) params.set('targetBreakdown', '1');
      void load(params);
    });
    show(initial, initialFilters);
    section.append(form, notice, output, renderRolloutSupportTrend(path, { api, element, field, makeTable, categories, severities }),
      renderRolloutExceptions(exceptionPath, initial.issues, decisionData, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }));
  } catch (error) { section.append(element('p', error.message)); }
  return section;
}

function renderRolloutSupportTrend(path, { api, element, field, makeTable, categories, severities }) {
  const details = element('details');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar evolução', 'secondary');
  submit.type = 'submit';
  const now = Date.now();
  form.append(field('from', 'Data inicial (UTC)', { type: 'date', value: new Date(now - 13 * 86400000).toISOString().slice(0, 10) }),
    field('to', 'Data final (UTC)', { type: 'date', value: new Date(now).toISOString().slice(0, 10) }),
    field('category', 'Categoria', { optional: true, choices: [['', 'Todas'], ...Object.entries(categories)] }),
    field('severity', 'Gravidade', { optional: true, choices: [['', 'Todas'], ...Object.entries(severities)] }),
    field('targetHours', 'Meta de encerramento em horas', { optional: true, type: 'number', min: 1, max: 87600 }), submit);
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const output = element('div');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const params = new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
    params.set('stageBreakdown', '1');
    params.set('completionTiming', '1');
    submit.disabled = true;
    notice.textContent = 'Consultando evolução das ocorrências…';
    try {
      const report = await api(`${path}/trend?${params}`);
      const download = element('a', 'Baixar evolução em JSON', 'secondary');
      params.set('download', '1');
      download.href = `${path}/trend?${params}`;
      const stages = report.stagesAtStart;
      const target = report.filters.targetHours;
      output.replaceChildren(element('h5', 'Pendências no início do período'),
        makeTable(['Total', 'Em aberto', 'Em atendimento', 'Em validação'],
          [[report.backlogAtStart, stages.open, stages.inProgress, stages.resolved]]),
        makeTable(['Data (UTC)', 'Aberturas', 'Reaberturas', 'Resoluções', 'Encerramentos', 'Total ao fim do dia',
          'Em aberto ao fim do dia', 'Em atendimento ao fim do dia', 'Em validação ao fim do dia'],
        report.days.map(day => [day.day, day.opened, day.reopened, day.resolved, day.closed, day.backlogAtEnd,
          day.stagesAtEnd.open, day.stagesAtEnd.inProgress, day.stagesAtEnd.resolved])),
        element('h5', 'Tempo da abertura até o encerramento'),
        makeTable(['Data (UTC)', 'Medições', 'Datas inconsistentes', 'Mínimo (min)', 'Média (min)', 'Máximo (min)',
          ...(target === undefined ? [] : [`Acima da meta de ${target} h`])],
        report.days.map(({ day, completionTiming: timing }) => [day, timing.measuredCount, timing.invalidChronologyCount,
          timing.minimumMinutes ?? '—', timing.averageMinutes ?? '—', timing.maximumMinutes ?? '—',
          ...(target === undefined ? [] : [timing.overTargetCount])])), download);
      notice.textContent = '';
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  details.append(element('summary', 'Evolução diária das ocorrências'), form, notice, output);
  return details;
}

function renderRolloutExceptions(path, issues, initial, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const { exceptions, effectiveDecision } = initial;
  const section = element('section', undefined, 'accounting-section');
  const decisions = { INTERRUPT: 'Interromper', CONTINUE: 'Continuar' };
  const statuses = { PENDING: 'Em revisão', CONFIRMED: 'Confirmada', RETURNED: 'Devolvida' };
  section.append(element('h4', 'Decisões de interrupção e continuidade'));
  const currentActions = element('div');
  section.append(currentActions);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  if (actor.role === 'rollout_planner' && !exceptions.some(record => record.status === 'PENDING')) {
    const severe = issues.filter(issue => ['HIGH', 'CRITICAL'].includes(issue.severity) && issue.status !== 'CLOSED');
    const evidence = { name: 'evidenceReference', label: 'Referência da evidência', options: { maxLength: 160 } };
    if (effectiveDecision?.decision === 'INTERRUPT') {
      if (severe.length) currentActions.append(element('p', 'Encerre as ocorrências graves e críticas para propor a retomada.'));
      else currentActions.append(button('Propor continuidade', () => openOperationalForm('Propor continuidade', path, [evidence, reason],
        'O registro exige que as ocorrências graves e críticas tenham sido encerradas.', { decision: 'CONTINUE', issueId: effectiveDecision.issueId },
      )));
    }
    else if (severe.length) currentActions.append(button('Propor interrupção', () => openOperationalForm('Propor interrupção', path, [
      { name: 'issueId', label: 'Ocorrência grave ou crítica', options: { choices: severe.map(issue => [issue.id, `${issue.reference} · ${issue.summary}`]) } },
      evidence, reason,
    ], '', { decision: 'INTERRUPT' })));
  }
  const decisionRow = (record, asOf) => {
    const controls = element('div', undefined, 'filter');
    const dossier = element('a', 'Baixar dossiê da decisão em JSON', 'secondary');
    dossier.href = `${path}/${encodeURIComponent(record.id)}/export${asOf ? `?${new URLSearchParams({ asOf })}` : ''}`;
    controls.append(dossier);
    if (!asOf && record.status === 'PENDING' && actor.role === 'rollout_approver' && record.createdBy !== actor.id) {
      for (const [decision, label] of [['confirm', 'Confirmar decisão'], ['return', 'Devolver para revisão']]) controls.append(button(label,
        () => openOperationalForm(label, `${path}/${encodeURIComponent(record.id)}/review`, [reason], '', { decision })));
    }
    const issue = element('details');
    issue.append(element('summary', record.issueReference), element('p', `UUID da ocorrência: ${record.issueId}`));
    return [decisions[record.decision], issue, record.evidenceReference, activityDate(record.createdAt), statuses[record.status],
      record.reason, record.reviewReason ?? '—', controls];
  };
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar decisões', 'secondary');
  submit.type = 'submit';
  form.append(field('decision', 'Tipo da decisão', { optional: true, choices: [['', 'Todos'], ...Object.entries(decisions)] }),
    field('status', 'Situação da decisão', { optional: true, choices: [['', 'Todas'], ...Object.entries(statuses)] }),
    field('issueId', 'UUID da ocorrência', { optional: true, maxLength: 36 }),
    field('reviewedFrom', 'Parecer a partir de (UTC)', { type: 'date', optional: true }),
    field('reviewedTo', 'Parecer até (UTC)', { type: 'date', optional: true }),
    field('asOf', 'Situação ao fim de (UTC)', { type: 'date', optional: true }), submit);
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const output = element('div');
  const download = element('a', 'Baixar decisões de exceção em JSON', 'secondary');
  function show({ exceptions: selected, effectiveDecision: inScope, filteredCount, nextCursor }, params) {
    const asOf = params.get('asOf');
    currentActions.hidden = Boolean(asOf);
    output.replaceChildren(selected.length ? makeTable(['Decisão', 'Ocorrência', 'Evidência', 'Data', 'Situação', 'Motivo', 'Parecer', 'Ações'],
      selected.map(record => decisionRow(record, asOf)))
      : element('p', 'Nenhuma decisão neste recorte.'));
    if (inScope) output.prepend(element('p', `Decisão vigente${asOf ? ` em ${asOf} (UTC)` : ''} · ${decisions[inScope.decision]} · ${inScope.issueReference}`));
    output.append(element('p', `${selected.length} de ${filteredCount} decisões no recorte.`));
    if (params.has('cursor')) {
      const first = new URLSearchParams(params);
      first.delete('cursor');
      output.append(button('Primeira página', () => load(first)));
    }
    if (nextCursor) {
      const next = new URLSearchParams(params);
      next.set('cursor', nextCursor);
      output.append(button('Próximas decisões', () => load(next)));
    }
    download.href = `${path}/export?${params}`;
  }
  async function load(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = 'Consultando decisões…';
    try {
      show(await api(`${path}?${params}`), params);
      notice.textContent = '';
    } catch (error) { notice.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '100');
    void load(params);
  });
  show(initial, new URLSearchParams({ limit: '100' }));
  section.append(form, notice, output, download);
  return section;
}

async function renderCutoverWindows(wave, wavePath, { actor, api, element, field, button, makeTable, openOperationalForm }) {
  const path = `${wavePath}/cutover-windows`;
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h4', 'Janelas de corte comunicadas'));
  const active = ['IN_PROGRESS', 'PAUSED'].includes(wave.status);
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  try {
    const firstPage = new URLSearchParams({ limit: '100', reviewAction: '1' });
    const initial = await api(`${path}?${firstPage}`);
    if (active && actor.role === 'rollout_planner' && !initial.windows.some(row => row.status === 'PENDING')) {
      const timestamp = (name, label) => ({ name, label, options: { placeholder: '2026-12-20T20:00:00-03:00', maxLength: 35 } });
      section.append(button('Registrar janela comunicada', () => openOperationalForm('Registrar janela comunicada', path, [
        timestamp('startsAt', 'Início da janela'), timestamp('endsAt', 'Fim da janela'), timestamp('communicatedAt', 'Data e hora da comunicação'),
        { name: 'audience', label: 'Público comunicado', options: { maxLength: 160 } },
        { name: 'communicationReference', label: 'Referência do comunicado', options: { maxLength: 160 } }, reason,
      ], 'Preencha as datas com hora e fuso, como 2026-12-20T20:00:00-03:00.')));
    }
    const labels = { PENDING: 'Em revisão', CONFIRMED: 'Confirmada', RETURNED: 'Devolvida' };
    const dateTime = new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'short' });
    const form = element('form', undefined, 'filter');
    const submit = element('button', 'Consultar janelas', 'secondary');
    submit.type = 'submit';
    form.append(field('status', 'Situação da janela', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
      field('reference', 'Trecho da referência do comunicado', { optional: true, maxLength: 160 }),
      field('from', 'Data inicial da janela (UTC)', { optional: true, type: 'date' }),
      field('to', 'Data final da janela (UTC)', { optional: true, type: 'date' }), submit);
    const results = element('div');
    const notice = element('p');
    notice.setAttribute('role', 'status');
    const download = element('a', 'Baixar janelas de corte em JSON', 'secondary');
    function show({ windows, effectiveWindowId, filteredCount, nextBeforeRevision }, params) {
      const rows = windows.map(row => {
        const controls = element('div', undefined, 'filter');
        if (row.reviewAction?.allowed) {
          for (const [decision, label] of [['confirm', 'Confirmar'], ['return', 'Devolver']]) controls.append(button(label,
            () => openOperationalForm(`${label} janela`, `${path}/${encodeURIComponent(row.id)}/review`, [reason], '', { decision })));
        } else if (row.status === 'PENDING' && row.reviewAction?.blocker === 'CUTOVER_WINDOW_SEGREGATION_REQUIRED') {
          controls.append(element('p', 'A janela exige uma pessoa diferente dos autores da onda e da janela.'));
        } else if (row.status === 'PENDING' && row.reviewAction?.blocker === 'CUTOVER_WINDOW_WAVE_STATE') {
          controls.append(element('p', 'A revisão exige uma onda em andamento ou pausada.'));
        }
        return [row.revision, ...[row.startsAt, row.endsAt, row.communicatedAt].map(value => dateTime.format(new Date(value))), row.audience,
          row.communicationReference, row.id === effectiveWindowId ? 'Confirmada e vigente' : labels[row.status], row.reviewReason ?? row.reason, controls];
      });
      results.replaceChildren(element('p', `${rows.length} de ${filteredCount} janelas no recorte.`),
        rows.length ? makeTable(['Revisão', 'Início (UTC)', 'Fim (UTC)', 'Comunicada em (UTC)', 'Público', 'Referência', 'Situação', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhuma janela neste recorte.'));
      if (effectiveWindowId && !windows.some(row => row.id === effectiveWindowId)) results.append(element('p', 'A janela vigente está fora desta página.'));
      const paging = element('div', undefined, 'filter');
      if (params.has('beforeRevision')) paging.append(button('Primeira página', () => {
        const first = new URLSearchParams(params);
        first.delete('beforeRevision');
        return load(first);
      }));
      if (nextBeforeRevision != null) paging.append(button('Próxima página', () => {
        const next = new URLSearchParams(params);
        next.set('beforeRevision', nextBeforeRevision);
        return load(next);
      }));
      if (paging.childElementCount) results.append(paging);
      download.href = `${path}/export?${params}`;
    }
    async function load(params) {
      if (submit.disabled) return;
      submit.disabled = true;
      notice.textContent = 'Consultando janelas…';
      try {
        const report = await api(`${path}?${params}`);
        show(report, params);
        notice.textContent = `${report.windows.length} janelas carregadas.`;
      } catch (error) { notice.textContent = error.message; }
      finally { submit.disabled = false; }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      params.set('limit', firstPage.get('limit'));
      params.set('reviewAction', firstPage.get('reviewAction'));
      void load(params);
    });
    show(initial, firstPage);
    section.append(form, notice, results, download);
  } catch (error) { section.append(element('p', error.message)); }
  return section;
}

async function renderRehearsals(wave, wavePath, { actor, api, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = `${wavePath}/rehearsals`;
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h4', 'Ensaios de corte e retorno'));
  const records = element('div');
  section.append(records);
  const active = ['IN_PROGRESS', 'PAUSED'].includes(wave.status);
  const reason = { name: 'reason', label: 'Justificativa' };
  if (actor.role === 'rollout_planner' && active) records.append(button('Registrar ensaio', () => openOperationalForm(
    'Registrar ensaio de corte e retorno', path, [
      { name: 'reference', label: 'Referência do ensaio' },
      { name: 'backupReference', label: 'Evidência da cópia de segurança' },
      { name: 'restorationReference', label: 'Evidência da restauração' },
      { name: 'baselineCount', label: 'Contagem de referência (inteiro)', options: { maxLength: 19 } },
      { name: 'restoredCount', label: 'Contagem restaurada (inteiro)', options: { maxLength: 19 } },
      { name: 'targetMinutes', label: 'Prazo máximo em minutos', options: { type: 'number', min: 1 } },
      { name: 'elapsedMinutes', label: 'Duração observada em minutos', options: { type: 'number', min: 0 } }, reason,
    ], 'Informe as evidências e as medições do ensaio realizado.')));
  const labels = { PENDING: 'Em revisão', CONFIRMED: 'Confirmado', RETURNED: 'Devolvido' };
  const failureLabels = { COUNT_MISMATCH: 'Contagem divergente', TIME_EXCEEDED: 'Prazo excedido', BOTH: 'Contagem divergente e prazo excedido' };
  const reviewBlockers = {
    ROLLOUT_REHEARSAL_ACCESS_DENIED: 'A revisão exige o perfil aprovador.',
    ROLLOUT_REHEARSAL_WAVE_STATE: 'A revisão exige onda em andamento ou pausada.',
    ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED: 'A revisão exige alguém diferente dos autores da onda e do ensaio.',
    ROLLOUT_REHEARSAL_TARGET_NOT_MET: 'A confirmação exige a meta de recuperação atingida.',
  };
  const results = element('div');
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const download = element('a', 'Baixar ensaios de corte e retorno em JSON', 'secondary');
  download.hidden = true;
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Filtrar ensaios', 'secondary');
  submit.type = 'submit';
  form.append(field('reference', 'Referência exata do ensaio', { optional: true, maxLength: 160 }),
    field('createdFrom', 'Registro a partir de (UTC)', { type: 'date', optional: true }),
    field('createdTo', 'Registro até (UTC)', { type: 'date', optional: true }),
    field('asOf', 'Situação ao fim de (UTC)', { type: 'date', optional: true }),
    field('status', 'Situação da revisão', { optional: true, choices: [['', 'Todas'], ...Object.entries(labels)] }),
    field('outcome', 'Resultado da recuperação', { optional: true, choices: [
      ['', 'Todos'], ['WITHIN_TARGET', 'Meta atingida'], ['OUTSIDE_TARGET', 'Meta não atingida'],
    ] }), field('failureCause', 'Causa do desvio', { optional: true, choices: [['', 'Todas'], ...Object.entries(failureLabels)] }), submit);
  section.append(form, notice, results, download);
  function selectedRehearsalFilters() {
    const params = new URLSearchParams([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '25');
    params.set('diagnosis', '1');
    params.set('reviewActions', '1');
    return params;
  }
  async function loadRehearsals(params) {
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const { rehearsals, filteredCount, nextCursor, filters } = await api(`${path}?${params}`);
      const asOf = filters?.asOf;
      const rows = rehearsals.map(row => {
        const diagnosis = row.diagnosis;
        const cause = diagnosis?.failureCause ? failureLabels[diagnosis.failureCause] : 'Meta atingida';
        const cells = [row.reference, activityDate(row.createdAt), row.backupReference, row.restorationReference,
          `${row.restoredCount} / ${row.baselineCount} (Δ ${diagnosis.countDelta})`,
          `${row.elapsedMinutes} / ${row.targetMinutes} min (Δ ${diagnosis.minutesDelta} min)`,
          cause, labels[row.status], row.reviewReason ?? row.reason];
        const controls = element('div', undefined, 'filter');
        controls.append(renderRehearsalComparison(`${path}/${encodeURIComponent(row.id)}/comparison`,
          { api, element, makeTable, labels, asOf }));
        if (!asOf && row.status === 'PENDING') {
          const blockers = new Set();
          for (const [decision, label] of [['confirm', 'Confirmar'], ['return', 'Devolver']]) {
            const action = row.reviewActions[decision];
            if (action.allowed) controls.append(button(label, () => openOperationalForm(
              `${label} ensaio`, `${path}/${encodeURIComponent(row.id)}/review`, [reason], '', { decision },
            )));
            else if (reviewBlockers[action.blocker]) blockers.add(reviewBlockers[action.blocker]);
          }
          for (const message of blockers) controls.append(element('p', message));
        }
        return [...cells, controls];
      });
      records.hidden = Boolean(asOf);
      results.replaceChildren(rows.length ? makeTable(['Ensaio', 'Data', 'Cópia de segurança', 'Restauração', 'Restaurado / referência',
        'Duração / prazo', 'Diagnóstico', 'Situação', 'Justificativa', asOf ? 'Comparação' : 'Ações'], rows)
        : element('p', 'Nenhum ensaio neste recorte.'));
      const visit = cursor => {
        const page = new URLSearchParams(params);
        if (cursor) page.set('cursor', cursor);
        else page.delete('cursor');
        void loadRehearsals(page);
      };
      if (params.has('cursor')) results.append(button('Primeira página', () => visit()));
      if (nextCursor) results.append(button('Próxima página', () => visit(nextCursor)));
      notice.textContent = `${filteredCount} ensaios no recorte. ${rehearsals.length} nesta página.`;
      if (asOf) notice.textContent += ` Situação ao fim de ${asOf} (UTC).`;
      download.href = `${path}/export?${params}`;
      download.hidden = false;
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void loadRehearsals(selectedRehearsalFilters());
  });
  await loadRehearsals(selectedRehearsalFilters());
  return section;
}

function renderRehearsalComparison(path, { api, element, makeTable, labels, asOf }) {
  const panel = element('details');
  const result = element('div');
  result.setAttribute('aria-live', 'polite');
  panel.append(element('summary', 'Comparar com ensaio anterior'), result);
  let loading = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading) return;
    loading = true;
    result.textContent = 'Comparando evidências dos ensaios…';
    try {
      const query = new URLSearchParams(asOf ? { asOf } : {});
      const { current, previous, variation } = await api(asOf ? `${path}?${query}` : path);
      const download = element('a', 'Baixar comparação em JSON', 'secondary');
      query.set('download', '1');
      download.href = `${path}?${query}`;
      if (!previous) {
        result.replaceChildren(element('p', 'Este foi o primeiro ensaio registrado para esta autorização de virada.'), download);
        return;
      }
      const metrics = [['baselineCount', 'Contagem de referência'], ['restoredCount', 'Contagem restaurada'],
        ['targetMinutes', 'Prazo (min)'], ['elapsedMinutes', 'Duração (min)']];
      result.replaceChildren(makeTable(['Indicador', previous.reference, current.reference, 'Variação'], [
        ...metrics.map(([field, label]) => [label, previous[field], current[field], variation[field]]),
        ['Meta de recuperação', ...[previous, current].map(row => row.restoredWithinTarget ? 'Atingida' : 'Não atingida'), '—'],
        ['Situação da revisão', labels[previous.status], labels[current.status], '—'],
        ['Cópia de segurança', previous.backupReference, current.backupReference, '—'],
        ['Restauração', previous.restorationReference, current.restorationReference, '—'],
      ]), download);
    } catch (error) { result.textContent = error.message; }
    finally { loading = false; }
  });
  return panel;
}
