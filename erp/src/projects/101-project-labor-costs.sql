CREATE TABLE erp_project_labor_cost (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    hourly_rate_minor bigint NOT NULL CHECK (hourly_rate_minor BETWEEN 1 AND 9007199254740991),
    entry_ids uuid[] NOT NULL CHECK (cardinality(entry_ids) BETWEEN 1 AND 10000),
    approved_minutes bigint NOT NULL CHECK (approved_minutes BETWEEN cardinality(entry_ids) AND cardinality(entry_ids) * 1440),
    cost_minor numeric(26,0) NOT NULL CHECK (cost_minor = div(approved_minutes::numeric * hourly_rate_minor + 30, 60)),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz,
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, project_id) REFERENCES erp_project (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_project_labor_cost_live_period ON erp_project_labor_cost(project_id, period) WHERE status <> 'REJECTED';
CREATE INDEX erp_project_labor_cost_scope ON erp_project_labor_cost(company_id, branch_id, project_id, period DESC, created_at DESC, id DESC);
CREATE INDEX erp_project_time_period_approved ON erp_project_time(company_id, branch_id, project_id, work_date, id) WHERE status = 'APPROVED';

CREATE FUNCTION erp_guard_project_labor_cost() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project labor cost history is immutable';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project labor cost history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_labor_cost_immutable BEFORE UPDATE OR DELETE ON erp_project_labor_cost
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_labor_cost();
