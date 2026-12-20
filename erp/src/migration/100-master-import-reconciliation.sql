CREATE TABLE erp_master_import_batch (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    partner_count integer NOT NULL CHECK (partner_count BETWEEN 0 AND 100),
    product_count integer NOT NULL CHECK (product_count BETWEEN 0 AND 100),
    lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (partner_count + product_count BETWEEN 1 AND 100),
    CHECK (jsonb_array_length(lines) = partner_count + product_count),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_master_import_batch_scope ON erp_master_import_batch (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_master_import_review (
    batch_id uuid PRIMARY KEY REFERENCES erp_master_import_batch (id),
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400),
    evidence_reference text NOT NULL CHECK (length(trim(evidence_reference)) BETWEEN 1 AND 160),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_master_import_preserve_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Master import evidence is immutable';
END;
$$;

CREATE TRIGGER erp_master_import_batch_immutable BEFORE UPDATE OR DELETE ON erp_master_import_batch
    FOR EACH ROW EXECUTE FUNCTION erp_master_import_preserve_evidence();
CREATE TRIGGER erp_master_import_review_immutable BEFORE UPDATE OR DELETE ON erp_master_import_review
    FOR EACH ROW EXECUTE FUNCTION erp_master_import_preserve_evidence();
