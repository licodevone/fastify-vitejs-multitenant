ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check
    CHECK (module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition'));

CREATE TABLE erp_asset_acquisition (
    id uuid PRIMARY KEY,
    asset_id uuid NOT NULL REFERENCES erp_fixed_asset (id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_tag text NOT NULL,
    acquisition_date date NOT NULL,
    source_type text NOT NULL CHECK (source_type = 'CAPITAL_CONTRIBUTION'),
    source_reference text NOT NULL CHECK (length(source_reference) BETWEEN 1 AND 120),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    debit_account text NOT NULL,
    credit_account text NOT NULL CHECK (credit_account <> debit_account),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz,
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    effective_at timestamptz,
    posted_entry_id bigint UNIQUE REFERENCES erp_ledger_entry (id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK ((status = 'APPROVED' AND posted_entry_id IS NOT NULL AND effective_at IS NOT NULL)
        OR (status <> 'APPROVED' AND posted_entry_id IS NULL AND effective_at IS NULL)),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_asset_acquisition_live_asset ON erp_asset_acquisition (asset_id) WHERE status <> 'REJECTED';
CREATE UNIQUE INDEX erp_asset_acquisition_live_source ON erp_asset_acquisition (company_id, lower(source_reference)) WHERE status <> 'REJECTED';
CREATE INDEX erp_asset_acquisition_scope ON erp_asset_acquisition (company_id, branch_id, asset_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_asset_acquisition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR ROW(OLD.id, OLD.asset_id, OLD.company_id, OLD.branch_id, OLD.asset_tag, OLD.acquisition_date, OLD.source_type,
               OLD.source_reference, OLD.currency, OLD.amount_minor, OLD.debit_account, OLD.credit_account, OLD.reason, OLD.created_by, OLD.created_at)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.asset_id, NEW.company_id, NEW.branch_id, NEW.asset_tag, NEW.acquisition_date, NEW.source_type,
               NEW.source_reference, NEW.currency, NEW.amount_minor, NEW.debit_account, NEW.credit_account, NEW.reason, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The asset acquisition snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_asset_acquisition_guard BEFORE UPDATE OR DELETE ON erp_asset_acquisition
FOR EACH ROW EXECUTE FUNCTION erp_guard_asset_acquisition();
