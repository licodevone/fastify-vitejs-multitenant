CREATE TABLE erp_rollout_parallel_observation (
    id uuid PRIMARY KEY,
    wave_id uuid NOT NULL REFERENCES erp_rollout_wave (id),
    business_date date NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    legacy_reference text NOT NULL CHECK (char_length(legacy_reference) BETWEEN 1 AND 160),
    erp_reference text NOT NULL CHECK (char_length(erp_reference) BETWEEN 1 AND 160),
    checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array' AND jsonb_array_length(checks) BETWEEN 1 AND 30),
    has_difference boolean NOT NULL,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (wave_id, business_date, revision)
);

CREATE TABLE erp_rollout_parallel_review (
    observation_id uuid PRIMARY KEY REFERENCES erp_rollout_parallel_observation (id),
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE erp_rollout_parallel_cutover (
    id uuid PRIMARY KEY,
    wave_id uuid NOT NULL UNIQUE REFERENCES erp_rollout_wave (id),
    observation_ids uuid[] NOT NULL CHECK (cardinality(observation_ids) >= 2),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    authorized_by text NOT NULL,
    authorized_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER erp_rollout_parallel_observation_immutable BEFORE UPDATE OR DELETE ON erp_rollout_parallel_observation
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_parallel_review_immutable BEFORE UPDATE OR DELETE ON erp_rollout_parallel_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_rollout_parallel_cutover_immutable BEFORE UPDATE OR DELETE ON erp_rollout_parallel_cutover
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
