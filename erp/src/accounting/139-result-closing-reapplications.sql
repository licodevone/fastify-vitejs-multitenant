ALTER TABLE erp_result_closing_posting
    DROP CONSTRAINT erp_result_closing_posting_company_id_branch_id_period_key,
    ADD COLUMN supersedes_posting_id uuid,
    ADD UNIQUE (company_id, branch_id, period, id),
    ADD UNIQUE (supersedes_posting_id),
    ADD FOREIGN KEY (company_id, branch_id, period, supersedes_posting_id)
        REFERENCES erp_result_closing_posting (company_id, branch_id, period, id),
    ADD FOREIGN KEY (supersedes_posting_id) REFERENCES erp_result_closing_reversal (posting_id);

CREATE UNIQUE INDEX erp_result_closing_one_root
    ON erp_result_closing_posting (company_id, branch_id, period) WHERE supersedes_posting_id IS NULL;
