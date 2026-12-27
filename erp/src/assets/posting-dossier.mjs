import { isDeepStrictEqual } from 'node:util';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function checkLedger(posting, ledgerEntry, reversalEvidence) {
  if (posting.status !== 'APPROVED') return { status: 'NOT_POSTED', differences: [] };
  if (!ledgerEntry) return { status: 'MISSING', differences: [] };
  const expected = posting.lines?.map(({ account, debitMinor, creditMinor }) => ({
    account, debitMinor: String(debitMinor), creditMinor: String(creditMinor),
  })) ?? [
    { account: posting.debitAccount, debitMinor: posting.amountMinor, creditMinor: '0' },
    { account: posting.creditAccount, debitMinor: '0', creditMinor: posting.amountMinor },
  ];
  const differences = [];
  if (ledgerEntry.period !== posting.period) differences.push('PERIOD');
  if (ledgerEntry.currency !== posting.currency) differences.push('CURRENCY');
  if (!isDeepStrictEqual(ledgerEntry.lines, expected)) differences.push('LINES');
  if (reversalEvidence) differences.push('REVERSED');
  return { status: differences.length ? 'DIVERGENT' : 'MATCHED', differences, ...(reversalEvidence ? { reversalEvidence } : {}) };
}

export async function readAssetPostingDossier(db, scope, assetId, id, { table, columns, module, kind, label }, { check } = {}) {
  if ([assetId, id].some(value => typeof value !== 'string' || value.length !== 36 || !uuid.test(value))) {
    fail(400, `Informe um ativo e um lançamento de ${label} válidos.`, `INVALID_ASSET_${kind}_IDENTIFIER`);
  }
  if (check !== undefined && check !== '1') fail(400, 'Use check=1 para conferir o lançamento.', 'INVALID_ASSET_POSTING_CHECK');
  const { rows: [row] } = await db.query(`SELECT ${columns}, (
      SELECT jsonb_build_object('id', entry.id::text, 'period', to_char(entry.period, 'YYYY-MM'), 'currency', entry.currency,
        'occurredAt', entry.occurred_at, 'lines', ARRAY(SELECT jsonb_build_object('account', line.account,
          'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
          FROM erp_ledger_line line WHERE line.entry_id = entry.id ORDER BY line.line_number),
        'reversalEvidence', CASE WHEN $6::boolean THEN (
          SELECT jsonb_build_object('id', reversal.id::text, 'period', to_char(reversal.period, 'YYYY-MM'),
            'occurredAt', reversal.occurred_at, 'count', count(*) OVER ()::text)
          FROM erp_ledger_entry reversal
          WHERE (reversal.company_id, reversal.branch_id, reversal.module, reversal.document_id, reversal.reversal_of) =
            (entry.company_id, entry.branch_id, entry.module, entry.document_id, entry.source_entry_id)
          ORDER BY reversal.occurred_at DESC, reversal.id DESC LIMIT 1
        ) END)
      FROM erp_ledger_entry entry WHERE posting.status = 'APPROVED' AND entry.id = posting.posted_entry_id
        AND entry.company_id = posting.company_id AND entry.branch_id = posting.branch_id
        AND entry.module = $5 AND entry.document_id = posting.id AND entry.source_entry_id = posting.id::text
        AND entry.reversal_of IS NULL
    ) AS "ledgerEntry" FROM ${table} posting
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4`, [...scope, assetId, id, module, check === '1']);
  if (!row) fail(404, `Lançamento de ${label} não encontrado para este ativo.`, `ASSET_${kind}_NOT_FOUND`);
  const { ledgerEntry, ...posting } = row;
  const { reversalEvidence, ...original } = ledgerEntry ?? {};
  return { schemaVersion: 1, posting, ledgerEntry: ledgerEntry ? { ...original, occurredAt: new Date(original.occurredAt).toISOString() } : null,
    ...(check === '1' ? { ledgerCheck: checkLedger(posting, ledgerEntry, reversalEvidence ? {
      ...reversalEvidence, occurredAt: new Date(reversalEvidence.occurredAt).toISOString(),
    } : null) } : {}) };
}
