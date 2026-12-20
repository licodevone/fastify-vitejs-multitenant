CREATE TABLE erp_control_test_recurrence (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    risk_id uuid NOT NULL,
    anchor_id uuid NOT NULL REFERENCES erp_control_test_schedule(id),
    control_code text NOT NULL,
    starts_in date NOT NULL CHECK (EXTRACT(DAY FROM starts_in) = 1),
    ends_in date NOT NULL CHECK (EXTRACT(DAY FROM ends_in) = 1),
    interval_months integer NOT NULL CHECK (interval_months IN (1, 3, 6, 12)),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_note text CHECK (length(btrim(review_note)) BETWEEN 1 AND 800),
    CHECK (ends_in >= starts_in + make_interval(months => interval_months) AND ends_in <= starts_in + interval '5 years'),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, risk_id) REFERENCES erp_risk_register(company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_control_test_recurrence_active_anchor
    ON erp_control_test_recurrence(anchor_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_control_test_recurrence_scope
    ON erp_control_test_recurrence(company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_control_test_recurrence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test recurrence history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' OR NOT EXISTS (
            SELECT 1 FROM erp_control_test_schedule anchor
            WHERE anchor.id = NEW.anchor_id AND anchor.company_id = NEW.company_id AND anchor.branch_id = NEW.branch_id
              AND anchor.risk_id = NEW.risk_id AND anchor.control_code = NEW.control_code
              AND anchor.period = NEW.starts_in AND anchor.status = 'APPROVED'
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test recurrence starts pending with a matching approved anchor';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
        OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_note'])
           IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_note']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Control test recurrence history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_control_test_recurrence_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_control_test_recurrence FOR EACH ROW EXECUTE FUNCTION erp_guard_control_test_recurrence();

ALTER TABLE erp_control_test_schedule ADD COLUMN recurrence_id uuid REFERENCES erp_control_test_recurrence(id);
CREATE UNIQUE INDEX erp_control_test_schedule_recurrence_occurrence
    ON erp_control_test_schedule(recurrence_id, period) WHERE recurrence_id IS NOT NULL;

CREATE FUNCTION erp_guard_generated_control_test_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.recurrence_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM erp_control_test_recurrence rule
        WHERE rule.id = NEW.recurrence_id AND rule.company_id = NEW.company_id AND rule.branch_id = NEW.branch_id
          AND rule.risk_id = NEW.risk_id AND rule.control_code = NEW.control_code AND rule.status = 'APPROVED'
          AND NEW.period > rule.starts_in AND NEW.period <= rule.ends_in
          AND (extract(year FROM age(NEW.period, rule.starts_in))::int * 12
               + extract(month FROM age(NEW.period, rule.starts_in))::int) % rule.interval_months = 0
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Generated control test schedule must match its approved recurrence';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_generated_control_test_schedule_before_insert BEFORE INSERT
    ON erp_control_test_schedule FOR EACH ROW EXECUTE FUNCTION erp_guard_generated_control_test_schedule();
