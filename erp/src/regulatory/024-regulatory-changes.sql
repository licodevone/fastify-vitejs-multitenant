CREATE TABLE erp_regulatory_change (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    title text NOT NULL,
    jurisdiction text NOT NULL,
    effective_date date NOT NULL,
    source_url text NOT NULL CHECK (source_url LIKE 'https://%'),
    impact text NOT NULL,
    status text NOT NULL CHECK (status IN (
        'DRAFT', 'PREPARED', 'SIMULATED', 'IN_REVIEW', 'APPROVED', 'ACTIVATION_RECORDED'
    )),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_regulatory_change_scope
    ON erp_regulatory_change (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_regulatory_change_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    change_id uuid NOT NULL REFERENCES erp_regulatory_change (id),
    action text NOT NULL CHECK (action IN (
        'create', 'revise', 'prepare', 'simulate', 'submit', 'request_changes', 'approve', 'record_activation'
    )),
    previous_status text,
    next_status text NOT NULL,
    actor_id text NOT NULL,
    reason text,
    evidence_reference text,
    details jsonb,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((action = 'create') = (reason IS NULL)),
    CHECK ((action IN ('prepare', 'simulate', 'record_activation')) = (evidence_reference IS NOT NULL)),
    CHECK ((action = 'revise') = (details IS NOT NULL))
);

CREATE INDEX erp_regulatory_change_event_history ON erp_regulatory_change_event (change_id, id);
