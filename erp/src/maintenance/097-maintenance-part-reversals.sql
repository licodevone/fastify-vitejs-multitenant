ALTER TABLE erp_maintenance_part ADD UNIQUE (id, company_id, branch_id, order_id);

CREATE TABLE erp_maintenance_part_reversal (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    order_id uuid NOT NULL,
    part_id uuid NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, created_by),
    FOREIGN KEY (part_id, company_id, branch_id, order_id)
        REFERENCES erp_maintenance_part (id, company_id, branch_id, order_id)
);

CREATE INDEX erp_maintenance_reversal_branch ON erp_maintenance_part_reversal (company_id, branch_id, created_at DESC, id DESC);
CREATE INDEX erp_maintenance_reversal_part ON erp_maintenance_part_reversal (part_id);

CREATE TABLE erp_maintenance_part_reversal_review (
    reversal_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    FOREIGN KEY (reversal_id, created_by) REFERENCES erp_maintenance_part_reversal (id, created_by)
);

CREATE FUNCTION erp_immutable_maintenance_part_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Maintenance part reversal history cannot be rewritten';
END;
$$;

CREATE TRIGGER erp_maintenance_part_reversal_immutable BEFORE UPDATE OR DELETE ON erp_maintenance_part_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_immutable_maintenance_part_reversal();
CREATE TRIGGER erp_maintenance_part_reversal_review_immutable BEFORE UPDATE OR DELETE ON erp_maintenance_part_reversal_review
    FOR EACH ROW EXECUTE FUNCTION erp_immutable_maintenance_part_reversal();
