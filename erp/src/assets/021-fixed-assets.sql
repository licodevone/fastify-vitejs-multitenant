CREATE TABLE erp_fixed_asset (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_tag text NOT NULL CHECK (asset_tag ~ '^[A-Z0-9][A-Z0-9._-]{0,49}$'),
    name text NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    acquisition_date date NOT NULL,
    acquisition_amount_minor bigint NOT NULL CHECK (acquisition_amount_minor BETWEEN 1 AND 9007199254740991),
    residual_amount_minor bigint NOT NULL CHECK (residual_amount_minor BETWEEN 0 AND acquisition_amount_minor),
    useful_life_months integer NOT NULL CHECK (useful_life_months BETWEEN 1 AND 1200),
    status text NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'DISPOSED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    activated_by text,
    activation_date date,
    disposed_by text,
    disposal_date date,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, asset_tag),
    CHECK ((status = 'DRAFT') = (activated_by IS NULL)),
    CHECK ((status = 'DISPOSED') = (disposed_by IS NOT NULL)),
    CHECK ((activated_by IS NULL) = (activation_date IS NULL)),
    CHECK ((disposed_by IS NULL) = (disposal_date IS NULL)),
    CHECK (activation_date >= acquisition_date),
    CHECK (disposal_date >= activation_date),
    CHECK (created_by IS DISTINCT FROM activated_by AND created_by IS DISTINCT FROM disposed_by)
);

CREATE INDEX erp_fixed_asset_scope
    ON erp_fixed_asset (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_fixed_asset_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    asset_id uuid NOT NULL REFERENCES erp_fixed_asset (id),
    action text NOT NULL CHECK (action IN ('create', 'activate', 'dispose')),
    previous_status text,
    next_status text NOT NULL,
    actor_id text NOT NULL,
    effective_date date NOT NULL,
    reason text,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((action = 'create') = (reason IS NULL))
);

CREATE INDEX erp_fixed_asset_event_history ON erp_fixed_asset_event (asset_id, id);
