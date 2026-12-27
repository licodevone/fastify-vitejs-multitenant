ALTER TABLE erp_sales_revenue_rule
    ADD COLUMN refund_account text,
    ADD CONSTRAINT erp_sales_revenue_rule_refund_account
        FOREIGN KEY (company_id, refund_account) REFERENCES erp_chart_account(company_id, code),
    ADD CHECK (refund_account IS DISTINCT FROM 'ACCOUNTS_RECEIVABLE');
