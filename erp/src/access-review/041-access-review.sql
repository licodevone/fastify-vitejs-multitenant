CREATE TABLE erp_access_review (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    persona_id text NOT NULL,
    grant_role text NOT NULL,
    approval_limit_minor bigint CHECK (approval_limit_minor >= 0),
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decision text CHECK (decision IN ('retain', 'remove', 'investigate')),
    decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 400),
    decided_by text,
    decided_at timestamptz,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, reference),
    CHECK (
        (decision IS NULL AND decision_reason IS NULL AND decided_by IS NULL AND decided_at IS NULL)
        OR
        (decision IS NOT NULL AND decision_reason IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL
         AND decided_by <> created_by AND decided_by <> persona_id)
    )
);

CREATE UNIQUE INDEX erp_access_review_one_pending_grant
    ON erp_access_review (company_id, branch_id, persona_id) WHERE decision IS NULL;

CREATE INDEX erp_access_review_scope_recent
    ON erp_access_review (company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_access_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Access review evidence cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF OLD.decision IS NOT NULL OR NEW.decision IS NULL OR
       ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.persona_id, NEW.grant_role, NEW.approval_limit_minor,
           NEW.reference, NEW.reason, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.persona_id, OLD.grant_role, OLD.approval_limit_minor,
           OLD.reference, OLD.reason, OLD.created_by, OLD.created_at) THEN
        RAISE EXCEPTION 'Access review evidence accepts one decision and preserves the original grant' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_access_review_guard
    BEFORE UPDATE OR DELETE ON erp_access_review
    FOR EACH ROW EXECUTE FUNCTION erp_guard_access_review();
