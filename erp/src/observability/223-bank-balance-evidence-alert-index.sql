CREATE INDEX erp_bank_balance_evidence_rejection_recent
    ON erp_bank_balance_evidence_review (reviewed_at, evidence_id)
    WHERE decision = 'reject';
