CREATE INDEX erp_purchase_budget_usage_by_limit
    ON erp_purchase_budget_allocation (company_id, branch_id, budget_id, purchase_id, revision DESC);
