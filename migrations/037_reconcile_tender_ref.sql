-- 037 (FPA-11 M2/M3): reconcile manual-review persistence + tender-ref integrity.
--
-- M2: reconcile's manual-review outcomes used to exist only as
-- console.error lines — nothing durable a human could work from.
-- checks.reconcile_review is the durable marker reconcile sets (with an
-- audit_log row) whenever a check hits a manual-review branch; staff
-- clear it by hand once the POS state is verified.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS reconcile_review TEXT;

-- M3: a POS tender ref identifies ONE tender at the POS; two payment
-- rows carrying the same ref means one of them claimed another row's
-- tender. The unique index makes that impossible at the DB level. It
-- is deliberately NOT a partial (WHERE pos_tender_ref IS NOT NULL)
-- index: Postgres unique indexes already treat NULLs as distinct, so
-- rows without a ref never conflict — and pg-mem (the test database)
-- mis-evaluates `pos_tender_ref IS NULL` predicates once a partial
-- index with that exact predicate exists, which silently no-oped the
-- FAILED-marking UPDATE in payments.ts. The code-side fix —
-- reconcile's recordedRefs INCLUDES PENDING rows' refs (a stored ref
-- belongs to the row that recorded it, whatever its status), so a ref
-- is never re-attached to a different row by the amount fallback — is
-- the primary protection. (FB2-C L3: this comment originally said
-- "excludes PENDING rows' refs", the opposite of the code; corrected.)
-- NOTE: if legacy duplicate pos_tender_ref values ever existed in a
-- production database, they would need cleanup before this index can
-- build there; the code-side exclusion holds regardless.
-- FB2-C L3 pre-check (2026-12-10, production, read-only via the Neon
-- HTTPS SQL API): 0 duplicate pos_tender_ref groups (7 payment rows,
-- 5 carrying refs, all distinct) — the index builds clean there.
-- FB2-C L3 collision assessment: the index is global across tenants
-- and POS types. That is safe for every CURRENT adapter because all
-- of them mint globally-unique payment ids (Square payment ids are
-- global; Clover / Shopify / Helcim ids are UUID- or GID-shaped and
-- unique beyond a single merchant). A future adapter whose tender
-- ids are only unique per merchant would need this index widened to
-- (pos_type, pos_tender_ref) before it may store refs.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_pos_tender_ref
  ON payments(pos_tender_ref);
