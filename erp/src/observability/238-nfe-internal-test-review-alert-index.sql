CREATE INDEX erp_incoming_nfe_internal_test_review_rejected_alert
    ON erp_incoming_nfe_internal_test_review (reviewed_at DESC, test_id) WHERE decision = 'reject';
