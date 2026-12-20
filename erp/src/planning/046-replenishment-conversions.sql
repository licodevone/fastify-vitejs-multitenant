ALTER TABLE erp_replenishment_proposal
    ADD CONSTRAINT erp_replenishment_proposal_scope_id UNIQUE (company_id, branch_id, id);

ALTER TABLE erp_production_order
    ADD CONSTRAINT erp_production_order_scope_id UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_replenishment_production_conversion (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    proposal_id uuid NOT NULL,
    line_number integer NOT NULL CHECK (line_number > 0),
    production_order_id uuid NOT NULL UNIQUE,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    PRIMARY KEY (company_id, branch_id, proposal_id, line_number),
    FOREIGN KEY (company_id, branch_id, proposal_id) REFERENCES erp_replenishment_proposal (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, production_order_id) REFERENCES erp_production_order (company_id, branch_id, id)
);

CREATE TRIGGER erp_replenishment_production_conversion_append_only
    BEFORE UPDATE OR DELETE ON erp_replenishment_production_conversion
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
