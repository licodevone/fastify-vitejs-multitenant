export function renderMaintenancePartAccountMappings({ api, actor, element, button, makeTable, openOperationalForm, activityDate }) {
  const path = '/api/maintenance/part-account-mappings';
  const details = element('details', undefined, 'accounting-section');
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  const labels = { PENDING: 'Em revisão', APPROVED: 'Aprovado', REJECTED: 'Rejeitado' };
  const reason = { name: 'reason', label: 'Justificativa', options: { maxLength: 400 } };
  let loaded = false;
  let loading = false;
  details.append(element('summary', 'Mapeamento contábil de peças de manutenção'), output);

  details.addEventListener('toggle', async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    output.textContent = 'Consultando mapeamentos…';
    try {
      const { mappings, truncated } = await api(path);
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
        : element('p', 'Nenhum mapeamento registrado nesta filial.'));
      if (truncated) output.append(element('p', 'Exibindo os mapeamentos mais recentes.'));
      loaded = true;
    } catch (error) { output.textContent = error.message; }
    finally { loading = false; }
  });
  return details;
}
