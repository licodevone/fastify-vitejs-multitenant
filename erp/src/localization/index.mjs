export const CAPABILITIES = Object.freeze([
  "taxIdentifier", "taxDetermination", "fiscalDocument", "reporting",
  "payroll", "payments", "dataRequirements",
]);

const environments = ["sandbox", "production"];
const lifecycles = ["draft", "approved", "active"];
const ruleDimensions = ["regime", "operation", "entityId"];

export class LocalizationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LocalizationError";
    this.code = code;
    this.statusCode = code === "INVALID_LOCALIZATION" ? 400 : 422;
  }
}

function validate(condition, message) {
  if (!condition) throw new LocalizationError("INVALID_LOCALIZATION", message);
}

function isText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isJurisdiction(country, value) {
  return isText(value) && (value === country || value.startsWith(country + "-"));
}

function includesDate(date, start, end) {
  return start <= date && (end == null || date < end);
}

function matchesContext(rule, request) {
  return rule.capability === request.capability && rule.country === request.country &&
    rule.environment === request.environment &&
    rule.jurisdictions.every((jurisdiction) => request.jurisdictions.includes(jurisdiction)) &&
    ruleDimensions.every((key) => rule[key] == null || rule[key] === request[key]);
}

function moreSpecific(candidate, reference) {
  const atLeastAsSpecific = reference.jurisdictions.every((value) => candidate.jurisdictions.includes(value)) &&
    ruleDimensions.every((key) => reference[key] == null || reference[key] === candidate[key]);
  const strictlyMoreSpecific = candidate.jurisdictions.length > reference.jurisdictions.length ||
    ruleDimensions.some((key) => candidate[key] != null && reference[key] == null);
  return atLeastAsSpecific && strictlyMoreSpecific;
}

function validateContext(value, rule = false) {
  validate(value && typeof value === "object", "Contexto de localização obrigatório.");
  validate(/^[A-Z]{2}$/.test(value.country ?? ""), "País de duas letras obrigatório.");
  validate(CAPABILITIES.includes(value.capability), "Capacidade de localização inválida.");
  validate(environments.includes(value.environment), "Ambiente de localização inválido.");
  validate(Array.isArray(value.jurisdictions) &&
    value.jurisdictions.every((item) => isJurisdiction(value.country, item)) &&
    new Set(value.jurisdictions).size === value.jurisdictions.length,
  "A lista de jurisdições deve ser única e pertencer ao país informado.");
  validate(ruleDimensions.every((key) => (rule && value[key] == null) || isText(value[key])),
    "Regime, operação e entidade legal devem ser identificados.");
}

function normalizeRule(value) {
  validateContext(value, true);
  validate(isText(value.id) && isText(value.version) && isText(value.layoutVersion), "Regra, versão e leiaute obrigatórios.");
  validate(typeof value.apply === "function", "A regra exige função de cálculo ou validação.");
  validate(isIsoDate(value.effectiveFrom) && (value.effectiveUntil == null ||
    isIsoDate(value.effectiveUntil) && value.effectiveFrom < value.effectiveUntil),
  "Vigência inválida. Informe início inclusivo e fim exclusivo.");
  validate(lifecycles.includes(value.lifecycle) && ["synthetic", "official"].includes(value.source?.kind) &&
    isText(value.source.reference), "Status, natureza e referência da fonte obrigatórios.");
  validate(value.source.kind !== "synthetic" || value.environment === "sandbox",
    "Regra sintética permitida apenas em homologação.");
  validate(value.lifecycle === "draft" || isText(value.review?.approvedBy) && isIsoDate(value.review?.approvedOn),
    "Revisão com responsável e data obrigatória para regras aprovadas ou ativas.");
  validate(value.lifecycle !== "active" || isIsoDate(value.adoptedFrom),
    "Informe a data de adoção para ativar a regra.");
  if (value.adoptedFrom != null) {
    validate(isIsoDate(value.adoptedFrom) && (value.effectiveUntil == null || value.adoptedFrom < value.effectiveUntil),
      "A adoção deve ocorrer antes do término da vigência.");
  }
  validate(value.lifecycle !== "active" || value.review.approvedOn <= value.adoptedFrom,
    "A revisão deve ocorrer antes ou na data da adoção.");

  return Object.freeze({
    ...value,
    jurisdictions: Object.freeze([...value.jurisdictions].sort()),
    source: Object.freeze({ kind: value.source.kind, reference: value.source.reference }),
    review: value.review == null ? null : Object.freeze({ ...value.review }),
  });
}

function validateRequest(request) {
  validateContext(request);
  validate(isIsoDate(request.taxDate), "A data do fato gerador deve estar no formato AAAA-MM-DD.");
  validate(request.evaluationDate == null || isIsoDate(request.evaluationDate),
    "A data de avaliação deve estar no formato AAAA-MM-DD.");
}

function describeRule({ apply, ...rule }) {
  return { ...rule };
}

function recordValue(value) {
  const serialized = JSON.stringify(value);
  validate(serialized !== undefined, "Entrada e resultado da localização devem ser objetos JSON serializáveis.");
  return JSON.parse(serialized);
}

export class LocalizationRegistry {
  #rules;

  constructor({ rules = [] } = {}) {
    this.#rules = rules.map(normalizeRule);
    const identifiers = this.#rules.map(({ id, version }) => JSON.stringify([id, version]));
    validate(new Set(identifiers).size === identifiers.length, "Versão de regra duplicada.");
  }

  #resolve(request, simulation, simulationRule) {
    validateRequest(request);
    if (simulation) {
      validate(request.environment === "sandbox", "Simulações são permitidas apenas em homologação.");
    }
    if (simulationRule != null) {
      validate(simulation && isText(simulationRule.id) && isText(simulationRule.version),
        "A escolha explícita da regra exige simulação, código e versão.");
    }
    const evaluationDate = request.evaluationDate ?? request.taxDate;
    const matches = this.#rules.filter((rule) => matchesContext(rule, request) &&
      includesDate(request.taxDate, rule.effectiveFrom, rule.effectiveUntil) &&
      (simulationRule == null || rule.id === simulationRule.id && rule.version === simulationRule.version) &&
      (simulation ? rule.lifecycle !== "draft" : rule.lifecycle === "active" && evaluationDate >= rule.adoptedFrom));

    if (!matches.length) {
      throw new LocalizationError("LOCALIZATION_MISSING", "Operação sem regra de localização vigente para o contexto.");
    }
    const winners = matches.filter((rule) => !matches.some((other) => moreSpecific(other, rule)));
    if (winners.length !== 1) {
      throw new LocalizationError("LOCALIZATION_AMBIGUOUS", "Mais de uma regra vigente tem precedência para o contexto.");
    }
    return winners[0];
  }

  resolve(request, { simulation = false, simulationRule } = {}) {
    return describeRule(this.#resolve(request, simulation, simulationRule));
  }

  history(ruleId) {
    return this.#rules.filter((rule) => rule.id === ruleId)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.version.localeCompare(b.version))
      .map(describeRule);
  }

  async execute(request, input, { simulation = false, simulationRule } = {}) {
    const rule = this.#resolve(request, simulation, simulationRule);
    const context = recordValue(request);
    const recordedInput = recordValue(input);
    const output = recordValue(await rule.apply(recordValue(recordedInput), recordValue(context)));
    return {
      context, input: recordedInput, output, rule: describeRule(rule), simulation,
    };
  }

  async replay(trace) {
    validateRequest(trace?.context);
    validate(isText(trace.rule?.id) && isText(trace.rule?.version), "Rastreabilidade exige código e versão da regra.");
    const rule = this.#rules.find(({ id, version }) => id === trace.rule?.id && version === trace.rule?.version);
    if (rule === undefined) {
      throw new LocalizationError("LOCALIZATION_HISTORY_MISSING", "A versão histórica da regra não está carregada.");
    }
    validate(matchesContext(rule, trace.context) &&
      includesDate(trace.context.taxDate, rule.effectiveFrom, rule.effectiveUntil) &&
      rule.layoutVersion === trace.rule.layoutVersion,
    "A regra registrada não corresponde ao contexto histórico.");
    return recordValue(await rule.apply(recordValue(trace.input), recordValue(trace.context)));
  }
}

export { isValidBrazilianCnpj, normalizeBrazilianCnpj } from "./brasil.mjs";
export { syntheticRules } from "./synthetic.mjs";
