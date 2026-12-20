CREATE TABLE erp_transport_fiscal_preview (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    transport_id uuid NOT NULL REFERENCES erp_transport_record (id),
    model text NOT NULL CHECK (model IN ('CTE', 'MDFE')),
    version integer NOT NULL CHECK (version > 0),
    status text NOT NULL CHECK (status IN ('DRAFT', 'APPROVED', 'RETURNED')),
    origin_jurisdiction text NOT NULL CHECK (origin_jurisdiction ~ '^BR-[A-Z]{2}$'),
    snapshot jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (transport_id, model, version),
    CHECK ((status = 'DRAFT') = (reviewed_by IS NULL)),
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL) AND (reviewed_at IS NULL) = (review_reason IS NULL)),
    CHECK (created_by IS DISTINCT FROM reviewed_by)
);

CREATE INDEX erp_transport_fiscal_scope
    ON erp_transport_fiscal_preview (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_transport_fiscal_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    preview_id uuid NOT NULL REFERENCES erp_transport_fiscal_preview (id),
    action text NOT NULL CHECK (action IN ('create', 'review')),
    actor_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('DRAFT', 'APPROVED', 'RETURNED')),
    reason text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (preview_id, action),
    CHECK ((action = 'create') = (status = 'DRAFT'))
);
