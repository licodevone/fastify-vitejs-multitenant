CREATE TABLE erp_control_test_schedule (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    risk_id uuid NOT NULL,
    control_code text NOT NULL CHECK (control_code ~ '^[A-Z0-9][A-Z0-9._/-]{0,59}$'),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_note text CHECK (length(btrim(review_note)) BETWEEN 1 AND 800),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, risk_id) REFERENCES erp_risk_register (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_control_test_schedule_active
    ON erp_control_test_schedule (risk_id, control_code, period) WHERE status <> 'REJECTED';
CREATE INDEX erp_control_test_schedule_branch
    ON erp_control_test_schedule (company_id, branch_id, period DESC, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_control_test_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test schedule history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test schedule starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_note'])
           IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_note']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test schedule history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_control_test_schedule_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_control_test_schedule FOR EACH ROW EXECUTE FUNCTION erp_guard_control_test_schedule();
