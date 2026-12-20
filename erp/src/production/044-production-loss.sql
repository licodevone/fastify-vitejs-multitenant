ALTER TABLE erp_production_order
    ADD COLUMN lost_quantity bigint NOT NULL DEFAULT 0,
    DROP CONSTRAINT erp_production_order_progress,
    ADD CONSTRAINT erp_production_order_progress
        CHECK (produced_quantity >= 0
               AND lost_quantity >= 0
               AND produced_quantity + lost_quantity <= quantity
               AND (status = 'COMPLETED') = (produced_quantity + lost_quantity = quantity)
               AND (produced_quantity + lost_quantity = 0 OR status IN ('RELEASED', 'COMPLETED')));

ALTER TABLE erp_production_report
    ADD COLUMN kind text NOT NULL DEFAULT 'OUTPUT' CHECK (kind IN ('OUTPUT', 'LOSS')),
    ADD CONSTRAINT erp_production_loss_reference CHECK (kind <> 'LOSS' OR reference IS NOT NULL);
