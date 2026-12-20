ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check
    CHECK (module IN ('purchase', 'sales', 'opening_balance', 'correction'));

CREATE TABLE erp_accounting_correction (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    entry_id bigint NOT NULL REFERENCES erp_ledger_entry (id),
    source_reference text NOT NULL,
    source_period date NOT NULL CHECK (EXTRACT(DAY FROM source_period) = 1),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1 AND period >= source_period),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 2 AND 100),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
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

CREATE UNIQUE INDEX erp_accounting_correction_live_entry
    ON erp_accounting_correction (entry_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_accounting_correction_scope
    ON erp_accounting_correction (company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_accounting_correction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.entry_id, OLD.source_reference, OLD.source_period,
               OLD.period, OLD.currency, OLD.lines, OLD.reason, OLD.created_by, OLD.created_at)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.entry_id, NEW.source_reference, NEW.source_period,
               NEW.period, NEW.currency, NEW.lines, NEW.reason, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The accounting correction snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_accounting_correction_guard BEFORE UPDATE OR DELETE ON erp_accounting_correction
FOR EACH ROW EXECUTE FUNCTION erp_guard_accounting_correction();
