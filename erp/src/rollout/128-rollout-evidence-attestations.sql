ALTER TABLE erp_rollout_wave ADD UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_rollout_evidence_attestation (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    wave_id uuid NOT NULL,
    bundle jsonb NOT NULL CHECK (jsonb_typeof(bundle) = 'object' AND bundle ? 'schemaVersion'),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'RETURNED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, wave_id) REFERENCES erp_rollout_wave (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_rollout_evidence_attestation_pending ON erp_rollout_evidence_attestation(wave_id) WHERE status = 'PENDING';
CREATE INDEX erp_rollout_evidence_attestation_history ON erp_rollout_evidence_attestation(wave_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_rollout_evidence_attestation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Evidence attestation history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Evidence attestation starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Evidence attestation history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_rollout_evidence_attestation_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_rollout_evidence_attestation FOR EACH ROW EXECUTE FUNCTION erp_guard_rollout_evidence_attestation();
