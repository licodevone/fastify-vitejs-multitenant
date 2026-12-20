CREATE TABLE erp_production_resource_weekly_calendar (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    resource_id uuid NOT NULL,
    weekday integer NOT NULL CHECK (weekday BETWEEN 1 AND 7),
    effective_from date NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
    opens_at time,
    closes_at time,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, resource_id, weekday, effective_from, revision),
    FOREIGN KEY (company_id, branch_id, resource_id) REFERENCES erp_production_resource (company_id, branch_id, id),
    CHECK ((status = 'OPEN' AND opens_at IS NOT NULL AND closes_at IS NOT NULL AND opens_at < closes_at)
        OR (status = 'CLOSED' AND opens_at IS NULL AND closes_at IS NULL))
);

CREATE TRIGGER erp_production_resource_weekly_calendar_immutable
    BEFORE UPDATE OR DELETE ON erp_production_resource_weekly_calendar
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_production_effective_calendar(text, text, uuid, date)
RETURNS TABLE(status text, opens_at time, closes_at time)
LANGUAGE sql STABLE AS $$
    SELECT calendar.status, calendar.opens_at, calendar.closes_at
    FROM (
        (SELECT daily.status, daily.opens_at, daily.closes_at, 1 AS precedence
         FROM erp_production_resource_calendar daily
         WHERE daily.company_id = $1 AND daily.branch_id = $2 AND daily.resource_id = $3 AND daily.work_date = $4
         ORDER BY daily.revision DESC LIMIT 1)
        UNION ALL
        (SELECT weekly.status, weekly.opens_at, weekly.closes_at, 2 AS precedence
         FROM erp_production_resource_weekly_calendar weekly
         WHERE weekly.company_id = $1 AND weekly.branch_id = $2 AND weekly.resource_id = $3
           AND weekly.weekday = extract(isodow FROM $4)::integer AND weekly.effective_from <= $4
         ORDER BY weekly.effective_from DESC, weekly.revision DESC LIMIT 1)
    ) calendar
    ORDER BY calendar.precedence LIMIT 1;
$$;
