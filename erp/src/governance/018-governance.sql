CREATE TABLE erp_risk_register (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
    description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1000),
    likelihood integer NOT NULL CHECK (likelihood BETWEEN 1 AND 5),
    impact integer NOT NULL CHECK (impact BETWEEN 1 AND 5),
    score integer GENERATED ALWAYS AS (likelihood * impact) STORED,
    owner_id text NOT NULL,
    reviewer_id text NOT NULL,
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'MITIGATING', 'CLOSED')),
    mitigation text CHECK (length(mitigation) BETWEEN 1 AND 1200),
    review_decision text CHECK (review_decision IN ('approve', 'changes_requested')),
    review_note text CHECK (length(review_note) BETWEEN 1 AND 800),
    reviewed_at timestamptz,
    closed_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK (owner_id <> reviewer_id),
    CHECK ((status = 'OPEN') = (mitigation IS NULL)),
    CHECK ((review_decision IS NULL) = (review_note IS NULL) AND (review_note IS NULL) = (reviewed_at IS NULL)),
    CHECK (review_decision IS NULL OR status IN ('MITIGATING', 'CLOSED')),
    CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL)),
    CHECK (status <> 'CLOSED' OR (review_decision IS NOT NULL AND review_decision = 'approve')),
    CHECK (closed_at IS NULL OR closed_at >= reviewed_at)
);

CREATE INDEX erp_risk_register_scope ON erp_risk_register (company_id, branch_id, id);

CREATE TABLE erp_risk_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    risk_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL CHECK (action IN ('create', 'mitigate', 'review', 'close', 'reopen')),
    actor_id text NOT NULL,
    note text,
    before_snapshot jsonb,
    after_snapshot jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, risk_id) REFERENCES erp_risk_register (company_id, branch_id, id),
    UNIQUE (risk_id, version)
);

CREATE INDEX erp_risk_event_scope ON erp_risk_event (company_id, branch_id, risk_id, version);

CREATE TRIGGER erp_risk_event_append_only BEFORE UPDATE OR DELETE ON erp_risk_event
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
