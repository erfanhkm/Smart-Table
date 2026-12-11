-- 043 (FB2 correction, B-L6): provisioning idempotency keys carry a
-- fingerprint of the request they created. POST /api/admin/locations
-- stores a SHA-256 of the meaningful create body (name, owner_email,
-- tier, plan, table_count) beside the key; a retry with the same key
-- but a DIFFERENT body is a client bug (or a key collision) and is
-- refused with 409 instead of silently resolving to a location the
-- caller did not describe. NULL = a key recorded before this column
-- existed; those keep the historical resolve-to-existing behaviour.
ALTER TABLE provisioning_keys ADD COLUMN IF NOT EXISTS request_fingerprint TEXT;
