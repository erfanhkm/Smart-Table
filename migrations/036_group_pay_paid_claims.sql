-- 036 (FPA-06 M1): paid group-pay items must stay claimed forever.
--
-- Until now item_claims had no "paid" marker: a successful items-mode
-- payment DELETEd the payer's claims (releaseClaimIndexes), so a paid item
-- immediately reappeared as unclaimed and another device could claim it —
-- and thus pay for it a second time at item level.
--
-- status: 'claimed' for a live claim, 'paid' once the item was settled by
-- a payment. A 'paid' row is KEPT (never deleted by the release path), so
-- the UNIQUE(check_id, item_index) constraint keeps blocking every other
-- device from claiming the settled item.
-- payment_id: the payments row (payments.id is TEXT — migrations/001) that
-- settled the item; NULL for live claims.
ALTER TABLE item_claims ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'claimed';
ALTER TABLE item_claims ADD COLUMN IF NOT EXISTS payment_id TEXT;
CREATE INDEX IF NOT EXISTS idx_item_claims_check_status ON item_claims(check_id, status);
