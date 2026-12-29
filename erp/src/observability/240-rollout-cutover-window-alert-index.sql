CREATE INDEX erp_rollout_cutover_window_review_returned_alert
    ON erp_rollout_cutover_window_review (reviewed_at DESC, window_id) WHERE status = 'RETURNED';
