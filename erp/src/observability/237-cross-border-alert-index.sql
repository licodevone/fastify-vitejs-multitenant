CREATE INDEX erp_cross_border_evidence_review_returned_alert
    ON erp_cross_border_evidence_review (reviewed_at DESC, evidence_id) WHERE status = 'RETURNED';
