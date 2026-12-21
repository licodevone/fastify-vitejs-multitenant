import { fail } from '../platform/errors.mjs';

const identifier = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function parseProjectSearch(q, errorCode) {
  if (typeof q !== 'string' || q.length > 120 || q.includes('\0')) {
    fail(400, 'Informe até 120 caracteres do nome ou código do projeto.', errorCode);
  }
  const term = q.trim();
  return { term, projectId: identifier.test(term) ? term : null };
}
