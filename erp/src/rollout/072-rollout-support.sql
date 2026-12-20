CREATE TABLE erp_rollout_support_issue (
    id uuid PRIMARY KEY,
    cutover_id uuid NOT NULL REFERENCES erp_rollout_parallel_cutover (id),
    category text NOT NULL CHECK (category IN ('DOCUMENT_REJECTION', 'RECONCILIATION', 'PERFORMANCE', 'OPERATIONAL')),
    severity text NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 160),
    summary text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX erp_rollout_support_issue_reference ON erp_rollout_support_issue (cutover_id, lower(reference));
CREATE INDEX erp_rollout_support_issue_feed ON erp_rollout_support_issue (cutover_id, created_at DESC, id DESC);

CREATE TABLE erp_rollout_support_issue_event (
    issue_id uuid NOT NULL REFERENCES erp_rollout_support_issue (id),
    sequence integer NOT NULL CHECK (sequence > 0),
    action text NOT NULL,
    status text NOT NULL,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    evidence_reference text CHECK (char_length(evidence_reference) BETWEEN 1 AND 160),
    actor_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (issue_id, sequence),
    CHECK ((action = 'start' AND status = 'IN_PROGRESS') OR (action = 'resolve' AND status = 'RESOLVED')
        OR (action = 'close' AND status = 'CLOSED') OR (action = 'reopen' AND status = 'IN_PROGRESS')),
    CHECK (action <> 'resolve' OR evidence_reference IS NOT NULL)
);

CREATE TRIGGER erp_rollout_support_issue_immutable BEFORE UPDATE OR DELETE ON erp_rollout_support_issue
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_support_issue_event_immutable BEFORE UPDATE OR DELETE ON erp_rollout_support_issue_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
