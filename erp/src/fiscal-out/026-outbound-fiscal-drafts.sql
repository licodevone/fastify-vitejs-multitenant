ALTER TABLE erp_sales_order ADD CONSTRAINT erp_sales_order_full_scope UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_outbound_fiscal_draft (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sale_id uuid NOT NULL,
    invoice_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('DRAFT', 'READY', 'CANCELLED')),
    environment text NOT NULL CHECK (environment = 'sandbox'),
    verification text NOT NULL CHECK (verification = 'unverified'),
    customer_snapshot jsonb NOT NULL,
    currency text NOT NULL CHECK (currency = 'BRL'),
    invoice_total_minor bigint NOT NULL CHECK (invoice_total_minor BETWEEN 1 AND 9007199254740991),
    line_snapshot jsonb NOT NULL CHECK (jsonb_typeof(line_snapshot) = 'array' AND jsonb_array_length(line_snapshot) > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text,
    cancelled_by text,
    cancelled_at timestamptz,
    cancellation_reason text,
    UNIQUE (company_id, branch_id, sale_id, invoice_id),
    FOREIGN KEY (company_id, branch_id, sale_id) REFERENCES erp_sales_order (company_id, branch_id, id),
    CHECK (status <> 'READY' OR reviewed_by IS NOT NULL),
    CHECK (status <> 'DRAFT' OR reviewed_by IS NULL),
    CHECK ((status = 'CANCELLED') = (cancelled_by IS NOT NULL)),
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL) AND (reviewed_at IS NULL) = (review_reason IS NULL)),
    CHECK ((cancelled_by IS NULL) = (cancelled_at IS NULL) AND (cancelled_at IS NULL) = (cancellation_reason IS NULL)),
    CHECK (reviewed_by IS DISTINCT FROM created_by AND cancelled_by IS DISTINCT FROM created_by)
);

CREATE INDEX erp_outbound_fiscal_draft_scope
    ON erp_outbound_fiscal_draft (company_id, branch_id, created_at DESC, id DESC);
