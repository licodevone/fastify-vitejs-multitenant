const backtestPath = "/api/planning/demand-forecast/backtest";

export function renderDemandBacktest({ api, element, field, makeTable }) {
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Avaliar histórico", "secondary");
  submit.type = "submit";
  const current = new Date();
  const lastMonth = new Date(Date.UTC(current.getFullYear(), current.getMonth() - 1, 1)).toISOString().slice(0, 7);
  const method = field("method", "Método avaliado", { choices: [["MEAN_MONTHLY_SHIPMENTS", "Média dos últimos meses"],
    ["SEASONAL_MONTHLY_SHIPMENTS", "Mesmo mês em anos anteriores"]] });
  const months = field("months", "Meses do histórico", { type: "number", min: 1, max: 12, value: 3 });
  const years = field("years", "Anos do histórico", { type: "number", min: 2, max: 5, value: 3 });
  function selectMethod() {
    const seasonal = method.querySelector("select").value === "SEASONAL_MONTHLY_SHIPMENTS";
    years.hidden = years.querySelector("input").disabled = !seasonal;
    months.hidden = months.querySelector("input").disabled = seasonal;
  }
  method.addEventListener("change", selectMethod);
  selectMethod();
  form.append(field("sku", "SKU avaliado", { maxLength: 80 }), field("throughMonth", "Último mês avaliado", { type: "month", value: lastMonth }),
    field("evaluationMonths", "Quantidade de meses avaliados", { type: "number", min: 1, max: 12, value: 6 }), method, months, years, submit);
  const statuses = { COMPARED: "Comparado", NO_ACTUAL: "Sem expedição registrada no mês",
    NO_DATA: "Sem expedições no histórico", INSUFFICIENT_HISTORY: "Histórico sazonal insuficiente" };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = "Avaliando previsões…";
    const params = new URLSearchParams(new FormData(form));
    params.set("includeTraining", "true");
    try {
      const { backtest } = await api(`${backtestPath}?${params}`);
      const { summary, unit, rows } = backtest;
      const comparison = `${summary.comparedMonths} de ${backtest.evaluationMonths} meses com previsão e expedição comparáveis.`;
      output.replaceChildren(element("h4", `${backtest.sku} · ${unit}`), element("p", comparison));
      if (summary.comparedMonths) output.append(element("p", `Soma dos erros absolutos de ${summary.absoluteErrorQuantity} ${unit}. Diferença líquida de ${summary.signedErrorQuantity} ${unit}.`));
      output.append(makeTable(["Mês", "Previsão", "Expedido", "Diferença", "Erro absoluto", "Situação", "Histórico utilizado"], rows.map(row => {
        const details = element("details");
        details.append(element("summary", `${row.training.usablePeriods} de ${row.training.history.length} meses utilizados`),
          element("p", `Total do histórico: ${row.training.totalShippedQuantity} ${unit}.`),
          makeTable(["Mês anterior", "Expedições no cálculo"], row.training.history.map(sample =>
            [sample.month, sample.shippedQuantity ?? "Sem registro"])));
        return [row.month, row.forecastQuantity ?? "—", row.actualQuantity ?? "—", row.signedErrorQuantity ?? "—",
          row.absoluteErrorQuantity ?? "—", statuses[row.status], details];
      })));
      const download = element("a", "Exportar avaliação em JSON");
      download.href = `${backtestPath}/export?${params}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  section.append(element("h3", "Avaliação histórica da previsão"),
    element("p", "Cada previsão usa somente meses anteriores ao mês avaliado. A diferença é a previsão menos o volume expedido."), form, output);
  return section;
}
