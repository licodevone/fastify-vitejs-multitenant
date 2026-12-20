ALTER TABLE erp_hr_assignment ADD CONSTRAINT erp_hr_assignment_payroll_scope
    UNIQUE (company_id, branch_id, id, collaborator_id);

CREATE TABLE erp_payroll_category (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    unit text NOT NULL CHECK (unit IN ('hours', 'days', 'units')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_payroll_input (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    collaborator_id uuid NOT NULL,
    assignment_id uuid NOT NULL,
    category_code text NOT NULL,
    reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$'),
    owner_id text NOT NULL,
    UNIQUE (company_id, branch_id, period, collaborator_id, category_code, reference),
    UNIQUE (id, period),
    FOREIGN KEY (company_id, branch_id, assignment_id, collaborator_id)
        REFERENCES erp_hr_assignment (company_id, branch_id, id, collaborator_id),
    FOREIGN KEY (company_id, branch_id, category_code) REFERENCES erp_payroll_category (company_id, branch_id, code)
);

CREATE INDEX erp_payroll_input_scope ON erp_payroll_input (company_id, branch_id, period, id);

CREATE TABLE erp_payroll_revision (
    input_id uuid NOT NULL,
    period date NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    event_date date NOT NULL CHECK (date_trunc('month', event_date::timestamp)::date = period),
    quantity numeric(10, 4) NOT NULL CHECK (quantity > 0),
    note text CHECK (length(note) BETWEEN 1 AND 400),
    status text NOT NULL CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED')),
    action text NOT NULL CHECK (action IN ('create', 'revise', 'submit', 'review')),
    acted_by text NOT NULL,
    acted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    PRIMARY KEY (input_id, version),
    FOREIGN KEY (input_id, period) REFERENCES erp_payroll_input (id, period),
    CHECK ((status IN ('APPROVED', 'REJECTED')) = (review_reason IS NOT NULL)),
    CHECK (
        (action IN ('create', 'revise') AND status = 'DRAFT')
        OR (action = 'submit' AND status = 'SUBMITTED')
        OR (action = 'review' AND status IN ('APPROVED', 'REJECTED'))
    )
);

CREATE TRIGGER erp_payroll_category_immutable BEFORE UPDATE OR DELETE ON erp_payroll_category
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_payroll_input_immutable BEFORE UPDATE OR DELETE ON erp_payroll_input
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_payroll_revision_immutable BEFORE UPDATE OR DELETE ON erp_payroll_revision
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
