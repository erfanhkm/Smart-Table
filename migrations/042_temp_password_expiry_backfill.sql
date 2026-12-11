-- 042 (FB2 correction, B-L1): backfill temp-password expiry for legacy
-- must-change rows. Migration 039 added portal_users.temp_password_expires_at
-- and provisioning/reset stamp it, but rows provisioned BEFORE 039 keep
-- must_change_password = true with a NULL expiry — and the portal login
-- enforces expiry only when the column is non-NULL, so those legacy
-- temporary passwords never expire. Give every outstanding must-change
-- row a fresh 72h window from this migration's apply time (the same
-- window provisioning/reset grant). Rows that already changed their
-- password (must_change_password = false) are untouched.
-- FB2-B round 3 (R2-L4): demo locations are EXCLUDED. Both recovery
-- paths for an expired temp password are demo-guarded (reset refuses
-- demo locations, change-password refuses them too), so backfilling a
-- 72h expiry onto a must-change DEMO owner would permanently lock out
-- the published demo login. (Verified against production 2026-12-10:
-- the demo owner — Sample Bistro — currently has
-- must_change_password = false, so this is defense for a future state,
-- not a live fix.)
UPDATE portal_users
SET temp_password_expires_at = now() + interval '72 hours'
WHERE must_change_password = true AND temp_password_expires_at IS NULL
  AND location_id NOT IN (SELECT id FROM locations WHERE demo);
