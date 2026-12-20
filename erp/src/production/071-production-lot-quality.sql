CREATE TABLE erp_production_lot_quality_hold (
    id uuid PRIMARY KEY,
    report_id uuid NOT NULL REFERENCES erp_production_lot_stock (report_id),
    inspection_id uuid REFERENCES erp_quality_inspection (id),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400),
    held_by text NOT NULL,
    held_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX erp_production_lot_quality_hold_history
    ON erp_production_lot_quality_hold (report_id, held_at DESC, id DESC);

CREATE TABLE erp_production_lot_quality_release (
    hold_id uuid PRIMARY KEY REFERENCES erp_production_lot_quality_hold (id),
    released_by text NOT NULL,
    released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400)
);

CREATE VIEW erp_production_lot_active_quality_hold AS
    SELECT hold.* FROM erp_production_lot_quality_hold hold
    WHERE NOT EXISTS (SELECT 1 FROM erp_production_lot_quality_release release WHERE release.hold_id = hold.id);

CREATE TRIGGER erp_production_lot_quality_hold_append_only
    BEFORE UPDATE OR DELETE ON erp_production_lot_quality_hold
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_production_lot_quality_release_append_only
    BEFORE UPDATE OR DELETE ON erp_production_lot_quality_release
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_guard_held_production_lot_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.quantity < OLD.quantity OR NEW.reserved > OLD.reserved)
       AND EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold WHERE report_id = OLD.report_id) THEN
        RAISE EXCEPTION USING ERRCODE = 'P7101', MESSAGE = 'Held production lot cannot be issued or reserved';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_production_lot_quality_protection
    BEFORE UPDATE OF quantity, reserved ON erp_production_lot_stock
    FOR EACH ROW EXECUTE FUNCTION erp_guard_held_production_lot_stock();
