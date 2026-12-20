CREATE INDEX erp_stock_movement_scope_sku_id
    ON erp_stock_movement (company_id, branch_id, sku, id DESC);
