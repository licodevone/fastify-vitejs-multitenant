CREATE TABLE erp_opening_stock_batch (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    reference text NOT NULL,
    cutoff_date date NOT NULL,
    status text NOT NULL CHECK (status IN ('DRAFT', 'APPLIED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_by text,
    decided_at timestamptz,
    reason text,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id),
    CHECK ((status = 'DRAFT') = (decided_by IS NULL)),
    CHECK ((decided_by IS NULL) = (decided_at IS NULL) AND (decided_at IS NULL) = (reason IS NULL)),
    CHECK (decided_by IS DISTINCT FROM created_by)
);

CREATE UNIQUE INDEX erp_opening_stock_reference
    ON erp_opening_stock_batch (company_id, branch_id, lower(reference));
CREATE INDEX erp_opening_stock_scope
    ON erp_opening_stock_batch (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_opening_stock_line (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    batch_id uuid NOT NULL,
    line integer NOT NULL CHECK (line BETWEEN 1 AND 100),
    sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (company_id, branch_id, batch_id, line),
    UNIQUE (company_id, branch_id, batch_id, sku),
    FOREIGN KEY (company_id, branch_id, batch_id) REFERENCES erp_opening_stock_batch (company_id, branch_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);
