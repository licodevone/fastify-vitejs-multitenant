ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check CHECK (
    module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition', 'asset_disposal')
);

CREATE TABLE erp_asset_disposal (
    id uuid PRIMARY KEY,
    asset_id uuid NOT NULL REFERENCES erp_fixed_asset (id),
    acquisition_id uuid NOT NULL REFERENCES erp_asset_acquisition (id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_tag text NOT NULL,
    disposal_date date NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    acquisition_minor bigint NOT NULL CHECK (acquisition_minor BETWEEN 1 AND 9007199254740991),
    accumulated_minor bigint NOT NULL CHECK (accumulated_minor BETWEEN 0 AND acquisition_minor),
    asset_account text NOT NULL,
    accumulated_account text CHECK (accumulated_account <> asset_account),
    loss_account text CHECK (loss_account <> asset_account AND loss_account IS DISTINCT FROM accumulated_account),
    lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 2 AND 3),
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
    CHECK ((accumulated_minor > 0) = (accumulated_account IS NOT NULL)),
    CHECK ((acquisition_minor > accumulated_minor) = (loss_account IS NOT NULL)),
    CHECK ((status = 'APPROVED' AND posted_entry_id IS NOT NULL AND effective_at IS NOT NULL)
        OR (status <> 'APPROVED' AND posted_entry_id IS NULL AND effective_at IS NULL)),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_asset_disposal_live_asset ON erp_asset_disposal (asset_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_asset_disposal_scope ON erp_asset_disposal (company_id, branch_id, asset_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_asset_disposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR (to_jsonb(OLD) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason', 'effective_at', 'posted_entry_id'])
            IS DISTINCT FROM
           (to_jsonb(NEW) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason', 'effective_at', 'posted_entry_id'])
    THEN
        RAISE EXCEPTION 'The asset disposal snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_asset_disposal_guard BEFORE UPDATE OR DELETE ON erp_asset_disposal
FOR EACH ROW EXECUTE FUNCTION erp_guard_asset_disposal();
