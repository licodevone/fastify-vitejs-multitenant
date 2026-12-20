function assessSyntheticTax(rateBasisPoints, currency) {
  return ({ baseMinor }) => {
    if (!Number.isSafeInteger(baseMinor) || baseMinor < 0) {
      throw Object.assign(new Error("Informe uma base não negativa em unidades monetárias mínimas."), { statusCode: 400 });
    }
    const taxMinor = Number((BigInt(baseMinor) * BigInt(rateBasisPoints) + 5000n) / 10000n);
    return { currency, baseMinor, rateBasisPoints, taxMinor, synthetic: true };
  };
}

const fixture = Object.freeze({
  capability: "taxDetermination",
  operation: "domesticGoodsPurchase",
  regime: "standard",
  environment: "sandbox",
  lifecycle: "active",
  source: Object.freeze({ kind: "synthetic", reference: "Fixture sintética de homologação ERP" }),
  review: Object.freeze({ approvedBy: "fixture-reviewer", approvedOn: "2025-12-01" }),
  layoutVersion: "simulation-1",
});

export const syntheticRules = Object.freeze([
  Object.freeze({
    ...fixture,
    id: "xz-goods-purchase",
    version: "1",
    country: "XZ",
    jurisdictions: Object.freeze(["XZ"]),
    effectiveFrom: "2026-01-01",
    effectiveUntil: "2027-01-01",
    adoptedFrom: "2026-01-01",
    apply: assessSyntheticTax(525, "XAA"),
  }),
  Object.freeze({
    ...fixture,
    id: "xz-goods-purchase",
    version: "2",
    country: "XZ",
    jurisdictions: Object.freeze(["XZ"]),
    effectiveFrom: "2027-01-01",
    adoptedFrom: "2027-01-01",
    apply: assessSyntheticTax(625, "XAA"),
  }),
  Object.freeze({
    ...fixture,
    id: "xy-goods-purchase",
    version: "1",
    country: "XY",
    jurisdictions: Object.freeze(["XY"]),
    effectiveFrom: "2026-01-01",
    adoptedFrom: "2026-01-01",
    apply: assessSyntheticTax(375, "XBB"),
  }),
]);
