ALTER TABLE erp_stock_transfer ADD UNIQUE (id, company_id, destination_branch_id);
ALTER TABLE erp_stock_transfer_receipt ADD UNIQUE (id, transfer_id);

CREATE TABLE erp_transferred_lot_dispatch (
    transfer_id uuid NOT NULL REFERENCES erp_stock_transfer (id),
    report_id uuid NOT NULL REFERENCES erp_production_lot_stock (report_id),
    sku text NOT NULL,
    lot_code text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (transfer_id, sku, lot_code)
);

CREATE TABLE erp_transferred_lot_custody (
    receipt_id bigint NOT NULL,
    transfer_id uuid NOT NULL,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    lot_code text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (receipt_id, sku, lot_code),
    FOREIGN KEY (receipt_id, transfer_id) REFERENCES erp_stock_transfer_receipt (id, transfer_id),
    FOREIGN KEY (transfer_id, company_id, branch_id) REFERENCES erp_stock_transfer (id, company_id, destination_branch_id),
    FOREIGN KEY (transfer_id, sku, lot_code)
        REFERENCES erp_transferred_lot_dispatch (transfer_id, sku, lot_code),
    FOREIGN KEY (company_id, branch_id, sku)
        REFERENCES erp_stock_position (company_id, branch_id, sku)
);

CREATE INDEX erp_transferred_lot_custody_position ON erp_transferred_lot_custody (company_id, branch_id, sku);

CREATE TRIGGER erp_transferred_lot_dispatch_append_only
    BEFORE UPDATE OR DELETE ON erp_transferred_lot_dispatch
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_transferred_lot_custody_append_only
    BEFORE UPDATE OR DELETE ON erp_transferred_lot_custody
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE VIEW erp_lot_protected_stock AS
    SELECT company_id, branch_id, sku, quantity - reserved AS quantity
    FROM erp_production_lot_stock WHERE quantity > reserved
    UNION ALL
    SELECT company_id, branch_id, sku, quantity FROM erp_transferred_lot_custody;

ALTER TABLE erp_production_lot_stock_event
    ADD COLUMN transfer_id uuid REFERENCES erp_stock_transfer(id),
    DROP CONSTRAINT erp_production_lot_stock_event_action_check,
    ADD CONSTRAINT erp_production_lot_stock_event_action_check CHECK (
        (action IN ('initialize', 'issue', 'release') AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL AND transfer_id IS NULL)
        OR (action IN ('sale_reserve', 'sale_ship', 'sale_release', 'sale_return') AND sale_order_id IS NOT NULL
            AND sale_stock_effect_id IS NOT NULL AND transfer_id IS NULL)
        OR (action = 'transfer_out' AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL AND transfer_id IS NOT NULL)
    );

CREATE OR REPLACE FUNCTION erp_guard_production_lot_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.on_hand - NEW.reserved < OLD.on_hand - OLD.reserved
       AND NEW.on_hand - NEW.reserved < COALESCE((
          SELECT sum(tag.quantity) FROM erp_lot_protected_stock tag
          WHERE tag.company_id = OLD.company_id AND tag.branch_id = OLD.branch_id AND tag.sku = OLD.sku
       ), 0) THEN
        RAISE EXCEPTION USING ERRCODE = 'P6201', MESSAGE = 'Tracked lot stock must be issued or reserved explicitly';
    END IF;
    IF NEW.reserved < OLD.reserved AND NEW.reserved < COALESCE((
        SELECT sum(tag.reserved) FROM erp_production_lot_stock tag
        WHERE tag.company_id = OLD.company_id AND tag.branch_id = OLD.branch_id AND tag.sku = OLD.sku AND tag.quantity > 0
    ), 0) THEN
        RAISE EXCEPTION USING ERRCODE = 'P6201', MESSAGE = 'Tracked lot reservations must be released or shipped explicitly';
    END IF;
    RETURN NEW;
END;
$$;
