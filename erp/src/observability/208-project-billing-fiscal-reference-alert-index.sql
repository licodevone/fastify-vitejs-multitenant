CREATE INDEX erp_project_billing_fiscal_reference_rejected_at
    ON erp_project_billing_fiscal_reference (reviewed_at)
    WHERE status = 'REJECTED';
