CREATE INDEX erp_inventory_posting_evidence_rejected_at
    ON erp_inventory_posting_evidence_review (reviewed_at)
    WHERE decision = 'REJECTED';
