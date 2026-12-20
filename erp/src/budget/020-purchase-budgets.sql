CREATE TABLE erp_cost_center (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, code)
);

CREATE TABLE erp_budget_limit (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    cost_center_id uuid NOT NULL,
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
    status text NOT NULL CHECK (status IN ('DRAFT', 'APPROVED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    approved_by text,
    approved_at timestamptz,
    approval_reason text,
    FOREIGN KEY (company_id, branch_id, cost_center_id) REFERENCES erp_cost_center (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, cost_center_id, period, currency),
    CHECK ((status = 'APPROVED') = (approved_by IS NOT NULL)),
    CHECK ((approved_by IS NULL) = (approved_at IS NULL) AND (approved_at IS NULL) = (approval_reason IS NULL)),
    CHECK (approved_by IS DISTINCT FROM created_by)
);

CREATE TABLE erp_purchase_budget_allocation (
    purchase_id uuid NOT NULL REFERENCES erp_purchase (id),
    revision integer NOT NULL CHECK (revision > 0),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    budget_id uuid NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
    status text NOT NULL CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
    reserved_by text NOT NULL,
    reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    committed_by text,
    committed_at timestamptz,
    released_by text,
    released_at timestamptz,
    release_action text CHECK (release_action IN ('reject', 'amend', 'cancel')),
    PRIMARY KEY (purchase_id, revision),
    FOREIGN KEY (company_id, branch_id, budget_id) REFERENCES erp_budget_limit (company_id, branch_id, id),
    CHECK ((committed_by IS NULL) = (committed_at IS NULL)),
    CHECK ((released_by IS NULL) = (released_at IS NULL) AND (released_at IS NULL) = (release_action IS NULL)),
    CHECK ((status = 'RELEASED') = (released_by IS NOT NULL)),
    CHECK (status <> 'COMMITTED' OR committed_by IS NOT NULL)
);

CREATE INDEX erp_purchase_budget_active_by_limit ON erp_purchase_budget_allocation (budget_id, status)
    INCLUDE (amount_minor) WHERE status IN ('RESERVED', 'COMMITTED');
