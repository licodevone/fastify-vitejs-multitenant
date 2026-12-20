import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const dayMillis = 86_400_000;
const maxQuantity = BigInt(Number.MAX_SAFE_INTEGER);
const maxPeriods = 50_000;
const maxSources = 200_000;

function invalid(message) {
  fail(400, message, 'INVALID_MATERIAL_PLAN');
}

function exact(value) {
  if (value > maxQuantity) fail(422, 'A quantidade agregada excede o limite inteiro do planeamento.', 'MATERIAL_QUANTITY_OVERFLOW');
  return Number(value);
}

function count(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid(`Informe ${label} como inteiro a partir de ${minimum}.`);
  return BigInt(value);
}

function label(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) invalid(`Informe ${name} em até 120 caracteres.`);
  return value.trim();
}

function date(value, name) {
  if (!isBusinessDate(value)) invalid(`Informe ${name} no formato AAAA-MM-DD.`);
  return value;
}

function records(value, name) {
  if (!Array.isArray(value) || value.some(row => row === null || Array.isArray(row) || typeof row !== 'object')) {
    invalid(`Informe uma lista de objetos para ${name}.`);
  }
  return value;
}

function unique(rows, name, parse) {
  const parsed = new Map();
  for (const row of records(rows, name)) {
    const sku = label(row.sku, 'o SKU');
    if (parsed.has(sku)) invalid(`SKU repetido em ${name}: ${sku}.`);
    parsed.set(sku, parse(row));
  }
  return parsed;
}

function revision(row) {
  if (row.components?.length === 0) invalid('Cada estrutura de fabrico deve conter pelo menos um componente.');
  return {
    outputQuantity: count(row.outputQuantity ?? 1, 'a saída por lote', 1),
    components: unique(row.components, 'os componentes', component => count(component.quantity, 'a quantidade do componente', 1)),
  };
}

function planOrder(skus, boms) {
  const inDegree = new Map([...skus].map(sku => [sku, 0]));
  for (const { components } of boms.values()) {
    for (const childSku of components.keys()) inDegree.set(childSku, inDegree.get(childSku) + 1);
  }
  const toVisit = [...skus].sort().filter(sku => inDegree.get(sku) === 0);
  for (let index = 0; index < toVisit.length; index += 1) {
    const bom = boms.get(toVisit[index]);
    if (!bom) continue;
    for (const childSku of [...bom.components.keys()].sort()) {
      const count = inDegree.get(childSku) - 1;
      inDegree.set(childSku, count);
      if (count === 0) toVisit.push(childSku);
    }
  }
  if (toVisit.length !== skus.size) fail(422, 'As estruturas de fabrico contêm uma dependência circular.', 'MATERIAL_BOM_CYCLE');
  return toVisit;
}

function releaseOn(dueDate, leadTimeDays) {
  const timestamp = Date.parse(`${dueDate}T00:00:00Z`) - Number(leadTimeDays) * dayMillis;
  const release = new Date(timestamp);
  if (!Number.isFinite(release.valueOf())) invalid('A data de liberação calculada está fora do intervalo suportado.');
  return date(release.toISOString().split('T')[0], 'a data de liberação calculada');
}

export function planMaterialRequirements(input) {
  if (input === null || Array.isArray(input) || typeof input !== 'object') invalid('Informe os dados do planeamento.');
  const { asOf, demands, stock = [], boms = [], policies = [], scheduledReceipts = [] } = input;
  date(asOf, 'a data-base');
  const balances = unique(stock, 'o estoque', row => {
    const onHand = count(row.onHand, 'o estoque físico');
    const reserved = count(row.reserved ?? 0, 'o estoque reservado');
    if (reserved > onHand) invalid('O estoque reservado excede o estoque físico.');
    return onHand - reserved;
  });
  const structures = unique(boms, 'as estruturas de fabrico', revision);
  const rules = unique(policies, 'as políticas', row => ({
    safetyStock: count(row.safetyStock ?? 0, 'o estoque de segurança'),
    leadTimeDays: count(row.leadTimeDays ?? 0, 'o prazo de reposição em dias'),
  }));
  const schedules = new Map();
  let periodCount = 0;
  let sourceCount = 0;

  function bucket(sku, day) {
    if (!schedules.has(sku)) schedules.set(sku, new Map());
    const schedule = schedules.get(sku);
    if (!schedule.has(day)) {
      periodCount += 1;
      if (periodCount > maxPeriods) fail(422, 'O plano excede o limite de períodos por SKU.', 'MATERIAL_PLAN_LIMIT');
      schedule.set(day, { demand: 0n, receipts: 0n, sources: [], receiptSources: [] });
    }
    return schedule.get(day);
  }

  function appendSource(sources, source) {
    sourceCount += 1;
    if (sourceCount > maxSources) fail(422, 'O plano excede o limite de origens rastreáveis.', 'MATERIAL_PLAN_LIMIT');
    sources.push(source);
  }

  for (const [index, row] of records(demands, 'as demandas').entries()) {
    const day = bucket(label(row.sku, 'o SKU'), date(row.dueDate, 'a data da demanda'));
    const quantity = count(row.quantity, 'a quantidade demandada', 1);
    day.demand += quantity;
    appendSource(day.sources, { type: 'DEMAND', reference: row.reference === undefined ? `D-${index + 1}` : label(row.reference, 'a referência'), quantity: exact(quantity) });
  }
  for (const [index, row] of records(scheduledReceipts, 'os recebimentos programados').entries()) {
    const dueDate = date(row.dueDate, 'a data do recebimento programado');
    if (dueDate < asOf) invalid('Recebimentos programados anteriores à data-base precisam ser reconciliados com o saldo inicial.');
    const day = bucket(label(row.sku, 'o SKU'), dueDate);
    const quantity = count(row.quantity, 'a quantidade do recebimento', 1);
    day.receipts += quantity;
    appendSource(day.receiptSources, { reference: row.reference === undefined ? `R-${index + 1}` : label(row.reference, 'a referência'), quantity: exact(quantity) });
  }
  for (const [sku, { safetyStock }] of rules) {
    if (safetyStock > 0n) bucket(sku, asOf);
  }

  const skus = new Set([...schedules.keys(), ...structures.keys()]);
  for (const { components } of structures.values()) {
    for (const sku of components.keys()) skus.add(sku);
  }
  const suggestions = [];
  const items = [];

  for (const sku of planOrder(skus, structures)) {
    const schedule = schedules.get(sku);
    if (!schedule) continue;
    const bom = structures.get(sku);
    const { safetyStock, leadTimeDays } = rules.get(sku) ?? { safetyStock: 0n, leadTimeDays: 0n };
    const openingAvailable = balances.get(sku) ?? 0n;
    let available = openingAvailable;
    const periods = [];
    for (const dueDate of [...schedule.keys()].sort()) {
      const { demand, receipts, sources, receiptSources } = schedule.get(dueDate);
      const target = dueDate < asOf ? 0n : safetyStock;
      const starting = available;
      const projected = available + receipts - demand;
      const shortage = projected < target ? target - projected : 0n;
      let planned = 0n;

      if (shortage > 0n) {
        const lot = bom?.outputQuantity ?? 1n;
        const batches = (shortage + lot - 1n) / lot;
        planned = batches * lot;
        const releaseDate = releaseOn(dueDate, leadTimeDays);
        suggestions.push({
          sku, action: bom ? 'MANUFACTURE' : 'PURCHASE', quantity: exact(planned),
          dueDate, releaseDate, late: releaseDate < asOf, grossDemand: exact(demand),
          availableBeforeDemand: exact(starting + receipts), safetyStock: exact(target), sources,
        });
        if (bom) {
          for (const [childSku, perBatch] of [...bom.components].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
            const child = bucket(childSku, releaseDate);
            const quantity = batches * perBatch;
            child.demand += quantity;
            appendSource(child.sources, { type: 'MANUFACTURE', parentSku: sku, parentDueDate: dueDate, quantity: exact(quantity) });
          }
        }
      }

      available = projected + planned;
      periods.push({
        dueDate, startingAvailable: exact(starting), demand: exact(demand), scheduledReceipts: exact(receipts),
        plannedReceipts: exact(planned), endingAvailable: exact(available), sources, receiptSources,
      });
    }
    items.push({ sku, openingAvailable: exact(openingAvailable), periods });
  }

  return { asOf, suggestions, items };
}
