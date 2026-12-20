import assert from "node:assert/strict";
import test from "node:test";
import { isValidBrazilianCnpj, normalizeBrazilianCnpj, LocalizationRegistry, syntheticRules } from "./index.mjs";

const context = {
  capability: "taxDetermination",
  country: "XZ",
  jurisdictions: ["XZ", "XZ-1"],
  regime: "standard",
  operation: "domesticGoodsPurchase",
  taxDate: "2026-07-01",
  environment: "sandbox",
  entityId: "entity-a",
};

test("resolve duas localizações e reproduz o cálculo da versão histórica", async () => {
  const registry = new LocalizationRegistry({ rules: syntheticRules });
  const input = { baseMinor: 12345 };
  const trace = await registry.execute(context, input);
  assert.equal(trace.rule.version, "1");
  assert.equal(trace.output.taxMinor, 648);
  assert.equal(trace.output.synthetic, true);
  assert.equal(trace.rule.source.kind, "synthetic");
  assert.equal(registry.resolve({ ...context, taxDate: "2027-01-01" }).version, "2");
  assert.deepEqual(await registry.replay(trace), trace.output);
  assert.deepEqual(registry.history("xz-goods-purchase").map(({ version }) => version), ["1", "2"]);
  const second = await registry.execute({ ...context, country: "XY", jurisdictions: ["XY"] }, input);
  assert.equal(second.output.taxMinor, 463);
});

test("prefere o recorte mais específico e rejeita regras incomparáveis", () => {
  const rule = { ...syntheticRules[0], id: "xz-regional", jurisdictions: ["XZ", "XZ-1"] };
  const byEntity = { ...syntheticRules[0], id: "xz-entity", entityId: "entity-a" };
  const regional = new LocalizationRegistry({ rules: [...syntheticRules, rule] });
  assert.equal(regional.resolve(context).id, "xz-regional");
  const ambiguous = new LocalizationRegistry({ rules: [...syntheticRules, rule, byEntity] });
  assert.throws(() => ambiguous.resolve(context), { code: "LOCALIZATION_AMBIGUOUS" });
});

test("bloqueia ausência, datas inválidas e regras sintéticas em produção", () => {
  const registry = new LocalizationRegistry({ rules: syntheticRules });
  assert.throws(() => registry.resolve({ ...context, capability: "fiscalDocument" }), { code: "LOCALIZATION_MISSING" });
  assert.throws(() => registry.resolve({ ...context, taxDate: "2026-02-30" }), { code: "INVALID_LOCALIZATION" });
  assert.throws(() => registry.resolve({ ...context, taxDate: "2025-12-31" }), { code: "LOCALIZATION_MISSING" });
  assert.throws(() => new LocalizationRegistry({ rules: [{ ...syntheticRules[0], environment: "production" }] }),
    { code: "INVALID_LOCALIZATION" });
});

test("separa vigência, data de adoção e revisão de simulação", () => {
  const approved = { ...syntheticRules[0], lifecycle: "approved" };
  const pending = new LocalizationRegistry({ rules: [approved] });
  assert.throws(() => pending.resolve(context), { code: "LOCALIZATION_MISSING" });
  assert.equal(pending.resolve(context, { simulation: true }).id, approved.id);
  assert.throws(() => pending.resolve({ ...context, environment: "production" }, { simulation: true }),
    { code: "INVALID_LOCALIZATION" });
  const adoption = new LocalizationRegistry({ rules: [{ ...syntheticRules[0], adoptedFrom: "2026-07-15" }] });
  assert.throws(() => adoption.resolve(context), { code: "LOCALIZATION_MISSING" });
  assert.equal(adoption.resolve({ ...context, evaluationDate: "2026-07-15" }).id, approved.id);
});

test("simula uma revisão aprovada em paralelo à versão ativa", async () => {
  const candidate = { ...syntheticRules[0], version: "prospectiva", lifecycle: "approved" };
  const registry = new LocalizationRegistry({ rules: [...syntheticRules, candidate] });
  assert.equal(registry.resolve(context).version, "1");
  assert.throws(() => registry.resolve(context, { simulation: true }), { code: "LOCALIZATION_AMBIGUOUS" });
  const simulationRule = { id: candidate.id, version: candidate.version };
  assert.throws(() => registry.resolve(context, { simulationRule }), { code: "INVALID_LOCALIZATION" });
  const trace = await registry.execute(context, { baseMinor: 10000 }, { simulation: true, simulationRule });
  assert.equal(trace.rule.version, "prospectiva");
  assert.equal(trace.simulation, true);
});

test("valida os dígitos do CNPJ nas formas tradicionais, alfanumérica e mascarada", () => {
  assert.equal(isValidBrazilianCnpj("04.252.011/0001-10"), true);
  assert.equal(isValidBrazilianCnpj("12.ABC.345/01DE-35"), true);
  assert.equal(isValidBrazilianCnpj("12abc34501de35"), true);
  assert.equal(normalizeBrazilianCnpj("04.252.011/0001-10"), "04252011000110");
  for (const value of [null, 4252011000110, "00000000000000", "12ABC34501DE34", "12A.BC345/01DE-35", "12ABC34501DÉ35"]) {
    assert.equal(isValidBrazilianCnpj(value), false);
  }
});
