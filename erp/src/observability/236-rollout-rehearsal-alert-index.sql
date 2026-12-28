CREATE INDEX erp_rollout_cutover_rehearsal_review_returned_alert
    ON erp_rollout_cutover_rehearsal_review (reviewed_at DESC, rehearsal_id) WHERE status = 'RETURNED';
