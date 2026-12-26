import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export async function readAssetPostingDossier(db, scope, assetId, id, { table, columns, module, kind, label }) {
  if ([assetId, id].some(value => typeof value !== 'string' || value.length !== 36 || !uuid.test(value))) {
    fail(400, `Informe um ativo e um lançamento de ${label} válidos.`, `INVALID_ASSET_${kind}_IDENTIFIER`);
  }
  const { rows: [row] } = await db.query(`SELECT ${columns}, (
      SELECT jsonb_build_object('id', entry.id::text, 'period', to_char(entry.period, 'YYYY-MM'), 'currency', entry.currency,
        'occurredAt', entry.occurred_at, 'lines', ARRAY(SELECT jsonb_build_object('account', line.account,
          'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
          FROM erp_ledger_line line WHERE line.entry_id = entry.id ORDER BY line.line_number))
      FROM erp_ledger_entry entry WHERE posting.status = 'APPROVED' AND entry.id = posting.posted_entry_id
        AND entry.company_id = posting.company_id AND entry.branch_id = posting.branch_id
        AND entry.module = $5 AND entry.document_id = posting.id AND entry.source_entry_id = posting.id::text
    ) AS "ledgerEntry" FROM ${table} posting
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4`, [...scope, assetId, id, module]);
  if (!row) fail(404, `Lançamento de ${label} não encontrado para este ativo.`, `ASSET_${kind}_NOT_FOUND`);
  const { ledgerEntry, ...posting } = row;
  return { schemaVersion: 1, posting, ledgerEntry: ledgerEntry ? { ...ledgerEntry, occurredAt: new Date(ledgerEntry.occurredAt).toISOString() } : null };
}
