CREATE UNIQUE INDEX erp_project_measurement_scope ON erp_project_measurement(company_id, branch_id, project_id, id);

CREATE TABLE erp_project_billing (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    measurement_id uuid NOT NULL,
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, project_id, measurement_id)
        REFERENCES erp_project_measurement(company_id, branch_id, project_id, id)
);

CREATE UNIQUE INDEX erp_project_billing_reference ON erp_project_billing(company_id, branch_id, lower(reference));
CREATE UNIQUE INDEX erp_project_billing_live_measurement ON erp_project_billing(measurement_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_project_billing_scope ON erp_project_billing(company_id, branch_id, project_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_project_billing_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project billing history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' OR NOT EXISTS (
            SELECT 1 FROM erp_project_measurement measurement
            WHERE measurement.company_id = NEW.company_id AND measurement.branch_id = NEW.branch_id
                AND measurement.project_id = NEW.project_id AND measurement.id = NEW.measurement_id
                AND measurement.status = 'APPROVED'
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project billing requires an approved measurement and starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project billing history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_billing_history BEFORE INSERT OR UPDATE OR DELETE ON erp_project_billing
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_billing_history();
