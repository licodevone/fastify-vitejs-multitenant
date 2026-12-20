const formatted = /^[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-[0-9]{2}$/;
const compact = /^[A-Z0-9]{12}[0-9]{2}$/;
const firstWeights = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const secondWeights = [6, ...firstWeights];

export function normalizeBrazilianCnpj(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9./-]+$/.test(trimmed)) return null;
  const upper = trimmed.toUpperCase();
  if (compact.test(upper)) return upper;
  if (formatted.test(upper)) return upper.replace(/[./-]/g, "");
  return null;
}

function checkDigit(text, weights) {
  const sum = weights.reduce((total, weight, index) => total + (text.charCodeAt(index) - 48) * weight, 0);
  const remainder = sum % 11;
  return remainder < 2 ? "0" : String(11 - remainder);
}

export function isValidBrazilianCnpj(value) {
  const normalized = normalizeBrazilianCnpj(value);
  if (normalized === null || /^(\d)\1{13}$/.test(normalized)) return false;
  const base = normalized.slice(0, 12);
  const first = checkDigit(base, firstWeights);
  const second = checkDigit(base + first, secondWeights);
  return normalized === base + first + second;
}
