ALTER TABLE erp_sales_revenue_rule
    ADD COLUMN collection_account text,
    ADD CONSTRAINT erp_sales_revenue_rule_collection_account
        FOREIGN KEY (company_id, collection_account) REFERENCES erp_chart_account(company_id, code),
    ADD CHECK (collection_account IS DISTINCT FROM 'ACCOUNTS_RECEIVABLE');
