CREATE TABLE erp_operational_metric_sample (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    window_start timestamptz NOT NULL CHECK (mod(extract(epoch FROM window_start), 300) = 0),
    source_id uuid NOT NULL,
    request_count bigint NOT NULL CHECK (request_count > 0),
    client_error_count bigint NOT NULL CHECK (client_error_count >= 0),
    server_error_count bigint NOT NULL CHECK (server_error_count >= 0),
    CHECK (client_error_count <= request_count - server_error_count),
    PRIMARY KEY (company_id, branch_id, window_start, source_id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_operational_metric_expiry ON erp_operational_metric_sample (window_start);
