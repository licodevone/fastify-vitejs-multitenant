const nifPattern = /^(?:PT ?)?([1-9][0-9]{8})$/i;

/**
 * Returns the nine-digit domestic form. PT-prefixed input is accepted for
 * data entry. Normalization alone does not validate the check digit.
 */
export function normalizePortugueseNif(value) {
  if (typeof value !== 'string') return null;
  return nifPattern.exec(value.trim())?.[1] ?? null;
}

/**
 * Checks the structure and check digit only. Assignment, taxpayer type,
 * ownership and VAT registration require separate evidence.
 * Formula: https://proderam2020.madeira.gov.pt/images/documentos/Candidaturas/ACAPORAMA/Guia_de_validacao_M19.2.1.ii_a8b41.pdf#page=2
 */
export function isValidPortugueseNif(value) {
  const nif = normalizePortugueseNif(value);
  if (nif === null) return false;

  let sum = 0;
  for (let index = 0; index < 8; index += 1) {
    sum += Number(nif[index]) * (9 - index);
  }
  const remainder = sum % 11;
  const checkDigit = remainder < 2 ? 0 : 11 - remainder;
  return Number(nif[8]) === checkDigit;
}

/** Formats a structurally valid NIF for a PT VAT field. Registration remains unverified. */
export function formatPortugueseVatId(value) {
  if (!isValidPortugueseNif(value)) return null;
  return `PT${normalizePortugueseNif(value)}`;
}
