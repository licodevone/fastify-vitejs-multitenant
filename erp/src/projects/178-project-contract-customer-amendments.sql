CREATE TABLE erp_project_contract_customer_amendment (
    contract_id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    customer_name text NOT NULL,
    customer_version integer NOT NULL CHECK (customer_version > 0),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, project_id, contract_id)
        REFERENCES erp_project_contract (company_id, branch_id, project_id, id),
    FOREIGN KEY (company_id, customer_id) REFERENCES erp_partner (company_id, id)
);

CREATE FUNCTION erp_guard_project_contract_customer_amendment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project contract customer amendment is immutable';
    END IF;
    IF EXISTS (
        SELECT 1 FROM erp_project_contract contract
        WHERE contract.id = NEW.contract_id AND contract.company_id = NEW.company_id
          AND contract.branch_id = NEW.branch_id AND contract.project_id = NEW.project_id
          AND contract.customer_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Project contract has an original customer';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_project_contract_customer_amendment_history
    BEFORE INSERT OR UPDATE OR DELETE ON erp_project_contract_customer_amendment
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_contract_customer_amendment();
