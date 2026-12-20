CREATE INDEX erp_stock_movement_position_history
    ON erp_stock_movement (company_id, branch_id, sku, id DESC);

CREATE TABLE erp_inventory_count (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    expected_on_hand bigint NOT NULL CHECK (expected_on_hand BETWEEN 0 AND 9007199254740991),
    expected_reserved bigint NOT NULL CHECK (expected_reserved BETWEEN 0 AND expected_on_hand),
    expected_movement_id bigint REFERENCES erp_stock_movement (id),
    counted_quantity bigint CHECK (counted_quantity BETWEEN 0 AND 9007199254740991),
    status text NOT NULL CHECK (status IN ('OPEN', 'COUNTED', 'APPROVED', 'REJECTED')),
    opened_by text NOT NULL,
    opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    counted_by text,
    counted_at timestamptz,
    decided_by text,
    decided_at timestamptz,
    reason text,
    FOREIGN KEY (company_id, branch_id, sku) REFERENCES erp_stock_position (company_id, branch_id, sku),
    CHECK ((counted_quantity IS NULL) = (counted_by IS NULL) AND (counted_by IS NULL) = (counted_at IS NULL)),
    CHECK ((decided_by IS NULL) = (decided_at IS NULL) AND (decided_at IS NULL) = (reason IS NULL)),
    CHECK ((status IN ('APPROVED', 'REJECTED')) = (decided_by IS NOT NULL)),
    CHECK (status NOT IN ('COUNTED', 'APPROVED') OR counted_by IS NOT NULL),
    CHECK (decided_by IS DISTINCT FROM opened_by AND (decided_by IS NULL OR decided_by IS DISTINCT FROM counted_by))
);

CREATE UNIQUE INDEX erp_inventory_count_active_position
    ON erp_inventory_count (company_id, branch_id, sku) WHERE status IN ('OPEN', 'COUNTED');

CREATE INDEX erp_inventory_count_scope
    ON erp_inventory_count (company_id, branch_id, opened_at DESC, id DESC);
