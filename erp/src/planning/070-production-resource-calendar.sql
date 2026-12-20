CREATE TABLE erp_production_resource_calendar (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    resource_id uuid NOT NULL,
    work_date date NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
    opens_at time,
    closes_at time,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, resource_id, work_date, revision),
    FOREIGN KEY (company_id, branch_id, resource_id) REFERENCES erp_production_resource (company_id, branch_id, id),
    CHECK ((status = 'OPEN' AND opens_at IS NOT NULL AND closes_at IS NOT NULL AND opens_at < closes_at)
        OR (status = 'CLOSED' AND opens_at IS NULL AND closes_at IS NULL))
);

CREATE TRIGGER erp_production_resource_calendar_immutable BEFORE UPDATE OR DELETE ON erp_production_resource_calendar
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
