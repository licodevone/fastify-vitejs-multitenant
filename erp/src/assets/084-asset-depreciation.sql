ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check
    CHECK (module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation'));

CREATE TABLE erp_asset_depreciation (
    id uuid PRIMARY KEY,
    asset_id uuid NOT NULL REFERENCES erp_fixed_asset (id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_tag text NOT NULL,
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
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

CREATE UNIQUE INDEX erp_asset_depreciation_live_period
    ON erp_asset_depreciation (asset_id, period) WHERE status <> 'REJECTED';
CREATE INDEX erp_asset_depreciation_scope
    ON erp_asset_depreciation (company_id, branch_id, asset_id, period DESC, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_asset_depreciation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR ROW(OLD.id, OLD.asset_id, OLD.company_id, OLD.branch_id, OLD.asset_tag, OLD.period, OLD.currency,
               OLD.amount_minor, OLD.debit_account, OLD.credit_account, OLD.reason, OLD.created_by, OLD.created_at)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.asset_id, NEW.company_id, NEW.branch_id, NEW.asset_tag, NEW.period, NEW.currency,
               NEW.amount_minor, NEW.debit_account, NEW.credit_account, NEW.reason, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The asset depreciation snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_asset_depreciation_guard BEFORE UPDATE OR DELETE ON erp_asset_depreciation
FOR EACH ROW EXECUTE FUNCTION erp_guard_asset_depreciation();

CREATE FUNCTION erp_guard_asset_disposal_depreciation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.disposal_date IS NOT NULL AND NEW.disposal_date IS DISTINCT FROM OLD.disposal_date AND EXISTS (
        SELECT 1 FROM erp_asset_depreciation WHERE asset_id = NEW.id AND status = 'APPROVED'
          AND period >= date_trunc('month', NEW.disposal_date::timestamp)::date
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P8401', MESSAGE = 'Depreciation already posted for the disposal month or later';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_asset_disposal_depreciation_guard BEFORE UPDATE OF disposal_date ON erp_fixed_asset
FOR EACH ROW EXECUTE FUNCTION erp_guard_asset_disposal_depreciation();
