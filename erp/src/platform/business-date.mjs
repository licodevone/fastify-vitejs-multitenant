import { fail } from './errors.mjs';

export function isBusinessDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const time = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(time.valueOf()) && time.toISOString().slice(0, 10) === value;
}

export function readDueDate(value) {
  if (value === undefined) return undefined;
  if (!isBusinessDate(value)) fail(400, 'Informe um vencimento válido no formato AAAA-MM-DD.', 'INVALID_DUE_DATE');
  return value;
}
