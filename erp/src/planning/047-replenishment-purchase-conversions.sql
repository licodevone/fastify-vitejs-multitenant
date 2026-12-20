ALTER TABLE erp_purchase
    ADD CONSTRAINT erp_purchase_scope_id UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_replenishment_purchase_conversion (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    proposal_id uuid NOT NULL,
    line_number integer NOT NULL CHECK (line_number > 0),
    purchase_id uuid NOT NULL UNIQUE,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    PRIMARY KEY (company_id, branch_id, proposal_id, line_number),
    FOREIGN KEY (company_id, branch_id, proposal_id) REFERENCES erp_replenishment_proposal (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, purchase_id) REFERENCES erp_purchase (company_id, branch_id, id)
);

CREATE TRIGGER erp_replenishment_purchase_conversion_append_only
    BEFORE UPDATE OR DELETE ON erp_replenishment_purchase_conversion
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
