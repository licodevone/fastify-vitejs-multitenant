CREATE INDEX erp_inventory_count_approved_review
    ON erp_inventory_count (company_id, branch_id, decided_at DESC, id DESC)
    WHERE status = 'APPROVED';

CREATE INDEX erp_stock_movement_inventory_adjustment_source
    ON erp_stock_movement (company_id, branch_id, source_id, id)
    WHERE source_type = 'inventory_count';
