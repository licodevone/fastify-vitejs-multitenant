CREATE TABLE erp_crm_service_level_policy (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    target_minutes integer NOT NULL CHECK (target_minutes BETWEEN 1 AND 43200),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE (company_id, branch_id, version),
    UNIQUE (company_id, branch_id, id, version, target_minutes),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TRIGGER erp_crm_service_level_policy_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_service_level_policy
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

ALTER TABLE erp_crm_service_ticket
    ADD COLUMN policy_id uuid,
    ADD COLUMN policy_version integer,
    ADD COLUMN target_minutes integer,
    ADD COLUMN due_at timestamptz,
    ADD COLUMN resolved_at timestamptz,
    ADD CONSTRAINT erp_crm_service_level_snapshot_fk
        FOREIGN KEY (company_id, branch_id, policy_id, policy_version, target_minutes)
        REFERENCES erp_crm_service_level_policy (company_id, branch_id, id, version, target_minutes),
    ADD CONSTRAINT erp_crm_service_level_clock_check CHECK (
        (policy_id IS NULL AND policy_version IS NULL AND target_minutes IS NULL AND due_at IS NULL AND resolved_at IS NULL)
        OR (
            policy_id IS NOT NULL AND policy_version IS NOT NULL AND target_minutes IS NOT NULL
            AND due_at IS NOT NULL AND due_at = created_at + make_interval(mins => target_minutes)
            AND ((status IN ('RESOLVED', 'CLOSED') AND resolved_at IS NOT NULL AND resolved_at >= created_at)
                OR (status IN ('OPEN', 'IN_PROGRESS') AND resolved_at IS NULL))
        )
    );

CREATE FUNCTION erp_crm_guard_service_level_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.policy_id, OLD.policy_version, OLD.target_minutes, OLD.due_at, OLD.created_at)
        IS DISTINCT FROM (NEW.policy_id, NEW.policy_version, NEW.target_minutes, NEW.due_at, NEW.created_at) THEN
        RAISE EXCEPTION 'CRM service level snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_crm_service_level_snapshot_immutable
    BEFORE UPDATE ON erp_crm_service_ticket FOR EACH ROW EXECUTE FUNCTION erp_crm_guard_service_level_snapshot();
