CREATE TABLE erp_maintenance_part_cost_basis (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    order_id uuid NOT NULL,
    sku text NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    net_quantity numeric(40,0) NOT NULL CHECK (net_quantity > 0 AND net_quantity <> 'NaN'::numeric),
    unit_cost_minor numeric(26,0) NOT NULL CHECK (unit_cost_minor >= 0 AND unit_cost_minor <> 'NaN'::numeric),
    cost_minor numeric(66,0) GENERATED ALWAYS AS (net_quantity * unit_cost_minor) STORED,
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, order_id) REFERENCES erp_maintenance_order (company_id, branch_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);

CREATE UNIQUE INDEX erp_maintenance_part_cost_basis_pending
    ON erp_maintenance_part_cost_basis (order_id, sku) WHERE status = 'PENDING';
CREATE UNIQUE INDEX erp_maintenance_part_cost_basis_approved
    ON erp_maintenance_part_cost_basis (order_id, sku, net_quantity) WHERE status = 'APPROVED';
CREATE INDEX erp_maintenance_part_cost_basis_queue
    ON erp_maintenance_part_cost_basis (company_id, branch_id, created_at, id) WHERE status = 'PENDING';
CREATE INDEX erp_maintenance_part_cost_basis_history
    ON erp_maintenance_part_cost_basis (order_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_maintenance_part_cost_basis() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance part cost basis history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance part cost basis starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason','cost_minor'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason','cost_minor']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance part cost basis history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_maintenance_part_cost_basis_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_maintenance_part_cost_basis FOR EACH ROW EXECUTE FUNCTION erp_guard_maintenance_part_cost_basis();
