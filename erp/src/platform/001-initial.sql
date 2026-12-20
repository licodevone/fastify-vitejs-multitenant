CREATE TABLE erp_company (
    id text PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE erp_branch (
    company_id text NOT NULL REFERENCES erp_company (id),
    id text NOT NULL,
    name text NOT NULL,
    jurisdiction text NOT NULL,
    PRIMARY KEY (company_id, id)
);

CREATE TABLE erp_purchase (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    snapshot jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_purchase_scope_order
    ON erp_purchase (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_action_request (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    actor_id text NOT NULL,
    request_key text NOT NULL,
    fingerprint text NOT NULL,
    result jsonb,
    PRIMARY KEY (company_id, branch_id, actor_id, request_key),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_purchase_action (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    purchase_id uuid NOT NULL REFERENCES erp_purchase (id),
    actor_id text NOT NULL,
    action text NOT NULL,
    request_key text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE erp_external_reference (
    company_id text NOT NULL REFERENCES erp_company (id),
    kind text NOT NULL,
    issuer text NOT NULL,
    external_id text NOT NULL,
    purchase_id uuid NOT NULL REFERENCES erp_purchase (id),
    PRIMARY KEY (company_id, kind, issuer, external_id)
);
