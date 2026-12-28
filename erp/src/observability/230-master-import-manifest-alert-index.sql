CREATE INDEX erp_master_manifest_rejected_at
    ON erp_master_import_manifest_review (reviewed_at)
    WHERE decision = 'reject';
