CREATE TABLE erp_project_contract (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL UNIQUE,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    agreed_minor bigint NOT NULL CHECK (agreed_minor BETWEEN 1 AND 9007199254740991),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, project_id) REFERENCES erp_project (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, project_id, id)
);

CREATE UNIQUE INDEX erp_project_contract_reference
    ON erp_project_contract(company_id, branch_id, lower(reference));

CREATE TABLE erp_project_measurement (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    contract_id uuid NOT NULL,
    milestone_id uuid NOT NULL,
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    measured_on date NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    FOREIGN KEY (company_id, branch_id, project_id, contract_id)
        REFERENCES erp_project_contract (company_id, branch_id, project_id, id),
    FOREIGN KEY (company_id, branch_id, project_id, milestone_id)
        REFERENCES erp_project_milestone (company_id, branch_id, project_id, id)
);

CREATE UNIQUE INDEX erp_project_measurement_reference ON erp_project_measurement(contract_id, lower(reference));
CREATE INDEX erp_project_measurement_lookup ON erp_project_measurement(contract_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_project_measurement_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'erp_project_contract' OR TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project contract and measurement history is immutable';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project measurement history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_contract_history BEFORE UPDATE OR DELETE ON erp_project_contract
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_measurement_history();
CREATE TRIGGER erp_project_measurement_history BEFORE UPDATE OR DELETE ON erp_project_measurement
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_measurement_history();
