-- 041: provisioning idempotency keys (Final Pass FPA-17 M1 / FPA-04 M4).
-- POST /api/admin/locations records the client's Idempotency-Key here,
-- mapped to the location it created, inside the provisioning transaction.
-- A retry carrying the same key resolves to the existing location instead
-- of a 409 owner_email_in_use (which used to strand the restaurant: the
-- one-time temp password from the lost first response was gone forever).
CREATE TABLE IF NOT EXISTS provisioning_keys (
  key TEXT PRIMARY KEY,
  location_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
