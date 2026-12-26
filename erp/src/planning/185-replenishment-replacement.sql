ALTER TABLE erp_replenishment_proposal
    ADD COLUMN replacement_proposal_id uuid,
    ADD COLUMN conversion_revision bigint NOT NULL DEFAULT 0 CHECK (conversion_revision >= 0),
    ADD CHECK (replacement_proposal_id <> id),
    ADD FOREIGN KEY (company_id, branch_id, replacement_proposal_id)
        REFERENCES erp_replenishment_proposal (company_id, branch_id, id);

CREATE UNIQUE INDEX erp_replenishment_proposal_replacement
    ON erp_replenishment_proposal (replacement_proposal_id)
    WHERE replacement_proposal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION erp_guard_replenishment_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'The replenishment proposal cannot be deleted';
    END IF;
    IF ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.reference, OLD.reason, OLD.scenario, OLD.plan, OLD.created_by, OLD.created_at)
        IS DISTINCT FROM
       ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.reference, NEW.reason, NEW.scenario, NEW.plan, NEW.created_by, NEW.created_at)
    THEN
        RAISE EXCEPTION 'The replenishment proposal snapshot is immutable';
    END IF;
    IF ROW(OLD.status, OLD.reviewed_by, OLD.reviewed_at, OLD.review_reason)
        IS NOT DISTINCT FROM ROW(NEW.status, NEW.reviewed_by, NEW.reviewed_at, NEW.review_reason)
    THEN
        IF OLD.replacement_proposal_id IS NULL AND (
            (OLD.status IN ('PENDING', 'APPROVED') AND NEW.replacement_proposal_id IS NOT NULL
                AND NEW.conversion_revision = OLD.conversion_revision
                AND EXISTS (
                    SELECT 1 FROM erp_replenishment_proposal replacement
                    WHERE replacement.company_id = OLD.company_id AND replacement.branch_id = OLD.branch_id
                        AND replacement.id = NEW.replacement_proposal_id AND replacement.status = 'PENDING'
                        AND replacement.plan->'selection'->>'replacesProposalId' = OLD.id::text
                ))
            OR (OLD.status = 'APPROVED' AND NEW.replacement_proposal_id IS NULL
                AND NEW.conversion_revision = OLD.conversion_revision + 1)
        ) THEN
            RETURN NEW;
        END IF;
    ELSIF OLD.status = 'PENDING' AND NEW.status <> 'PENDING'
        AND (NEW.status = 'REJECTED' OR OLD.replacement_proposal_id IS NULL)
        AND OLD.replacement_proposal_id IS NOT DISTINCT FROM NEW.replacement_proposal_id
        AND OLD.conversion_revision = NEW.conversion_revision
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'The replenishment proposal snapshot is immutable';
END;
$$;
