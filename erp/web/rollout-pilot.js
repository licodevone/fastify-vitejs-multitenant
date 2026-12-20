export function renderEcdPreflight(container, { api, element, field, makeTable, accountingMoney, initialMonth }) {
  const endpoint = '/api/sped/ecd/preflight';
  const title = element('h2', 'Pré-conferência contábil');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar período', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Período', { type: 'month', value: initialMonth }), submit);
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  container.replaceChildren(title, element('p', 'O pacote interno ajuda a revisar os movimentos do razão. A transmissão da ECD exige um arquivo oficial e a validação no programa da Receita Federal.'), form, result);
  async function load() {
    const period = new FormData(form).get('period');
    const url = `${endpoint}?period=${encodeURIComponent(period)}`;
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
      const missing = element('ul');
      for (const item of report.missingOfficialData) missing.append(element('li', item.description));
      result.append(element('h3', 'Informações ainda necessárias para a escrituração'), missing);
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  void load();
}

export function renderServiceFiscal(container, { data, actor, element, button, makeTable, accountingMoney, openOperationalForm }) {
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
  const rows = data.drafts.map(draft => {
    const tools = element('div', undefined, 'filter');
    if (actor.role === 'fiscal_reviewer' && draft.status !== 'CANCELLED') {
      for (const [action, label] of [['ready', 'Revisar prontidão'], ['cancel', 'Cancelar preparação']]) {
        if (action === 'ready' && draft.status !== 'DRAFT') continue;
        tools.append(button(label, () => openOperationalForm(label, `${base}/drafts/${encodeURIComponent(draft.id)}/actions/${action}`, [
          { name: 'reason', label: 'Justificativa' },
        ])));
      }
    }
    return [draft.reference, draft.customer.name, draft.performedOn, draft.profile.municipalityName, accountingMoney(draft.amountMinor, draft.currency),
      states[draft.status] ?? draft.status, tools];
  });
  container.replaceChildren(heading, element('p', 'Preparação interna com dados de teste. Os perfis declarados não confirmam integração com o município.'),
    rows.length ? makeTable(['Referência', 'Cliente', 'Prestação', 'Município', 'Valor', 'Situação', 'Ações'], rows)
      : element('p', 'Nenhum documento de serviço preparado nesta filial.'));
  if (data.profiles.length) container.append(element('h3', 'Perfis municipais cadastrados'),
    makeTable(['Município', 'Código', 'Emissor declarado', 'Modelo', 'Versão'], data.profiles.map(profile => [profile.municipalityName,
      profile.municipalityCode, profile.authorityLabel, models[profile.integrationModel], profile.version])));
}

export function renderRollout(container, { data, actor, api, element, button, makeTable, openOperationalForm, activityDate }) {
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
  if (!data.waves.length) container.append(element('p', 'Nenhuma onda planejada nesta filial.'));
  for (const wave of data.waves) {
    const path = `${base}/${encodeURIComponent(wave.id)}`;
    const section = element('section', undefined, 'accounting-section');
    const controls = element('div', undefined, 'filter');
    let actions = [];
    if (actor.role === 'rollout_planner' && ['DRAFT','PAUSED'].includes(wave.status)) actions = ['record_evidence', 'clear_evidence'];
    if (actor.role === 'rollout_approver') {
      const complete = wave.checklist.filter(item => item.evidenceReference).length === 4;
      if (wave.status === 'IN_PROGRESS') actions = complete ? ['pause', 'conclude'] : ['pause'];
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
      ])), history);
    container.append(section);
  }
}
