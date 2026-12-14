-- #1996: a read by a stored reference `(provider, kind, external_id)` filters on the domain of the
-- thing key, not on `provider`. Thus it cannot use the full `integration_objects_identity_idx`, and
-- this index serves it.
CREATE INDEX "integration_objects_kind_external_idx" ON "integration_objects" USING btree ("user_id","kind","external_id");