CREATE INDEX erp_project_billing_fiscal_queue
    ON erp_project_billing(company_id, branch_id, id)
    WHERE status = 'APPROVED';
