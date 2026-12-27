ALTER TABLE erp_sales_revenue_rule
    ADD COLUMN return_account text,
    ADD CONSTRAINT erp_sales_revenue_rule_return_account
        FOREIGN KEY (company_id, return_account) REFERENCES erp_chart_account(company_id, code);
