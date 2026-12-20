ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check
    CHECK (module IN ('purchase', 'sales', 'opening_balance'));

CREATE TABLE erp_accounting_opening (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 100),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 2 AND 100),
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPLIED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_by text CHECK (decided_by <> created_by),
    decided_at timestamptz,
    reason text CHECK (length(reason) BETWEEN 1 AND 400),
    effective_at timestamptz,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK ((status = 'DRAFT' AND decided_by IS NULL AND decided_at IS NULL AND reason IS NULL)
        OR (status <> 'DRAFT' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND reason IS NOT NULL)),
    CHECK ((status = 'APPLIED') = (effective_at IS NOT NULL))
);

CREATE UNIQUE INDEX erp_accounting_opening_reference
    ON erp_accounting_opening (company_id, branch_id, lower(reference));
CREATE UNIQUE INDEX erp_accounting_opening_applied_currency
    ON erp_accounting_opening (company_id, branch_id, currency) WHERE status = 'APPLIED';

CREATE FUNCTION erp_guard_accounting_opening() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'DRAFT' OR NEW.status = 'DRAFT'
        OR ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.reference, OLD.period, OLD.currency, OLD.lines, OLD.created_by, OLD.created_at)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.reference, NEW.period, NEW.currency, NEW.lines, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The opening balance snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_accounting_opening_guard BEFORE UPDATE OR DELETE ON erp_accounting_opening
FOR EACH ROW EXECUTE FUNCTION erp_guard_accounting_opening();
