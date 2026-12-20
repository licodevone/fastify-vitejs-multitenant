CREATE TABLE erp_rollout_cutover_window (
    id uuid PRIMARY KEY,
    cutover_id uuid NOT NULL REFERENCES erp_rollout_parallel_cutover (id),
    revision integer NOT NULL CHECK (revision > 0),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    communicated_at timestamptz NOT NULL,
    audience text NOT NULL CHECK (char_length(audience) BETWEEN 1 AND 160),
    communication_reference text NOT NULL CHECK (char_length(communication_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (cutover_id, revision),
    CHECK (communicated_at <= starts_at AND starts_at < ends_at AND communicated_at <= created_at)
);

CREATE TABLE erp_rollout_cutover_window_review (
    window_id uuid PRIMARY KEY REFERENCES erp_rollout_cutover_window (id),
    status text NOT NULL CHECK (status IN ('CONFIRMED', 'RETURNED')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER erp_rollout_cutover_window_immutable BEFORE UPDATE OR DELETE ON erp_rollout_cutover_window
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_cutover_window_review_immutable BEFORE UPDATE OR DELETE ON erp_rollout_cutover_window_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
