export function renderOpeningStock(container, { data, actor, api, element, button, field, makeTable, openOperationalForm, reload, feedback }) {
  const base = '/api/stock/opening-batches';
  const heading = element('h2', 'Saldos iniciais de estoque');
  const section = element('section', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const file = field('batch', 'Arquivo JSON de saldos', { type: 'file' });
  file.querySelector('input').accept = '.json,application/json';
  const submit = element('button', 'Conferir arquivo', 'secondary');
  submit.type = 'submit';
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  form.append(file, submit);
  let selection = 0;
  file.addEventListener('change', () => { selection += 1; result.replaceChildren(); });
  section.append(element('p', 'O arquivo deve ter reference, cutoffDate no formato AAAA-MM-DD e entries com sku e quantity inteira positiva.'), form, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    const version = selection;
    result.replaceChildren();
    try {
      const upload = new FormData(form).get('batch');
      if (!upload?.size || upload.size > 48 * 1024) throw new Error('Selecione um JSON de até 48 KiB.');
      let payload;
      try { payload = JSON.parse(await upload.text()); } catch { throw new Error('O arquivo não contém JSON válido.'); }
      const { preview } = await api(`${base}/preview`, payload);
      if (selection !== version) return;
      result.append(element('h3', `${preview.reference} · corte em ${preview.cutoffDate}`), makeTable(['Linha', 'SKU', 'Quantidade', 'Conferência'],
        preview.rows.map(row => [row.row, row.sku ?? '—', row.quantity ?? '—', row.issues.map(issue => issue.message ?? issue).join(' · ') || 'Conferida'])));
      if (preview.referenceConflict) result.append(element('p', 'A referência já está cadastrada nesta filial.'));
      if (preview.ready && actor.role === 'warehouse') {
        const key = crypto.randomUUID();
        const create = button('Registrar lote para aprovação', async () => {
          create.disabled = true;
          try {
            await api(base, payload, key);
            await reload();
            feedback('Lote registrado. O saldo só muda depois da aprovação.');
          } catch (error) { feedback(error.message, true); }
          finally { create.disabled = false; }
        });
        result.append(create);
      }
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  const labels = { DRAFT: 'Aguardando aprovação', APPLIED: 'Aplicado', REJECTED: 'Rejeitado' };
  const rows = data.batches.map(batch => {
    const actions = element('div', undefined, 'filter');
    if (actor.role === 'controller' && batch.status === 'DRAFT') {
      for (const [action, label] of [['apply', 'Aplicar saldo'], ['reject', 'Rejeitar lote']]) {
        actions.append(button(label, () => openOperationalForm(label, `${base}/${encodeURIComponent(batch.id)}/actions/${action}`, [{ name: 'reason', label: 'Justificativa' }])));
      }
    }
    return [batch.reference, batch.cutoffDate, labels[batch.status], batch.entries.map(entry => `${entry.sku} × ${entry.quantity}`).join(' · '), batch.reason ?? '—', actions];
  });
  container.replaceChildren(heading, section, element('h3', 'Lotes registrados'), rows.length ? makeTable(['Referência', 'Corte', 'Situação', 'Itens', 'Decisão', 'Ações'], rows)
    : element('p', 'Nenhum lote registrado nesta filial.'));
}

export function renderPayroll(container, { actor, api, element, button, field, makeTable, openOperationalForm, initialMonth, periodChanged }) {
  const base = '/api/payroll';
  const title = element('h2', 'Movimentos internos de folha');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar competência', 'secondary');
  submit.type = 'submit';
  form.append(field('period', 'Competência', { type: 'month', value: initialMonth }), submit);
  const result = element('section', undefined, 'accounting-section');
  result.setAttribute('aria-live', 'polite');
  container.replaceChildren(title, element('p', 'Registre quantidades de referência. Este piloto não calcula remuneração nem envia eventos ao eSocial.'), form, result);
  async function load() {
    const period = new FormData(form).get('period');
    periodChanged(period);
    const query = `?period=${encodeURIComponent(period)}`;
    submit.disabled = true;
    result.textContent = 'Carregando competência…';
    try {
      const [{ categories }, { assignments }, { preview }] = await Promise.all([api(`${base}/categories`), api(`${base}/assignments${query}`), api(`${base}/preview${query}`)]);
      const controls = element('div', undefined, 'panel-head');
      controls.append(element('h3', `Competência ${period}`));
      if (actor.role === 'payroll_officer') controls.append(button('Cadastrar categoria', () => openOperationalForm('Cadastrar categoria interna', `${base}/categories`, [
        { name: 'code', label: 'Código' }, { name: 'name', label: 'Nome' },
        { name: 'unit', label: 'Unidade', options: { choices: [['hours', 'Horas'], ['days', 'Dias'], ['units', 'Unidades']] } },
      ])));
      if (actor.role === 'payroll_preparer' && assignments.length && categories.length) controls.append(button('Novo movimento', () => openOperationalForm('Registrar movimento de folha', `${base}/inputs`, [
        { name: 'assignment', label: 'Atribuição vigente', unpack: true, options: { choices: assignments.map(item => [
          JSON.stringify({ assignmentId: item.assignmentId, collaboratorId: item.collaboratorId }), `${item.collaboratorCode} · ${item.positionTitle} · ${item.startsOn}`,
        ]) } }, { name: 'categoryCode', label: 'Categoria interna', options: { choices: categories.map(item => [item.code, item.name]) } },
        { name: 'reference', label: 'Referência interna' }, { name: 'eventDate', label: 'Data do movimento', options: { type: 'date' } },
        { name: 'quantity', label: 'Quantidade decimal (use ponto)' },
      ], '', { period })));
      const statuses = { DRAFT: 'Rascunho', SUBMITTED: 'Em revisão', APPROVED: 'Aprovado internamente', REJECTED: 'Rejeitado' };
      const rows = preview.inputs.map(input => {
        const actions = element('div', undefined, 'filter');
        const url = `${base}/inputs/${encodeURIComponent(input.id)}/actions`;
        if (actor.role === 'payroll_preparer' && actor.id === input.ownerId && ['DRAFT', 'REJECTED'].includes(input.status)) {
          actions.append(button('Revisar dados', () => openOperationalForm('Revisar movimento', `${url}/revise`, [
            { name: 'eventDate', label: 'Data do movimento', options: { type: 'date', value: input.eventDate } },
            { name: 'quantity', label: 'Quantidade decimal', options: { value: input.quantity } },
          ], '', { version: input.version })));
          if (input.status === 'DRAFT') actions.append(button('Enviar para revisão', () => openOperationalForm('Enviar movimento', `${url}/submit`, [],
            'Confirme o envio para revisão independente.', { version: input.version })));
        }
        if (actor.role === 'payroll_officer' && input.status === 'SUBMITTED') for (const [decision, label] of [['approve','Aprovar'],['reject','Rejeitar']]) {
          actions.append(button(label, () => openOperationalForm(`${label} movimento`, `${url}/review`, [{ name: 'reason', label: 'Justificativa' }],
            '', { version: input.version, decision })));
        }
        return [input.reference, input.collaboratorCode, input.categoryName, input.eventDate, input.quantity,
          input.assignmentValid ? statuses[input.status] : `${statuses[input.status]} · atribuição fora da vigência`, actions];
      });
      result.replaceChildren(controls, rows.length ? makeTable(['Referência', 'Colaborador', 'Categoria', 'Data', 'Quantidade', 'Situação', 'Ações'], rows)
        : element('p', 'Nenhum movimento na competência selecionada.'));
      if (preview.truncated) result.append(element('p', `Exibindo ${rows.length} de ${preview.total} movimentos nesta prévia.`));
    } catch (error) { result.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  void load();
}

export function renderTransportFiscal(container, { data, actor, api, element, field, button, makeTable, openOperationalForm }) {
  const base = '/api/fiscal/transport/previews';
  const header = element('div', undefined, 'panel-head');
  header.append(element('h2', 'Pré-conferência fiscal de transporte'));
  if (actor.role === 'transport_fiscal_preparer' && data.sources.length) header.append(button('Preparar versão', () => openOperationalForm('Criar versão interna', base, [
    { name: 'transportId', label: 'Operação de transporte', options: { choices: data.sources.map(item => [item.id, `${item.shipmentId} · ${item.carrierName}`]) } },
    { name: 'model', label: 'Modelo de referência', options: { choices: [['CTE', 'CT-e'], ['MDFE', 'MDF-e']] } }, { name: 'reason', label: 'Justificativa' },
  ])));
  const labels = { DRAFT: 'Em preparação', APPROVED: 'Revisado internamente', RETURNED: 'Devolvido para nova versão' };
  const rows = data.previews.map(preview => {
    const actions = element('div', undefined, 'filter');
    if (actor.role === 'transport_fiscal_reviewer' && preview.status === 'DRAFT' && preview.isLatest) {
      for (const [decision, label] of [['APPROVED', 'Aprovar conferência'], ['RETURNED', 'Devolver']]) actions.append(button(label,
        () => openOperationalForm(label, `${base}/${encodeURIComponent(preview.id)}/review`, [{ name: 'reason', label: 'Justificativa' }], '', { decision })));
    }
    return [preview.snapshot.shipmentId, preview.model === 'CTE' ? 'CT-e' : 'MDF-e', preview.version, preview.snapshot.carrierName,
      preview.originJurisdiction, labels[preview.status] ?? preview.status, actions];
  });
  container.replaceChildren(header, element('p', 'A conferência preserva os dados da operação de transporte. Nenhum documento fiscal é emitido.'),
    rows.length ? makeTable(['Expedição', 'Modelo', 'Versão', 'Transportadora', 'Origem', 'Situação', 'Ações'], rows) : element('p', 'Nenhuma pré-conferência registrada.'),
    renderFiscalLoadPacket(data.loads, { api, element, field, button, makeTable }));
}

function renderFiscalLoadPacket(registry, { api, element, field, button, makeTable }) {
  const section = element('section', undefined, 'accounting-section');
  section.append(element('h3', 'Dossiê interno de carga'));
  if (!registry.loads.length) {
    section.append(element('p', 'Nenhuma carga disponível para conferência nesta filial.'));
    return section;
  }
  const form = element('form', undefined, 'filter');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const submit = element('button', 'Consultar dossiê', 'secondary');
  submit.type = 'submit';
  form.append(field('loadId', 'Carga', { choices: registry.loads.map(load => [
    load.id, `${load.reference} · ${load.carrierName} · ${load.shipmentCount} expedições`,
  ]) }), submit);
  section.append(form, output);
  if (registry.truncated) section.append(element('p', 'Exibindo as cargas mais recentes.'));
  const states = { DRAFT: 'Em preparação', APPROVED: 'Revisada internamente', RETURNED: 'Devolvida' };
  const issueText = {
    UNSUPPORTED_JURISDICTION: 'Jurisdição fora do recorte deste piloto.',
    LOAD_NOT_RELEASED: 'A carga ainda não está liberada para conferência.',
    INCOMPLETE_SHIPMENT_GROUP: 'O grupo de expedições está incompleto.',
    INACTIVE_SHIPMENT_LINK: 'O vínculo com a expedição foi encerrado.',
    MISSING_PREVIEW: 'Prévia fiscal ausente.',
    PREVIEW_NOT_APPROVED: 'A versão mais recente aguarda revisão ou foi devolvida.',
    PREVIEW_SCOPE_MISMATCH: 'Os dados da prévia divergem dos dados da carga.',
  };
  const label = preview => preview ? `v${preview.version} · ${states[preview.status] ?? preview.status}` : 'Sem prévia';
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = 'Consultando dossiê…';
    const id = new FormData(form).get('loadId');
    try {
      const { packet } = await api(`/api/fiscal/transport/loads/${encodeURIComponent(id)}/packet`);
      output.replaceChildren(element('p', packet.ready ? 'Conferência interna completa.' : 'Conferência interna com pendências.'),
        makeTable(['Expedição', 'CT-e', 'MDF-e'], packet.shipments.map(row => [
          row.shipmentId, label(row.previews.CTE), label(row.previews.MDFE),
        ])));
      if (packet.issues.length) {
        const shipments = new Map(packet.shipments.map(row => [row.transportId, row.shipmentId]));
        output.append(makeTable(['Expedição', 'Modelo', 'Pendência'], packet.issues.map(issue => [
          shipments.get(issue.transportId) ?? '—', issue.model ? (issue.model === 'CTE' ? 'CT-e' : 'MDF-e') : '—',
          issueText[issue.code] ?? issue.code,
        ])));
      }
      output.append(button('Baixar JSON do dossiê', () => {
        const link = element('a');
        const url = URL.createObjectURL(new Blob([JSON.stringify(packet, null, 2)], { type: 'application/json' }));
        link.href = url;
        link.download = `dossie-carga-${packet.load.id}.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }));
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  return section;
}
