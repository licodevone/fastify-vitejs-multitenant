ALTER TABLE erp_crm_quotation ADD CONSTRAINT erp_crm_quotation_scope_id
    UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_crm_quotation_conversion (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    quotation_id uuid PRIMARY KEY,
    quotation_revision integer NOT NULL,
    quotation_version integer NOT NULL,
    sales_order_id uuid NOT NULL UNIQUE,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, quotation_id) REFERENCES erp_crm_quotation (company_id, branch_id, id),
    FOREIGN KEY (quotation_id, quotation_revision) REFERENCES erp_crm_quotation_revision (quotation_id, revision),
    FOREIGN KEY (quotation_id, quotation_version) REFERENCES erp_crm_quotation_event (quotation_id, version),
    FOREIGN KEY (company_id, branch_id, sales_order_id) REFERENCES erp_sales_order (company_id, branch_id, id)
);

CREATE TRIGGER erp_crm_quotation_conversion_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_quotation_conversion
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
