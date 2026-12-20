CREATE TABLE erp_hr_team (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    name text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_hr_team_name ON erp_hr_team (company_id, branch_id, lower(name));

CREATE TABLE erp_hr_position (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    team_id uuid NOT NULL,
    title text NOT NULL,
    supervisor_position_id uuid,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, team_id) REFERENCES erp_hr_team (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, supervisor_position_id) REFERENCES erp_hr_position (company_id, branch_id, id),
    CHECK (supervisor_position_id IS DISTINCT FROM id)
);

CREATE TABLE erp_hr_collaborator (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, code)
);

CREATE TABLE erp_hr_assignment (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    collaborator_id uuid NOT NULL,
    position_id uuid NOT NULL,
    starts_on date NOT NULL,
    ends_on date,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_by text,
    ended_at timestamptz,
    end_reason text,
    FOREIGN KEY (company_id, branch_id, collaborator_id) REFERENCES erp_hr_collaborator (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, position_id) REFERENCES erp_hr_position (company_id, branch_id, id),
    CHECK (ends_on IS NULL OR ends_on > starts_on),
    CHECK ((ends_on IS NULL) = (ended_by IS NULL) AND (ended_by IS NULL) = (ended_at IS NULL)
        AND (ended_at IS NULL) = (end_reason IS NULL))
);

CREATE UNIQUE INDEX erp_hr_assignment_one_open
    ON erp_hr_assignment (company_id, branch_id, collaborator_id) WHERE ends_on IS NULL;
CREATE INDEX erp_hr_assignment_history
    ON erp_hr_assignment (company_id, branch_id, collaborator_id, starts_on DESC, id DESC);
