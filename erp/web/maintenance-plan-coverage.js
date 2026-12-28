const labels = { ACTIVE_PLAN: 'Com plano ativo', PAUSED_ONLY: 'Apenas planos pausados', NO_PLAN: 'Sem plano' };
const path = '/api/maintenance/plans/coverage';

export function renderMaintenancePlanCoverage({ api, element, field, makeTable }) {
  const section = element('details', undefined, 'accounting-section');
  const form = element('form', undefined, 'filter');
  const submit = element('button', 'Consultar cobertura', 'secondary');
  submit.type = 'submit';
  form.append(field('status', 'Situação dos planos', {
    optional: true, choices: [['', 'Todas'], ...Object.entries(labels)],
  }), field('dueOnly', 'Geração de ordens', { optional: true, choices: [['', 'Todos os ativos'], ['1', 'Com ordem a gerar']] }),
  field('dueWithinDays', 'Prazo dos planos em até (dias, inclui vencidos)', { type: 'number', optional: true, min: 0, max: 365 }), submit);
  const output = element('div');
  output.setAttribute('aria-live', 'polite');
  let loaded = false;

  function readFilters() {
    return new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
  }

  async function load(params = readFilters()) {
    if (submit.disabled) return;
    submit.disabled = true;
    output.textContent = 'Consultando ativos da filial…';
    try {
      const query = params.size ? `?${params}` : '';
      const { summary, assets, filteredCount, nextCursor, dueWithinDays } = await api(path + query);
      output.replaceChildren(element('p', `${summary.total} ativos cadastrados na filial · ${summary.activePlan} com plano ativo · ${summary.pausedOnly} apenas com planos pausados · ${summary.noPlan} sem plano`));
      const showHorizon = dueWithinDays !== undefined;
      output.append(assets.length ? makeTable(['Ativo', 'Cobertura', 'Planos ativos', 'Planos pausados', 'Primeiro prazo ativo',
        ...(showHorizon ? ['Planos com prazo no horizonte'] : [])], assets.map(row => [
        `${row.assetCode} · ${row.assetName}`, labels[row.status], row.activePlans, row.pausedPlans,
        row.nextDueOn ? `${row.nextDueOn}${row.hasDueActivePlan ? ' · Ordem a gerar' : ''}` : '—',
        ...(showHorizon ? [row.horizonPlanCount] : []),
      ])) : element('p', 'Nenhum ativo na situação consultada.'));
      if (filteredCount !== undefined) output.append(element('p', `${filteredCount} ativos no recorte.`));
      const download = element('a', 'Baixar cobertura em JSON', 'secondary');
      download.href = `${path}/export${query}`;
      download.download = 'cobertura-planos-manutencao.json';
      output.append(download);
      if (params.has('cursor')) {
        const first = element('button', 'Primeira página', 'secondary');
        first.addEventListener('click', () => {
          const selection = new URLSearchParams(params);
          selection.delete('cursor');
          void load(selection);
        });
        output.append(first);
      }
      if (nextCursor) {
        const next = element('button', 'Próxima página', 'secondary');
        next.addEventListener('click', () => {
          const selection = new URLSearchParams(params);
          selection.set('cursor', nextCursor);
          void load(selection);
        });
        output.append(next);
      }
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
