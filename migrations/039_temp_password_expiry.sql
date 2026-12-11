-- 039: temporary-password expiry (Final Pass FPA-02 M1 / FPA-17 M1).
-- Provisioning and owner-password resets stamp an expiry on the temporary
-- password; portal login refuses an expired temp password. NULL = no temp
-- password outstanding (or a legacy row predating this column).
ALTER TABLE portal_users ADD COLUMN IF NOT EXISTS temp_password_expires_at TIMESTAMPTZ;
