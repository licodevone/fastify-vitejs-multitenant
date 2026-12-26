CREATE UNIQUE INDEX erp_project_billing_scope_id ON erp_project_billing(company_id, branch_id, project_id, id);

CREATE TABLE erp_project_billing_fiscal_reference (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    billing_id uuid NOT NULL,
    reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, project_id, billing_id)
        REFERENCES erp_project_billing(company_id, branch_id, project_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_project_billing_fiscal_reference_live
    ON erp_project_billing_fiscal_reference(billing_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_project_billing_fiscal_reference_history
    ON erp_project_billing_fiscal_reference(billing_id, sequence DESC);

CREATE FUNCTION erp_guard_project_billing_fiscal_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project billing fiscal reference history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' OR NOT EXISTS (
            SELECT 1 FROM erp_project_billing billing
            WHERE billing.company_id = NEW.company_id AND billing.branch_id = NEW.branch_id
              AND billing.project_id = NEW.project_id AND billing.id = NEW.billing_id AND billing.status = 'APPROVED'
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Fiscal reference requires approved billing and starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project billing fiscal reference history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_billing_fiscal_reference_history
    BEFORE INSERT OR UPDATE OR DELETE ON erp_project_billing_fiscal_reference
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_billing_fiscal_reference();
