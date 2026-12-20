ALTER TABLE erp_production_lot_stock
    ADD COLUMN reserved bigint NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND quantity);

ALTER TABLE erp_production_lot_stock_event
    DROP CONSTRAINT erp_production_lot_stock_event_action_check,
    ADD COLUMN sale_order_id uuid REFERENCES erp_sales_order (id),
    ADD COLUMN sale_stock_effect_id text,
    ADD CONSTRAINT erp_production_lot_stock_event_action_check CHECK (
        (action IN ('initialize', 'issue', 'release') AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL)
        OR (action IN ('sale_reserve', 'sale_ship', 'sale_release') AND sale_order_id IS NOT NULL AND sale_stock_effect_id IS NOT NULL)
    ),
    ADD CONSTRAINT erp_production_lot_stock_sale_effect_unique UNIQUE (sale_order_id, sale_stock_effect_id);

CREATE OR REPLACE FUNCTION erp_guard_production_lot_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.on_hand - NEW.reserved < OLD.on_hand - OLD.reserved
       AND NEW.on_hand - NEW.reserved < COALESCE((
          SELECT sum(tag.quantity - tag.reserved) FROM erp_production_lot_stock tag
          WHERE tag.company_id = OLD.company_id AND tag.branch_id = OLD.branch_id AND tag.sku = OLD.sku
            AND tag.quantity > 0
       ), 0) THEN
        RAISE EXCEPTION USING ERRCODE = 'P6201', MESSAGE = 'Tracked lot stock must be issued or reserved explicitly';
    END IF;
    IF NEW.reserved < OLD.reserved AND NEW.reserved < COALESCE((
          SELECT sum(tag.reserved) FROM erp_production_lot_stock tag
          WHERE tag.company_id = OLD.company_id AND tag.branch_id = OLD.branch_id AND tag.sku = OLD.sku
            AND tag.quantity > 0
       ), 0) THEN
        RAISE EXCEPTION USING ERRCODE = 'P6201', MESSAGE = 'Tracked lot reservations must be released or shipped explicitly';
    END IF;
    RETURN NEW;
END;
$$;
