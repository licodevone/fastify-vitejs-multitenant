ALTER TABLE erp_production_lot_stock_event
    DROP CONSTRAINT erp_production_lot_stock_event_action_check,
    ADD CONSTRAINT erp_production_lot_stock_event_action_check CHECK (
        (action IN ('initialize', 'issue', 'release') AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL)
        OR (action IN ('sale_reserve', 'sale_ship', 'sale_release', 'sale_return') AND sale_order_id IS NOT NULL AND sale_stock_effect_id IS NOT NULL)
    );
