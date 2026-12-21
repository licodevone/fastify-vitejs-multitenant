const labels = { ACTIVE_PLAN: 'Com plano ativo', PAUSED_ONLY: 'Apenas planos pausados', NO_PLAN: 'Sem plano' };
const path = '/api/maintenance/plans/coverage';

export function renderMaintenancePlanCoverage({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar cobertura', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação dos planos', {
    optional: true, choices: [['', 'Todas'], ...Object.entries(labels)],
  }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  async function load() {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ativos da filial…';
    try {
      const status = new FormData(form).get('status');
      const query = status ? '?' + new URLSearchParams({ status }) : '';
      const { summary, assets, truncated } = await api(path + query);
      output.replaceChildren(element('p', `${summary.total} ativos cadastrados na filial · ${summary.activePlan} com plano ativo · ${summary.pausedOnly} apenas com planos pausados · ${summary.noPlan} sem plano`));
      output.append(assets.length ? makeTable(['Ativo', 'Cobertura', 'Planos ativos', 'Planos pausados', 'Primeiro prazo ativo'], assets.map(row => [
        `${row.assetCode} · ${row.assetName}`, labels[row.status], row.activePlans, row.pausedPlans,
        row.nextDueOn ? `${row.nextDueOn}${row.hasDueActivePlan ? ' · Ordem a gerar' : ''}` : '—',
      ])) : element('p', 'Nenhum ativo na situação consultada.'));
      if (truncated) output.append(element('p', 'Exibindo os primeiros 100 ativos. Use o filtro para refinar a consulta.'));
      const download = element('a', 'Baixar cobertura em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'cobertura-planos-manutencao.json';
      output.append(download);
      loaded = true;
    } catch (error) {
      output.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }
  section.addEventListener('toggle', () => { if (section.open && !loaded) void load(); });
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  section.append(element('summary', 'Cobertura de manutenção preventiva'), form, output);
  return section;
}
