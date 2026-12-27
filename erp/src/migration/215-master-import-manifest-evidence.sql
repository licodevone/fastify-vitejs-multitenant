CREATE TABLE erp_master_import_manifest_evidence (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    source_reference text NOT NULL CHECK (length(trim(source_reference)) BETWEEN 1 AND 160),
    report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_master_manifest_evidence_scope ON erp_master_import_manifest_evidence
    (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_master_import_manifest_review (
    evidence_id uuid PRIMARY KEY REFERENCES erp_master_import_manifest_evidence (id),
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER erp_master_manifest_evidence_immutable BEFORE UPDATE OR DELETE ON erp_master_import_manifest_evidence
    FOR EACH ROW EXECUTE FUNCTION erp_master_import_preserve_evidence();
CREATE TRIGGER erp_master_manifest_review_immutable BEFORE UPDATE OR DELETE ON erp_master_import_manifest_review
    FOR EACH ROW EXECUTE FUNCTION erp_master_import_preserve_evidence();
