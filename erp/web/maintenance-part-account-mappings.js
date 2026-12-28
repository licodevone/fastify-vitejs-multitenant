export function renderMaintenancePartAccountMappings({ api, actor, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/maintenance/part-account-mappings';
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  const count = new Intl.NumberFormat('pt-BR');
  let loaded = false;
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar mapeamentos', 'secondary');
  submit.type = 'submit';
  const statusField = field('status', 'Situação do mapeamento', { choices: [['', 'Todos'], ...Object.entries(labels)], optional: true });
  filters.append(statusField, field('currency', 'Moeda', { optional: true, maxLength: 3 }),
    field('asOf', 'Data de corte (UTC)', { type: 'date', optional: true }), submit);
  details.append(element('summary', 'Mapeamento contábil de peças de manutenção'), filters, output);

  async function load(params = new URLSearchParams({ limit: '50' })) {
    if (submit.disabled) return;
    const query = `?${params}`;
    const historical = params.has('asOf');
    submit.disabled = true;
    output.textContent = 'Consultando mapeamentos…';
    try {
      const { mappings, nextCursor, filteredCount } = await api(path + query);
      output.replaceChildren();
      if (historical) output.append(element('p', `Situação ao fim de ${params.get('asOf')} em UTC.`));
      if (!historical && actor.role === 'accounting_manager') output.append(button('Propor mapeamento', () => openOperationalForm(
        'Propor mapeamento de peças', path, [
          { name: 'currency', label: 'Código da moeda', options: { value: 'BRL', maxLength: 3 } },
          { name: 'debitAccount', label: 'Código da conta de despesa', options: { maxLength: 40 } },
          { name: 'creditAccount', label: 'Código da conta de ativo', options: { maxLength: 40 } }, reason,
        ], 'Selecione códigos ativos e postáveis do plano de contas. A aprovação define as contas da prévia para a moeda na filial.')));
      const rows = mappings.map(mapping => {
        const controls = element('div', undefined, 'filter');
        if (!historical && actor.role === 'controller' && mapping.status === 'PENDING' && mapping.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
            controls.append(button(label, () => openOperationalForm(`${label} mapeamento`,
              `${path}/${encodeURIComponent(mapping.id)}/review`, [reason], '', { decision })));
          }
        }
        return [mapping.currency, mapping.debitAccount, mapping.creditAccount,
          mapping.latestApproved ? 'Último aprovado no corte' : labels[mapping.status],
          activityDate(mapping.reviewedAt ?? mapping.createdAt), mapping.reviewReason ?? mapping.reason, controls];
      });
      output.append(rows.length ? makeTable(['Moeda', 'Débito', 'Crédito', 'Situação', 'Data', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhum mapeamento neste recorte da filial.'));
      output.append(element('p', `${count.format(BigInt(filteredCount))} mapeamentos no recorte.`));
      const navigation = element('div', undefined, 'filter');
      if (params.has('cursor')) {
        const first = new URLSearchParams(params);
        first.delete('cursor');
        navigation.append(button('Primeira página', () => load(first)));
      }
      if (nextCursor) {
        const next = new URLSearchParams(params);
        next.set('cursor', nextCursor);
        navigation.append(button('Próximos mapeamentos', () => load(next)));
      }
      const download = element('a', 'Baixar página de mapeamentos em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      navigation.append(download);
      output.append(navigation);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams([...new FormData(filters)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    params.set('limit', '50');
    void load(params);
  });
  details.addEventListener('toggle', () => {
    if (details.open && !loaded) void load();
  });
  return details;
}
