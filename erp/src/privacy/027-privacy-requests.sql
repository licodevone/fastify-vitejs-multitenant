CREATE TABLE erp_privacy_request (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    external_reference uuid NOT NULL,
    request_type text NOT NULL CHECK (request_type IN (
        'ACCESS', 'RECTIFICATION', 'ERASURE', 'RESTRICTION', 'PORTABILITY', 'OBJECTION', 'CONSENT_WITHDRAWAL', 'OTHER'
    )),
    status text NOT NULL CHECK (status IN ('RECEIVED', 'VERIFIED', 'VERIFICATION_FAILED', 'DECIDED', 'CLOSED')),
    received_date date NOT NULL,
    target_date date CHECK (target_date >= received_date),
    verification_outcome text CHECK (verification_outcome IN ('VERIFIED', 'VERIFICATION_FAILED')),
    verification_date date CHECK (verification_date >= received_date),
    decision text CHECK (decision IN ('APPROVED', 'PARTIALLY_APPROVED', 'DENIED')),
    decision_date date CHECK (decision_date >= verification_date),
    closure_date date CHECK (closure_date >= decision_date),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, external_reference),
    CHECK ((status = 'RECEIVED') = (verification_outcome IS NULL)),
    CHECK ((verification_outcome IS NULL) = (verification_date IS NULL)),
    CHECK ((status IN ('DECIDED', 'CLOSED')) = (decision IS NOT NULL)),
    CHECK ((decision IS NULL) = (decision_date IS NULL)),
    CHECK ((status = 'CLOSED') = (closure_date IS NOT NULL)),
    CHECK (status NOT IN ('VERIFIED', 'VERIFICATION_FAILED') OR status = verification_outcome),
    CHECK (verification_outcome <> 'VERIFICATION_FAILED' OR decision IS NULL OR decision = 'DENIED')
);

CREATE INDEX erp_privacy_request_scope
    ON erp_privacy_request (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_privacy_request_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES erp_privacy_request (id),
    action text NOT NULL CHECK (action IN ('create', 'verify', 'decide', 'close')),
    actor_id text NOT NULL,
    previous_status text,
    next_status text NOT NULL,
    effective_date date NOT NULL,
    evidence_reference uuid,
    verification_outcome text CHECK (verification_outcome IN ('VERIFIED', 'VERIFICATION_FAILED')),
    decision text CHECK (decision IN ('APPROVED', 'PARTIALLY_APPROVED', 'DENIED')),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((action = 'create') = (evidence_reference IS NULL)),
    CHECK ((action = 'verify') = (verification_outcome IS NOT NULL)),
    CHECK ((action = 'decide') = (decision IS NOT NULL)),
    UNIQUE (request_id, action),
    UNIQUE (request_id, actor_id)
);
