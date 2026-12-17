-- #1996. Deploy the 0203 compatibility build first. It is also the rollback build.
-- See ADR-0141 slice 1 for the drain and the release order.
DROP INDEX "integration_objects_identity_idx";