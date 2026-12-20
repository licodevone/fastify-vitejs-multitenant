CREATE TABLE erp_maintenance_asset (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9._/-]{0,59}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
    description text,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_maintenance_order (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_code text NOT NULL,
    type text NOT NULL CHECK (type IN ('corrective', 'preventive')),
    summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 400),
    status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    requested_by text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    due_at timestamptz,
    started_by text,
    started_at timestamptz,
    downtime boolean NOT NULL DEFAULT false,
    finished_by text,
    finished_at timestamptz,
    UNIQUE (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, asset_code) REFERENCES erp_maintenance_asset (company_id, branch_id, code),
    CHECK ((started_at IS NULL) = (started_by IS NULL)),
    CHECK ((finished_at IS NULL) = (finished_by IS NULL)),
    CHECK (started_at IS NULL OR started_at >= requested_at),
    CHECK (finished_at IS NULL OR finished_at >= coalesce(started_at, requested_at)),
    CHECK (
        (status = 'REQUESTED' AND started_at IS NULL AND finished_at IS NULL)
        OR (status = 'IN_PROGRESS' AND started_at IS NOT NULL AND finished_at IS NULL)
        OR (status = 'COMPLETED' AND started_at IS NOT NULL AND finished_at IS NOT NULL)
        OR (status = 'CANCELLED' AND finished_at IS NOT NULL)
    ),
    CHECK (NOT downtime OR started_at IS NOT NULL)
);

CREATE UNIQUE INDEX erp_maintenance_one_open_downtime
    ON erp_maintenance_order (company_id, branch_id, asset_code) WHERE downtime AND status = 'IN_PROGRESS';

CREATE INDEX erp_maintenance_order_branch ON erp_maintenance_order (company_id, branch_id, id);
CREATE INDEX erp_maintenance_order_asset ON erp_maintenance_order (company_id, branch_id, asset_code, id);
CREATE INDEX erp_maintenance_downtime_history
    ON erp_maintenance_order (company_id, branch_id, asset_code, finished_at DESC)
    WHERE downtime AND finished_at IS NOT NULL;

CREATE TABLE erp_maintenance_order_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    order_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('request', 'start', 'finish', 'cancel')),
    actor_id text NOT NULL,
    before_status text,
    after_status text NOT NULL,
    reason text,
    occurred_at timestamptz NOT NULL,
    FOREIGN KEY (company_id, branch_id, order_id) REFERENCES erp_maintenance_order (company_id, branch_id, id)
);

CREATE INDEX erp_maintenance_order_history_scope
    ON erp_maintenance_order_history (company_id, branch_id, order_id, id);
CREATE TRIGGER erp_maintenance_order_history_append_only
    BEFORE UPDATE OR DELETE ON erp_maintenance_order_history
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
