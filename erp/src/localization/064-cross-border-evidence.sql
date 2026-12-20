CREATE TABLE erp_cross_border_evidence (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_cross_border_evidence_scope
    ON erp_cross_border_evidence (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_cross_border_evidence_review (
    evidence_id uuid PRIMARY KEY REFERENCES erp_cross_border_evidence (id),
    status text NOT NULL CHECK (status IN ('APPROVED', 'RETURNED')),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400)
);

CREATE TRIGGER erp_cross_border_evidence_append_only
    BEFORE UPDATE OR DELETE ON erp_cross_border_evidence
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_cross_border_evidence_review_append_only
    BEFORE UPDATE OR DELETE ON erp_cross_border_evidence_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
