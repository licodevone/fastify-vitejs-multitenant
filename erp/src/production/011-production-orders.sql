CREATE TABLE erp_production_order (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    bill_id uuid NOT NULL,
    bill_revision integer NOT NULL CHECK (bill_revision > 0),
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    status text NOT NULL CHECK (status IN ('DRAFT', 'RELEASED', 'COMPLETED', 'CANCELLED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    released_by text,
    released_at timestamptz,
    release_reason text,
    completed_by text,
    completed_at timestamptz,
    completion_reason text,
    cancelled_by text,
    cancelled_at timestamptz,
    cancellation_reason text,
    UNIQUE (company_id, id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku),
    FOREIGN KEY (company_id, bill_id) REFERENCES erp_bill_of_materials (company_id, id),
    CHECK (status NOT IN ('RELEASED', 'COMPLETED') OR released_by IS NOT NULL),
    CHECK ((status = 'COMPLETED') = (completed_by IS NOT NULL)),
    CHECK ((status = 'CANCELLED') = (cancelled_by IS NOT NULL)),
    CHECK ((released_by IS NULL) = (released_at IS NULL) AND (released_at IS NULL) = (release_reason IS NULL)),
    CHECK ((completed_by IS NULL) = (completed_at IS NULL) AND (completed_at IS NULL) = (completion_reason IS NULL)),
    CHECK ((cancelled_by IS NULL) = (cancelled_at IS NULL) AND (cancelled_at IS NULL) = (cancellation_reason IS NULL))
);

CREATE INDEX erp_production_order_scope
    ON erp_production_order (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_production_order_component (
    company_id text NOT NULL,
    order_id uuid NOT NULL,
    sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (company_id, order_id, sku),
    FOREIGN KEY (company_id, order_id) REFERENCES erp_production_order (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);
