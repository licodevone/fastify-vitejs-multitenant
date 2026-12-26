ALTER TABLE erp_partner
    ADD CONSTRAINT erp_partner_company_customer_id UNIQUE (company_id, id);

ALTER TABLE erp_project_contract
    ADD COLUMN customer_id uuid,
    ADD COLUMN customer_name text,
    ADD COLUMN customer_version integer,
    ADD CONSTRAINT erp_project_contract_customer_scope
        FOREIGN KEY (company_id, customer_id) REFERENCES erp_partner (company_id, id),
    ADD CONSTRAINT erp_project_contract_customer_snapshot CHECK (
        (customer_id IS NULL AND customer_name IS NULL AND customer_version IS NULL)
        OR (customer_id IS NOT NULL AND customer_name IS NOT NULL
            AND customer_version IS NOT NULL AND customer_version > 0)
    );
