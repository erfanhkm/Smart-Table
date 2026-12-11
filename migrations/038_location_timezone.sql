-- 038: per-location IANA timezone (Final Pass FPA-03 M1 / FPA-05 M2).
-- Daily reports bucket by the location's local date and guest receipts render
-- in the location's zone. Default America/Vancouver (the launch market);
-- existing rows take the default.
ALTER TABLE locations ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'America/Vancouver';
