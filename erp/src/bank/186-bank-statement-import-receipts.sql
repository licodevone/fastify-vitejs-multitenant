CREATE TABLE erp_bank_statement_import_receipt (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    account_id uuid NOT NULL,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    imported_by text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    inserted integer NOT NULL CHECK (inserted >= 0),
    repeated integer NOT NULL CHECK (repeated >= 0),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'array'),
    FOREIGN KEY (company_id, branch_id, account_id)
        REFERENCES erp_bank_statement_account (company_id, branch_id, id),
    CHECK (inserted::bigint + repeated BETWEEN 1 AND 100)
);

CREATE INDEX erp_bank_statement_import_receipt_branch
    ON erp_bank_statement_import_receipt (company_id, branch_id, sequence DESC);

CREATE INDEX erp_bank_statement_import_receipt_account
    ON erp_bank_statement_import_receipt (company_id, branch_id, account_id, sequence DESC);

CREATE FUNCTION erp_guard_bank_statement_import_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'The bank statement import receipt is immutable';
END;
$$;

CREATE TRIGGER erp_guard_bank_statement_import_receipt
    BEFORE UPDATE OR DELETE ON erp_bank_statement_import_receipt
    FOR EACH ROW EXECUTE FUNCTION erp_guard_bank_statement_import_receipt();
