CREATE TABLE erp_maintenance_part (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    order_id uuid NOT NULL,
    sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    status text NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'CONSUMED', 'RELEASED')),
    reserved_by text NOT NULL,
    reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reserve_reason text NOT NULL CHECK (length(reserve_reason) BETWEEN 1 AND 400),
    decided_by text,
    decided_at timestamptz,
    decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, order_id) REFERENCES erp_maintenance_order (company_id, branch_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku),
    CHECK ((status = 'RESERVED' AND decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL)
        OR (status <> 'RESERVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL))
);

CREATE INDEX erp_maintenance_part_order ON erp_maintenance_part (company_id, branch_id, order_id, status, reserved_at DESC, id DESC);

CREATE FUNCTION erp_guard_maintenance_part()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Maintenance part history cannot be deleted';
    END IF;
    IF OLD.status <> 'RESERVED' OR NEW.status = 'RESERVED'
       OR (NEW.id, NEW.company_id, NEW.branch_id, NEW.order_id, NEW.sku, NEW.quantity, NEW.reserved_by, NEW.reserved_at, NEW.reserve_reason)
          IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.branch_id, OLD.order_id, OLD.sku, OLD.quantity, OLD.reserved_by, OLD.reserved_at, OLD.reserve_reason) THEN
        RAISE EXCEPTION 'Maintenance part evidence cannot be rewritten';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_maintenance_part_audit_guard
    BEFORE UPDATE OR DELETE ON erp_maintenance_part
    FOR EACH ROW EXECUTE FUNCTION erp_guard_maintenance_part();
