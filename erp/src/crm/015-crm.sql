CREATE TABLE erp_crm_opportunity (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    partner_id uuid NOT NULL REFERENCES erp_partner (id),
    partner_name text NOT NULL,
    partner_version integer NOT NULL CHECK (partner_version > 0),
    title text NOT NULL,
    estimated_amount_minor bigint CHECK (estimated_amount_minor BETWEEN 0 AND 9007199254740991),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    status text NOT NULL CHECK (status IN ('OPEN', 'QUALIFIED', 'PROPOSAL', 'WON', 'LOST')),
    sales_order_id uuid REFERENCES erp_sales_order (id),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CONSTRAINT erp_crm_unique_linked_sales_order UNIQUE (sales_order_id),
    CHECK (sales_order_id IS NULL OR status = 'WON')
);

CREATE INDEX erp_crm_opportunity_scope
    ON erp_crm_opportunity (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_crm_opportunity_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    opportunity_id uuid NOT NULL REFERENCES erp_crm_opportunity (id),
    action text NOT NULL CHECK (action IN ('create', 'qualify', 'propose', 'win', 'lose', 'link')),
    previous_status text,
    next_status text NOT NULL,
    actor_id text NOT NULL,
    reason text,
    sales_order_id uuid REFERENCES erp_sales_order (id),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX erp_crm_opportunity_event_history
    ON erp_crm_opportunity_event (opportunity_id, id);
