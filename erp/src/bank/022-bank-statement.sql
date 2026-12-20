CREATE TABLE erp_bank_statement_account (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL,
    label text NOT NULL,
    registered_by text NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, code)
);

CREATE TABLE erp_bank_statement_entry (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    account_id uuid NOT NULL,
    reference text NOT NULL,
    posted_on date NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    direction text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    imported_by text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    matched_purchase_id uuid REFERENCES erp_purchase (id),
    matched_payment_id text,
    matched_by text,
    matched_at timestamptz,
    FOREIGN KEY (company_id, branch_id, account_id) REFERENCES erp_bank_statement_account (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, account_id, reference),
    UNIQUE (matched_purchase_id, matched_payment_id),
    CHECK ((matched_purchase_id IS NULL) = (matched_payment_id IS NULL)
        AND (matched_payment_id IS NULL) = (matched_by IS NULL) AND (matched_by IS NULL) = (matched_at IS NULL)),
    CHECK (matched_purchase_id IS NULL OR direction = 'DEBIT')
);

CREATE INDEX erp_bank_statement_entries_scope
    ON erp_bank_statement_entry (company_id, branch_id, posted_on DESC, id DESC);
