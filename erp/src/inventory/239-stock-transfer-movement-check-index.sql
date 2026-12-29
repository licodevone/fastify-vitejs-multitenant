CREATE INDEX erp_stock_movement_transfer_source
    ON erp_stock_movement (company_id, source_id, branch_id, occurred_at)
    WHERE source_type = 'transfer';
