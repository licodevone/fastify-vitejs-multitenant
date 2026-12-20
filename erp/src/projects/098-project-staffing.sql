CREATE TABLE erp_project_staffing (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    collaborator_id uuid NOT NULL,
    assignment_id uuid NOT NULL REFERENCES erp_hr_assignment (id),
    starts_on date NOT NULL,
    ends_on date NOT NULL CHECK (ends_on >= starts_on),
    weekly_minutes integer NOT NULL CHECK (weekly_minutes BETWEEN 1 AND 2400),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, project_id) REFERENCES erp_project (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id, collaborator_id) REFERENCES erp_hr_collaborator (company_id, branch_id, id)
);

CREATE INDEX erp_project_staffing_project ON erp_project_staffing (company_id, branch_id, project_id, created_at DESC, id DESC);
CREATE INDEX erp_project_staffing_person ON erp_project_staffing (company_id, branch_id, collaborator_id, starts_on, ends_on);

CREATE TABLE erp_project_staffing_release (
    staffing_id uuid PRIMARY KEY REFERENCES erp_project_staffing (id),
    released_by text NOT NULL,
    released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400)
);

CREATE FUNCTION erp_project_staffing_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project staffing history is immutable';
END;
$$;

CREATE TRIGGER erp_project_staffing_append_only BEFORE UPDATE OR DELETE ON erp_project_staffing
    FOR EACH ROW EXECUTE FUNCTION erp_project_staffing_immutable();

CREATE TRIGGER erp_project_staffing_release_append_only BEFORE UPDATE OR DELETE ON erp_project_staffing_release
    FOR EACH ROW EXECUTE FUNCTION erp_project_staffing_immutable();
