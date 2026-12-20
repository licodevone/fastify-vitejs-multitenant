CREATE TABLE erp_rollout_cutover_rehearsal (
    id uuid PRIMARY KEY,
    cutover_id uuid NOT NULL REFERENCES erp_rollout_parallel_cutover (id),
    reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 160),
    backup_reference text NOT NULL CHECK (char_length(backup_reference) BETWEEN 1 AND 160),
    restoration_reference text NOT NULL CHECK (char_length(restoration_reference) BETWEEN 1 AND 160),
    baseline_count bigint NOT NULL CHECK (baseline_count >= 0),
    restored_count bigint NOT NULL CHECK (restored_count >= 0),
    target_minutes integer NOT NULL CHECK (target_minutes > 0),
    elapsed_minutes integer NOT NULL CHECK (elapsed_minutes >= 0),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX erp_rollout_cutover_rehearsal_reference
    ON erp_rollout_cutover_rehearsal (cutover_id, lower(reference));
CREATE INDEX erp_rollout_cutover_rehearsal_history
    ON erp_rollout_cutover_rehearsal (cutover_id, created_at DESC, id DESC);

CREATE TABLE erp_rollout_cutover_rehearsal_review (
    rehearsal_id uuid PRIMARY KEY REFERENCES erp_rollout_cutover_rehearsal (id),
    status text NOT NULL CHECK (status IN ('CONFIRMED', 'RETURNED')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER erp_rollout_cutover_rehearsal_immutable BEFORE UPDATE OR DELETE ON erp_rollout_cutover_rehearsal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_cutover_rehearsal_review_immutable BEFORE UPDATE OR DELETE ON erp_rollout_cutover_rehearsal_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
