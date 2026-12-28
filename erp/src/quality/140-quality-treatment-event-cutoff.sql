CREATE INDEX erp_quality_treatment_event_cutoff
    ON erp_quality_treatment_event (inspection_id, occurred_at DESC, id DESC);
