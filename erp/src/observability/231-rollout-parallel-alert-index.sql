CREATE INDEX erp_rollout_parallel_review_rejected_alert
    ON erp_rollout_parallel_review (reviewed_at DESC, observation_id) WHERE status = 'REJECTED';
