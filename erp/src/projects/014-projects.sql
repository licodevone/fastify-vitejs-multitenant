CREATE TABLE erp_project (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    name text NOT NULL,
    description text,
    budget_minor bigint NOT NULL CHECK (budget_minor BETWEEN 0 AND 9007199254740991),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    due_date date NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id)
);

CREATE INDEX erp_project_scope ON erp_project (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_project_milestone (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    due_date date NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, project_id) REFERENCES erp_project (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, project_id, id)
);

CREATE TABLE erp_project_time (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    milestone_id uuid NOT NULL,
    work_date date NOT NULL,
    minutes integer NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
    description text NOT NULL,
    status text NOT NULL CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED')),
    submitted_by text NOT NULL,
    submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text,
    CHECK ((status = 'SUBMITTED') = (reviewed_by IS NULL)),
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL) AND (reviewed_at IS NULL) = (review_reason IS NULL)),
    CHECK (reviewed_by IS DISTINCT FROM submitted_by),
    FOREIGN KEY (company_id, branch_id, project_id, milestone_id)
        REFERENCES erp_project_milestone (company_id, branch_id, project_id, id)
);

CREATE INDEX erp_project_time_scope
    ON erp_project_time (company_id, branch_id, project_id, submitted_at DESC, id DESC);
