CREATE TABLE erp_maintenance_part_account_mapping (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    debit_account text NOT NULL,
    credit_account text NOT NULL CHECK (credit_account <> debit_account),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch(company_id, id),
    FOREIGN KEY (company_id, debit_account) REFERENCES erp_chart_account(company_id, code),
    FOREIGN KEY (company_id, credit_account) REFERENCES erp_chart_account(company_id, code),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_maintenance_mapping_pending
    ON erp_maintenance_part_account_mapping(company_id, branch_id, currency) WHERE status = 'PENDING';
CREATE INDEX erp_maintenance_mapping_current
    ON erp_maintenance_part_account_mapping(company_id, branch_id, currency, sequence DESC) WHERE status = 'APPROVED';

CREATE FUNCTION erp_guard_maintenance_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance account mapping history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance account mapping starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance account mapping history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_maintenance_mapping_history BEFORE INSERT OR UPDATE OR DELETE ON erp_maintenance_part_account_mapping
    FOR EACH ROW EXECUTE FUNCTION erp_guard_maintenance_mapping();
