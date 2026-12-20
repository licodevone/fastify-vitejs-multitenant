CREATE TABLE erp_replenishment_proposal (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 100),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    scenario jsonb NOT NULL CHECK (jsonb_typeof(scenario) = 'object'),
    plan jsonb NOT NULL CHECK (jsonb_typeof(plan) = 'object' AND plan ? 'suggestions'
        AND jsonb_typeof(plan->'suggestions') = 'array' AND jsonb_array_length(plan->'suggestions') > 0),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz,
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_replenishment_proposal_reference
    ON erp_replenishment_proposal (company_id, branch_id, lower(reference));
CREATE INDEX erp_replenishment_proposal_scope
    ON erp_replenishment_proposal (company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_replenishment_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'The replenishment proposal cannot be deleted';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.reference, OLD.reason, OLD.scenario, OLD.plan, OLD.created_by, OLD.created_at)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.reference, NEW.reason, NEW.scenario, NEW.plan, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The replenishment proposal snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_replenishment_proposal_guard BEFORE UPDATE OR DELETE ON erp_replenishment_proposal
FOR EACH ROW EXECUTE FUNCTION erp_guard_replenishment_proposal();
