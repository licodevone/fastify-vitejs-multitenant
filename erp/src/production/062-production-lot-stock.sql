ALTER TABLE erp_production_report
    ADD CONSTRAINT erp_production_report_stock_lot_scope UNIQUE (company_id, lot_branch_id, lot_sku, id);

CREATE TABLE erp_production_lot_stock (
    report_id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 0 AND 9007199254740991),
    FOREIGN KEY (company_id, branch_id, sku, report_id)
        REFERENCES erp_production_report (company_id, lot_branch_id, lot_sku, id),
    FOREIGN KEY (company_id, branch_id, sku)
        REFERENCES erp_stock_position (company_id, branch_id, sku)
);

CREATE INDEX erp_production_lot_stock_position
    ON erp_production_lot_stock (company_id, branch_id, sku) WHERE quantity > 0;

CREATE TABLE erp_production_lot_stock_event (
    id uuid PRIMARY KEY,
    report_id uuid NOT NULL REFERENCES erp_production_lot_stock (report_id),
    action text NOT NULL CHECK (action IN ('initialize', 'issue', 'release')),
    quantity bigint NOT NULL CHECK (quantity BETWEEN 0 AND 9007199254740991 AND (action = 'initialize' OR quantity > 0)),
    actor_id text NOT NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX erp_production_lot_stock_event_history
    ON erp_production_lot_stock_event (report_id, occurred_at DESC, id DESC);

CREATE TRIGGER erp_production_lot_stock_event_append_only
    BEFORE UPDATE OR DELETE ON erp_production_lot_stock_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_guard_production_lot_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.on_hand - NEW.reserved < OLD.on_hand - OLD.reserved
       AND NEW.on_hand - NEW.reserved < COALESCE((
          SELECT sum(tag.quantity) FROM erp_production_lot_stock tag
          WHERE tag.company_id = OLD.company_id AND tag.branch_id = OLD.branch_id AND tag.sku = OLD.sku
            AND tag.quantity > 0
       ), 0) THEN
        RAISE EXCEPTION USING ERRCODE = 'P6201', MESSAGE = 'Tracked lot stock must be issued or released explicitly';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_production_lot_stock_protection
    BEFORE UPDATE OF on_hand, reserved ON erp_stock_position
    FOR EACH ROW EXECUTE FUNCTION erp_guard_production_lot_stock();
