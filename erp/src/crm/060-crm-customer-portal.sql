CREATE TABLE erp_crm_customer_portal_grant (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    partner_id uuid REFERENCES erp_partner (id),
    partner_name text,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    changed_by text NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (company_id, branch_id, version),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK ((partner_id IS NULL) = (partner_name IS NULL))
);

CREATE TRIGGER erp_crm_customer_portal_grant_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_customer_portal_grant
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE INDEX erp_crm_customer_portal_ticket_lookup ON erp_crm_service_ticket
    (company_id, branch_id, partner_id, updated_at DESC, id DESC);

CREATE INDEX erp_crm_customer_portal_order_lookup ON erp_sales_order
    (company_id, branch_id, (snapshot->'customerPartner'->>'id'), updated_at DESC, id DESC)
    WHERE snapshot->>'status' IN ('CONFIRMED', 'PARTIALLY_SHIPPED', 'SHIPPED');
