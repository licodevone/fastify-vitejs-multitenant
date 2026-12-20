ALTER TABLE erp_purchase ADD CONSTRAINT erp_purchase_full_scope UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_incoming_nfe (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    purchase_id uuid NOT NULL,
    access_key text NOT NULL CHECK (length(access_key) = 44),
    preview jsonb NOT NULL CHECK ((preview->>'verification' = 'unverified') IS TRUE),
    comparison jsonb NOT NULL,
    xml_bytes integer NOT NULL CHECK (xml_bytes BETWEEN 1 AND 524288),
    source text NOT NULL CHECK (source = 'manual-homologation-upload'),
    imported_by text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, access_key),
    FOREIGN KEY (company_id, branch_id, purchase_id) REFERENCES erp_purchase (company_id, branch_id, id)
);

CREATE INDEX erp_incoming_nfe_purchase ON erp_incoming_nfe (company_id, branch_id, purchase_id, imported_at DESC, id DESC);
CREATE INDEX erp_incoming_nfe_branch ON erp_incoming_nfe (company_id, branch_id, imported_at DESC, id DESC);
