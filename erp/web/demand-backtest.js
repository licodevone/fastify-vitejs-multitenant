const backtestPath = "/api/planning/demand-forecast/backtest";
const methodLabels = { MEAN_MONTHLY_SHIPMENTS: "Média dos últimos meses", SEASONAL_MONTHLY_SHIPMENTS: "Mesmo mês em anos anteriores" };

export function renderDemandBacktest({ api, element, field, makeTable }) {
  const section = element("section", undefined, "accounting-section");
  const form = element("form", undefined, "filter");
  const output = element("div");
  output.setAttribute("aria-live", "polite");
  const submit = element("button", "Avaliar histórico", "secondary");
  submit.type = "submit";
  const current = new Date();
  const lastMonth = new Date(Date.UTC(current.getFullYear(), current.getMonth() - 1, 1)).toISOString().slice(0, 7);
  const method = field("method", "Método avaliado", { choices: [...Object.entries(methodLabels), ["COMPARE", "Comparar os dois métodos"]] });
  const months = field("months", "Meses do histórico", { type: "number", min: 1, max: 12, value: 3 });
  const years = field("years", "Anos do histórico", { type: "number", min: 2, max: 5, value: 3 });
  const horizon = field("evaluationMonths", "Quantidade de meses avaliados", { type: "number", min: 1, max: 12, value: 6 });
  const minimum = field("minComparableMonths", "Mínimo de meses comparáveis para decidir", { type: "number", min: 1, max: 6, value: 1 });
  const horizonInput = horizon.querySelector("input");
  const minimumInput = minimum.querySelector("input");
  horizonInput.addEventListener("input", () => { minimumInput.max = horizonInput.value || "12"; });
  function selectMethod() {
    const selected = method.querySelector("select").value;
    years.hidden = years.querySelector("input").disabled = selected === "MEAN_MONTHLY_SHIPMENTS";
    months.hidden = months.querySelector("input").disabled = selected === "SEASONAL_MONTHLY_SHIPMENTS";
    minimum.hidden = minimumInput.disabled = selected !== "COMPARE";
  }
  method.addEventListener("change", selectMethod);
  selectMethod();
  form.append(field("sku", "SKU avaliado", { maxLength: 80 }), field("throughMonth", "Último mês avaliado", { type: "month", value: lastMonth }),
    horizon, method, months, years, minimum, submit);
  const statuses = { COMPARED: "Comparado", NO_ACTUAL: "Sem expedição registrada no mês",
    NO_DATA: "Sem expedições no histórico", INSUFFICIENT_HISTORY: "Histórico sazonal insuficiente" };
  function showComparison({ sku, unit, summary, relativeErrors, rows, evaluationMonths }) {
    const decisions = {
      NO_COMMON_MONTHS: "Nenhum mês permite comparar os dois métodos.",
      INSUFFICIENT_COMMON_MONTHS: `A decisão exige pelo menos ${summary.minComparableMonths} meses comparáveis.`,
      TIE: "Os dois métodos tiveram a mesma soma de erros absolutos.",
      PREFERRED: `Menor erro absoluto no recorte comum · ${methodLabels[summary.preferredMethod]}.`,
    };
    const result = row => row.forecastQuantity ?? statuses[row.status];
    output.replaceChildren(element("h4", `${sku} · ${unit}`), element("p", decisions[summary.decision]),
      element("p", `${summary.comparedMonths} de ${evaluationMonths} meses usados na comparação dos erros.`));
    if (summary.comparedMonths) {
      const percent = value => value === null ? "—" : `${value.replace('.', ',')}%`;
      output.append(element("p", `Volume expedido nos meses comparáveis: ${relativeErrors.actualVolume} ${unit}.`),
        makeTable(["Método", `Soma dos erros absolutos (${unit})`, "Erro absoluto ponderado", "Viés"], [
          [methodLabels.MEAN_MONTHLY_SHIPMENTS, summary.rollingAbsoluteErrorQuantity,
            percent(relativeErrors.rolling.weightedAbsoluteErrorPercent), percent(relativeErrors.rolling.biasPercent)],
          [methodLabels.SEASONAL_MONTHLY_SHIPMENTS, summary.seasonalAbsoluteErrorQuantity,
            percent(relativeErrors.seasonal.weightedAbsoluteErrorPercent), percent(relativeErrors.seasonal.biasPercent)],
        ]));
    }
    output.append(makeTable(["Mês", "Expedido", "Previsão recente", "Previsão sazonal", "Usado na comparação"],
      rows.map(row => [row.month, row.actualQuantity ?? "—", result(row.rolling), result(row.seasonal), row.comparable ? "Sim" : "Não"])));
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    output.textContent = "Avaliando previsões…";
    const params = new URLSearchParams(new FormData(form));
    const compare = params.get("method") === "COMPARE";
    const path = compare ? `${backtestPath}/comparison` : backtestPath;
    if (compare) {
      params.delete("method");
      params.set("metrics", "1");
    }
    else params.set("includeTraining", "true");
    try {
      const { backtest, comparison } = await api(`${path}?${params}`);
      if (compare) showComparison(comparison);
      else showBacktest(backtest);
      const download = element("a", "Exportar avaliação em JSON");
      download.href = `${path}/export?${params}`;
      output.append(download);
    } catch (error) { output.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  function showBacktest(backtest) {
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
  }
  section.append(element("h3", "Avaliação histórica da previsão"),
    element("p", "Cada previsão usa somente meses anteriores ao mês avaliado. A diferença é a previsão menos o volume expedido."), form, output);
  return section;
}
