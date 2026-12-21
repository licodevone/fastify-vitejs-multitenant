CREATE TABLE erp_result_closing_reversal (
    id uuid PRIMARY KEY,
    posting_id uuid NOT NULL UNIQUE REFERENCES erp_result_closing_posting (id),
    journal jsonb NOT NULL CHECK (jsonb_typeof(journal) = 'array' AND jsonb_array_length(journal) > 0),
    reversed_by text NOT NULL CHECK (btrim(reversed_by) <> ''),
    reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400)
);

CREATE TRIGGER erp_result_closing_reversal_history BEFORE UPDATE OR DELETE ON erp_result_closing_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
