CREATE TABLE erp_maintenance_plan (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_code text NOT NULL,
    summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 400),
    interval_days integer NOT NULL CHECK (interval_days BETWEEN 1 AND 3650),
    first_due_on date NOT NULL CHECK (first_due_on >= '1000-01-01'),
    next_due_on date NOT NULL CHECK (next_due_on >= first_due_on AND next_due_on <= '9999-12-31'),
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED')),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, asset_code) REFERENCES erp_maintenance_asset (company_id, branch_id, code)
);

CREATE TABLE erp_maintenance_plan_event (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    plan_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL CHECK (action IN ('create', 'pause', 'resume', 'generate')),
    actor_id text NOT NULL,
    reason text,
    due_on date NOT NULL,
    order_id uuid UNIQUE,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, plan_id, version),
    FOREIGN KEY (company_id, branch_id, plan_id) REFERENCES erp_maintenance_plan (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, order_id) REFERENCES erp_maintenance_order (company_id, branch_id, id),
    CHECK ((action = 'generate') = (order_id IS NOT NULL)),
    CHECK ((action = 'create') = (reason IS NULL))
);

CREATE UNIQUE INDEX erp_maintenance_plan_one_order_per_occurrence
    ON erp_maintenance_plan_event (company_id, branch_id, plan_id, due_on) WHERE action = 'generate';

CREATE TRIGGER erp_maintenance_plan_event_append_only
    BEFORE UPDATE OR DELETE ON erp_maintenance_plan_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
