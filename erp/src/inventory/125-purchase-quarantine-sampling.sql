CREATE TABLE erp_purchase_quarantine_sample (
    id uuid PRIMARY KEY,
    hold_id uuid NOT NULL REFERENCES erp_purchase_quarantine(id),
    revision integer NOT NULL CHECK (revision > 0),
    sample_size bigint NOT NULL CHECK (sample_size BETWEEN 1 AND 9007199254740991),
    max_defective bigint NOT NULL CHECK (max_defective BETWEEN 0 AND sample_size),
    defective_count bigint NOT NULL CHECK (defective_count BETWEEN 0 AND sample_size),
    method text NOT NULL CHECK (length(btrim(method)) BETWEEN 1 AND 400),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (hold_id, revision),
    UNIQUE (id, created_by)
);

CREATE TABLE erp_purchase_quarantine_sample_review (
    sample_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (sample_id, created_by) REFERENCES erp_purchase_quarantine_sample(id, created_by)
);

CREATE TRIGGER erp_purchase_quarantine_sample_append_only BEFORE UPDATE OR DELETE ON erp_purchase_quarantine_sample
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_purchase_quarantine_sample_review_append_only BEFORE UPDATE OR DELETE ON erp_purchase_quarantine_sample_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
