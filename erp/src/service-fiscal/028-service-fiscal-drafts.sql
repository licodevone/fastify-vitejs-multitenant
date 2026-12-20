CREATE TABLE erp_service_fiscal_profile (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    municipality_code text NOT NULL CHECK (municipality_code ~ '^[0-9]{7}$'),
    municipality_name text NOT NULL,
    authority_label text NOT NULL,
    integration_model text NOT NULL CHECK (integration_model IN ('NATIONAL_SANDBOX', 'MUNICIPAL_SANDBOX')),
    version integer NOT NULL CHECK (version > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, municipality_code, version)
);

CREATE TABLE erp_service_fiscal_draft (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    profile_id uuid NOT NULL,
    customer_snapshot jsonb NOT NULL,
    reference text NOT NULL,
    description text NOT NULL,
    performed_on date NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    currency text NOT NULL CHECK (currency = 'BRL'),
    environment text NOT NULL CHECK (environment = 'sandbox'),
    verification text NOT NULL CHECK (verification = 'unverified'),
    status text NOT NULL CHECK (status IN ('DRAFT', 'READY', 'CANCELLED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text,
    cancelled_by text,
    cancelled_at timestamptz,
    cancellation_reason text,
    FOREIGN KEY (company_id, branch_id, profile_id) REFERENCES erp_service_fiscal_profile (company_id, branch_id, id),
    CHECK (status <> 'READY' OR reviewed_by IS NOT NULL),
    CHECK (status <> 'DRAFT' OR reviewed_by IS NULL),
    CHECK ((status = 'CANCELLED') = (cancelled_by IS NOT NULL)),
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL) AND (reviewed_at IS NULL) = (review_reason IS NULL)),
    CHECK ((cancelled_by IS NULL) = (cancelled_at IS NULL) AND (cancelled_at IS NULL) = (cancellation_reason IS NULL)),
    CHECK (reviewed_by IS DISTINCT FROM created_by AND cancelled_by IS DISTINCT FROM created_by)
);

CREATE UNIQUE INDEX erp_service_fiscal_draft_reference
    ON erp_service_fiscal_draft (company_id, branch_id, lower(reference));
CREATE INDEX erp_service_fiscal_draft_scope
    ON erp_service_fiscal_draft (company_id, branch_id, created_at DESC, id DESC);
