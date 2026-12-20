CREATE TABLE erp_quality_inspection (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    production_order_id uuid NOT NULL UNIQUE,
    sku text NOT NULL,
    produced_quantity bigint NOT NULL CHECK (produced_quantity BETWEEN 1 AND 9007199254740991),
    inspected_quantity bigint NOT NULL CHECK (inspected_quantity BETWEEN 1 AND produced_quantity),
    defective_quantity bigint NOT NULL CHECK (defective_quantity BETWEEN 0 AND inspected_quantity),
    result text GENERATED ALWAYS AS (CASE WHEN defective_quantity > 0 THEN 'FAIL' ELSE 'PASS' END) STORED,
    observations text,
    inspector_id text NOT NULL,
    inspected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, production_order_id) REFERENCES erp_production_order (company_id, id)
);

CREATE INDEX erp_quality_inspection_scope
    ON erp_quality_inspection (company_id, branch_id, inspected_at DESC, id DESC);

CREATE TABLE erp_quality_treatment (
    inspection_id uuid PRIMARY KEY REFERENCES erp_quality_inspection (id),
    status text NOT NULL CHECK (status IN ('OPEN', 'ASSIGNED', 'RESOLVED')),
    owner_id text,
    action_plan text,
    assigned_by text,
    assigned_at timestamptz,
    resolution text,
    resolved_by text,
    resolved_at timestamptz,
    CHECK (
        (status = 'OPEN' AND owner_id IS NULL AND action_plan IS NULL AND assigned_by IS NULL AND assigned_at IS NULL)
        OR (status IN ('ASSIGNED', 'RESOLVED') AND owner_id IS NOT NULL AND action_plan IS NOT NULL
            AND assigned_by IS NOT NULL AND assigned_at IS NOT NULL)
    ),
    CHECK (
        (status IN ('OPEN', 'ASSIGNED') AND resolution IS NULL AND resolved_by IS NULL AND resolved_at IS NULL)
        OR (status = 'RESOLVED' AND resolution IS NOT NULL AND resolved_by IS NOT NULL
            AND resolved_by = owner_id AND resolved_at IS NOT NULL)
    )
);

CREATE TABLE erp_quality_treatment_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    inspection_id uuid NOT NULL REFERENCES erp_quality_treatment (inspection_id),
    action text NOT NULL CHECK (action IN ('OPEN', 'ASSIGN', 'RESOLVE')),
    actor_id text NOT NULL,
    owner_id text,
    note text,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
