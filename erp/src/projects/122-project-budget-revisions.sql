CREATE TABLE erp_project_budget_revision (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    previous_amount_minor bigint NOT NULL CHECK (previous_amount_minor BETWEEN 0 AND 9007199254740991),
    proposed_amount_minor bigint NOT NULL CHECK (proposed_amount_minor BETWEEN 0 AND 9007199254740991),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    CHECK (previous_amount_minor <> proposed_amount_minor),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, project_id) REFERENCES erp_project (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_project_budget_revision_pending ON erp_project_budget_revision(project_id) WHERE status = 'PENDING';
CREATE INDEX erp_project_budget_revision_history ON erp_project_budget_revision(project_id, sequence DESC);

CREATE FUNCTION erp_guard_project_budget_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project budget revision history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project budget revision starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project budget revision history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_budget_revision_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_project_budget_revision FOR EACH ROW EXECUTE FUNCTION erp_guard_project_budget_revision();
