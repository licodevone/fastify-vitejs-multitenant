ALTER TABLE erp_rollout_evidence_attestation ADD UNIQUE (company_id, branch_id, wave_id, id);

CREATE TABLE erp_rollout_pilot_acceptance (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    wave_id uuid NOT NULL,
    attestation_id uuid NOT NULL UNIQUE,
    readiness jsonb NOT NULL CHECK ((readiness->>'status' = 'READY'
        AND readiness->>'latestConfirmedId' = attestation_id::text) IS TRUE),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    accepted_by text NOT NULL,
    accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, wave_id, attestation_id)
        REFERENCES erp_rollout_evidence_attestation (company_id, branch_id, wave_id, id)
);

CREATE INDEX erp_rollout_pilot_acceptance_history
    ON erp_rollout_pilot_acceptance (wave_id, accepted_at DESC, id DESC);

CREATE TRIGGER erp_rollout_pilot_acceptance_immutable BEFORE UPDATE OR DELETE ON erp_rollout_pilot_acceptance
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
