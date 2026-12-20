CREATE TABLE erp_rollout_wave (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    name text NOT NULL,
    planned_start_date date,
    status text NOT NULL CHECK (status IN ('DRAFT', 'APPROVED', 'IN_PROGRESS', 'PAUSED', 'CONCLUDED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_rollout_wave_scope ON erp_rollout_wave (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_rollout_criterion (
    wave_id uuid NOT NULL REFERENCES erp_rollout_wave (id),
    criterion text NOT NULL CHECK (criterion IN ('TRAINING', 'MIGRATION', 'RECONCILIATION', 'ROLLBACK')),
    evidence_reference text,
    recorded_by text,
    recorded_at timestamptz,
    PRIMARY KEY (wave_id, criterion),
    CHECK ((evidence_reference IS NULL) = (recorded_by IS NULL) AND (recorded_by IS NULL) = (recorded_at IS NULL))
);

CREATE TABLE erp_rollout_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    wave_id uuid NOT NULL REFERENCES erp_rollout_wave (id),
    action text NOT NULL CHECK (action IN (
        'create', 'record_evidence', 'clear_evidence', 'approve', 'start', 'pause', 'resume', 'conclude'
    )),
    actor_id text NOT NULL,
    previous_status text,
    next_status text NOT NULL,
    reason text,
    criterion text,
    evidence_reference text,
    previous_evidence_reference text,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (wave_id, criterion) REFERENCES erp_rollout_criterion (wave_id, criterion),
    CHECK ((action = 'create') = (reason IS NULL)),
    CHECK ((action IN ('record_evidence', 'clear_evidence')) = (criterion IS NOT NULL)),
    CHECK ((action = 'record_evidence') = (evidence_reference IS NOT NULL))
);

CREATE INDEX erp_rollout_event_history ON erp_rollout_event (wave_id, id);
