CREATE INDEX erp_incoming_nfe_internal_test_failed_at
    ON erp_incoming_nfe_internal_test (recorded_at)
    WHERE outcome = 'FAILED';
