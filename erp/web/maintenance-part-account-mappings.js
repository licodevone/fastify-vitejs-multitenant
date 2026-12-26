export function renderMaintenancePartAccountMappings({ api, actor, element, field, button, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/maintenance/part-account-mappings';
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  const filters = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar mapeamentos', 'secondary');
  submit.type = 'submit';
  const statusField = field('status', 'Situação do mapeamento', { choices: [['', 'Todos'], ...Object.entries(labels)], optional: true });
  filters.append(statusField, submit);
  details.append(element('summary', 'Mapeamento contábil de peças de manutenção'), filters, output);

  async function load() {
    if (submit.disabled) return;
    const status = new FormData(filters).get('status');
    const query = status ? `?${new URLSearchParams({ status })}` : '';
    submit.disabled = true;
    output.textContent = 'Consultando mapeamentos…';
    try {
      const { mappings, truncated } = await api(path + query);
      output.replaceChildren();
      if (actor.role === 'accounting_manager') output.append(button('Propor mapeamento', () => openOperationalForm(
        'Propor mapeamento de peças', path, [
          { name: 'currency', label: 'Código da moeda', options: { value: 'BRL', maxLength: 3 } },
          { name: 'debitAccount', label: 'Código da conta de despesa', options: { maxLength: 40 } },
          { name: 'creditAccount', label: 'Código da conta de ativo', options: { maxLength: 40 } }, reason,
        ], 'Selecione códigos ativos e postáveis do plano de contas. A aprovação define as contas da prévia para a moeda na filial.')));
      const rows = mappings.map(mapping => {
        const controls = element('div', undefined, 'filter');
        if (actor.role === 'controller' && mapping.status === 'PENDING' && mapping.createdBy !== actor.id) {
          for (const [decision, label] of [['approve', 'Aprovar'], ['reject', 'Rejeitar']]) {
            controls.append(button(label, () => openOperationalForm(`${label} mapeamento`,
              `${path}/${encodeURIComponent(mapping.id)}/review`, [reason], '', { decision })));
          }
        }
        return [mapping.currency, mapping.debitAccount, mapping.creditAccount, labels[mapping.status],
          activityDate(mapping.reviewedAt ?? mapping.createdAt), mapping.reviewReason ?? mapping.reason, controls];
      });
      output.append(rows.length ? makeTable(['Moeda', 'Débito', 'Crédito', 'Situação', 'Data', 'Justificativa', 'Ações'], rows)
        : element('p', 'Nenhum mapeamento neste recorte da filial.'));
      if (truncated) output.append(element('p', 'Exibindo os mapeamentos mais recentes.'));
      const download = element('a', 'Baixar mapeamentos do recorte em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      output.append(download);
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  }
  filters.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });
  details.addEventListener('toggle', () => {
    if (details.open && !loaded) void load();
  });
  return details;
}
