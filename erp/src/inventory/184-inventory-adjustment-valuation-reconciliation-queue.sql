CREATE INDEX erp_inventory_adjustment_reconciliation_branch
    ON erp_inventory_adjustment_valuation_reconciliation(company_id, branch_id, sequence DESC);

CREATE INDEX erp_inventory_adjustment_reconciliation_branch_status
    ON erp_inventory_adjustment_valuation_reconciliation(company_id, branch_id, status, sequence DESC);
