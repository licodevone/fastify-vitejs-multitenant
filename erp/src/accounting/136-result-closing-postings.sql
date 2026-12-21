ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check CHECK (
    module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition', 'asset_disposal', 'result_closing')
);

ALTER TABLE erp_result_closing_proposal ADD UNIQUE (company_id, branch_id, period, id);

CREATE TABLE erp_result_closing_posting (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    period date NOT NULL,
    proposal_id uuid NOT NULL UNIQUE,
    accounting_date date NOT NULL CHECK (date_trunc('month', accounting_date)::date = period),
    journal jsonb NOT NULL CHECK (jsonb_typeof(journal) = 'array' AND jsonb_array_length(journal) > 0),
    posted_by text NOT NULL CHECK (btrim(posted_by) <> ''),
    posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    UNIQUE (company_id, branch_id, period),
    FOREIGN KEY (company_id, branch_id, period, proposal_id)
        REFERENCES erp_result_closing_proposal (company_id, branch_id, period, id)
);

CREATE TRIGGER erp_result_closing_posting_history BEFORE UPDATE OR DELETE ON erp_result_closing_posting
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
