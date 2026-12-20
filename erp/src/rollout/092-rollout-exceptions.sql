ALTER TABLE erp_rollout_support_issue ADD UNIQUE (cutover_id, id);

CREATE TABLE erp_rollout_exception (
    id uuid PRIMARY KEY,
    cutover_id uuid NOT NULL REFERENCES erp_rollout_parallel_cutover (id),
    issue_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    decision text NOT NULL CHECK (decision IN ('INTERRUPT', 'CONTINUE')),
    evidence_reference text NOT NULL CHECK (char_length(evidence_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (cutover_id, revision),
    UNIQUE (id, created_by),
    FOREIGN KEY (cutover_id, issue_id) REFERENCES erp_rollout_support_issue (cutover_id, id)
);

CREATE TABLE erp_rollout_exception_review (
    exception_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('CONFIRMED', 'RETURNED')),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (exception_id, created_by) REFERENCES erp_rollout_exception (id, created_by)
);

CREATE TRIGGER erp_rollout_exception_immutable BEFORE UPDATE OR DELETE ON erp_rollout_exception
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_exception_review_immutable BEFORE UPDATE OR DELETE ON erp_rollout_exception_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
