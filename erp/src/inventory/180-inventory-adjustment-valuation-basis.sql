CREATE TABLE erp_inventory_adjustment_valuation_basis (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    count_id uuid NOT NULL REFERENCES erp_inventory_count(id),
    movement_id bigint NOT NULL REFERENCES erp_stock_movement(id),
    quantity_delta bigint NOT NULL CHECK (quantity_delta BETWEEN -9007199254740991 AND 9007199254740991 AND quantity_delta <> 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    unit_cost_minor numeric(26,0) NOT NULL CHECK (unit_cost_minor >= 0 AND unit_cost_minor < 1e26),
    value_delta_minor numeric(42,0) GENERATED ALWAYS AS (quantity_delta * unit_cost_minor) STORED,
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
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

CREATE UNIQUE INDEX erp_inventory_adjustment_valuation_active
    ON erp_inventory_adjustment_valuation_basis(count_id) WHERE status IN ('PENDING', 'APPROVED');
CREATE INDEX erp_inventory_adjustment_valuation_history
    ON erp_inventory_adjustment_valuation_basis(count_id, sequence DESC);

CREATE FUNCTION erp_guard_inventory_adjustment_valuation_basis() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason','value_delta_minor'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason','value_delta_minor']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Inventory adjustment valuation history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_adjustment_valuation_history BEFORE INSERT OR UPDATE OR DELETE ON erp_inventory_adjustment_valuation_basis
    FOR EACH ROW EXECUTE FUNCTION erp_guard_inventory_adjustment_valuation_basis();
