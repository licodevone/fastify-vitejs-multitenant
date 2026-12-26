CREATE TABLE erp_inventory_adjustment_valuation_reconciliation (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    count_id uuid NOT NULL REFERENCES erp_inventory_count(id),
    basis_id uuid NOT NULL REFERENCES erp_inventory_adjustment_valuation_basis(id),
    valuation_reference text NOT NULL CHECK (length(btrim(valuation_reference)) BETWEEN 1 AND 160),
    movement_id numeric(19,0) NOT NULL CHECK (movement_id > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    quantity_delta numeric(16,0) NOT NULL,
    value_delta_minor numeric(42,0) NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch(company_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_inventory_adjustment_reconciliation_active
    ON erp_inventory_adjustment_valuation_reconciliation(count_id) WHERE status IN ('PENDING', 'APPROVED');
CREATE INDEX erp_inventory_adjustment_reconciliation_history
    ON erp_inventory_adjustment_valuation_reconciliation(count_id, sequence DESC);

CREATE FUNCTION erp_guard_inventory_adjustment_valuation_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation reconciliation history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation reconciliation starts pending';
        END IF;
    ELSIF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation reconciliation history is immutable';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM erp_inventory_adjustment_valuation_basis basis
        WHERE basis.id = NEW.basis_id AND basis.company_id = NEW.company_id AND basis.branch_id = NEW.branch_id
          AND basis.count_id = NEW.count_id AND basis.status = 'APPROVED'
          AND (NEW.status <> 'APPROVED' OR
            (basis.movement_id = NEW.movement_id AND basis.currency = NEW.currency
             AND basis.quantity_delta = NEW.quantity_delta AND basis.value_delta_minor = NEW.value_delta_minor))
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Inventory adjustment valuation reconciliation basis mismatch';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_adjustment_reconciliation_history
    BEFORE INSERT OR UPDATE OR DELETE ON erp_inventory_adjustment_valuation_reconciliation
    FOR EACH ROW EXECUTE FUNCTION erp_guard_inventory_adjustment_valuation_reconciliation();
