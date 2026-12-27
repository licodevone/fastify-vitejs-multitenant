ALTER TABLE erp_inventory_adjustment_valuation_basis
    DROP CONSTRAINT erp_inventory_adjustment_valuation_basis_status_check,
    ADD CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN'));

CREATE TABLE erp_inventory_adjustment_basis_withdrawal (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    basis_id uuid NOT NULL REFERENCES erp_inventory_adjustment_valuation_basis(id),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    source_status text NOT NULL CHECK (source_status <> 'CONFIRMED_REFERENCE'),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    review_source_status text CHECK (review_source_status <> 'CONFIRMED_REFERENCE'),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    CHECK ((status = 'APPROVED') = (review_source_status IS NOT NULL))
);

CREATE UNIQUE INDEX erp_inventory_adjustment_basis_withdrawal_active
    ON erp_inventory_adjustment_basis_withdrawal(basis_id) WHERE status IN ('PENDING', 'APPROVED');
CREATE INDEX erp_inventory_adjustment_basis_withdrawal_history
    ON erp_inventory_adjustment_basis_withdrawal(basis_id, sequence DESC);

CREATE FUNCTION erp_guard_inventory_adjustment_basis_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory valuation withdrawal history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' OR NOT EXISTS (
            SELECT 1 FROM erp_inventory_adjustment_valuation_basis
            WHERE id = NEW.basis_id AND status = 'APPROVED' AND source_purchase_id IS NOT NULL
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory valuation withdrawal requires an approved linked basis';
        END IF;
    ELSIF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason','review_source_status'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason','review_source_status']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory valuation withdrawal history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_adjustment_basis_withdrawal_history
    BEFORE INSERT OR UPDATE OR DELETE ON erp_inventory_adjustment_basis_withdrawal
    FOR EACH ROW EXECUTE FUNCTION erp_guard_inventory_adjustment_basis_withdrawal();

CREATE OR REPLACE FUNCTION erp_guard_inventory_adjustment_valuation_basis() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation starts pending';
        END IF;
        IF NOT EXISTS (
            SELECT 1
            FROM erp_inventory_count count_row
            JOIN erp_stock_movement movement ON movement.company_id = count_row.company_id
              AND movement.branch_id = count_row.branch_id AND movement.sku = count_row.sku
              AND movement.source_id = count_row.id
            WHERE count_row.id = NEW.count_id AND count_row.company_id = NEW.company_id
              AND count_row.branch_id = NEW.branch_id AND count_row.status = 'APPROVED'
              AND movement.id = NEW.movement_id AND movement.source_type = 'inventory_count'
              AND movement.reserved_delta = 0 AND movement.on_hand_delta = NEW.quantity_delta
              AND count_row.counted_quantity - count_row.expected_on_hand = NEW.quantity_delta
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Inventory adjustment valuation scope or movement mismatch';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status = 'APPROVED' AND NEW.status = 'WITHDRAWN' THEN
        IF (to_jsonb(OLD) - ARRAY['status','value_delta_minor'])
              IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','value_delta_minor'])
           OR NOT EXISTS (SELECT 1 FROM erp_inventory_adjustment_basis_withdrawal
               WHERE basis_id = OLD.id AND status = 'APPROVED')
           OR EXISTS (SELECT 1 FROM erp_inventory_adjustment_valuation_reconciliation
               WHERE basis_id = OLD.id AND status = 'PENDING') THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory valuation basis withdrawal requires an approved decision and no pending reconciliation';
        END IF;
    ELSIF OLD.status <> 'PENDING' OR NEW.status NOT IN ('APPROVED', 'REJECTED')
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason','value_delta_minor'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason','value_delta_minor']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

DROP INDEX erp_inventory_adjustment_reconciliation_active;
CREATE UNIQUE INDEX erp_inventory_adjustment_reconciliation_active
    ON erp_inventory_adjustment_valuation_reconciliation(basis_id) WHERE status IN ('PENDING', 'APPROVED');
