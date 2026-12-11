// Central env config. Required vars throw only when actually needed so that
// `npm run typecheck` etc. work without a full environment.

function opt(name: string, fallback = ''): string {
  return process.env[name] ?? fallback;
}

const nodeEnv = opt('NODE_ENV', 'development');

export const config = {
  nodeEnv,
  // Fail-closed (v0.6.4): anything that is not explicitly development or test
  // counts as production. A missing/typo'd NODE_ENV previously disabled every
  // production guard (webhook verification, db-driver checks, seed refusal).
  isProd: nodeEnv !== 'development' && nodeEnv !== 'test',
  port: parseInt(opt('PORT', '3000'), 10),
  // F5-18: strip ALL trailing slashes — a single-strip left 'https://x//'
  // possible, which breaks the pinned webhook notification URL.
  appUrl: opt('APP_URL', 'http://localhost:3000').replace(/\/+$/, ''),
  databaseUrl: opt('DATABASE_URL'),
  usePgMem: opt('PG_MEM') === '1',
  // Failover backup instances set BACKGROUND_JOBS=off. The billing sweep and
  // the Square token-refresh sweep must run on exactly ONE instance: both
  // origins share one database, and a duplicate token refresh can rotate a
  // stored Square refresh token out from under the primary instance.
  backgroundJobs: opt('BACKGROUND_JOBS', 'on') !== 'off',
  // FPA-01 M2a: DB pool size is an env knob (POOL_MAX, default 10) — a busy
  // multi-tenant instance can raise it without a code change.
  poolMax: parseInt(opt('POOL_MAX', '10'), 10),
  // FPA-01 M1: per-request handler deadline (REQUEST_DEADLINE_MS, default
  // 30s). Fastify's requestTimeout only bounds RECEIVING a request; this
  // value drives installRequestDeadline in index.ts, which destroys the
  // socket when a handler overruns it.
  requestDeadlineMs: parseInt(opt('REQUEST_DEADLINE_MS', '30000'), 10),
  // Behind a reverse proxy (TLS terminator / load balancer): trust X-Forwarded-*.
  // H2 fix: this is a HOP COUNT, not a boolean. trustProxy: true trusts every
  // hop, letting an attacker spoof X-Forwarded-For and get a fresh rate-limit
  // bucket per request. Render adds exactly 1 proxy hop, so the default is 1.
  // Set TRUST_PROXY_HOPS=0 when running with no proxy in front.
  trustProxy: parseInt(opt('TRUST_PROXY_HOPS', '1'), 10),
  squareEnv: opt('SQUARE_ENV', 'sandbox'),
  /** F5-8: whether SQUARE_ENV was EXPLICITLY set. The 'sandbox' default made
   * the startup membership check vacuous — a production deploy that forgot
   * the variable silently ran in sandbox and no real payment could work. */
  squareEnvSet: 'SQUARE_ENV' in process.env,
  squareAccessToken: opt('SQUARE_ACCESS_TOKEN'),
  squareLocationId: opt('SQUARE_LOCATION_ID'),
  squareAppId: opt('SQUARE_APP_ID'),
  squareAppSecret: opt('SQUARE_APP_SECRET'),
  squareWebhookKey: opt('SQUARE_WEBHOOK_SIGNATURE_KEY'),
  // ---- v0.3 multi-POS: Clover ----
  cloverEnv: opt('CLOVER_ENV', 'sandbox'),
  cloverAppId: opt('CLOVER_APP_ID'),
  cloverAppSecret: opt('CLOVER_APP_SECRET'),
  /** X-Clover-Auth webhook key shown in the Clover dashboard after URL verification. */
  cloverWebhookKey: opt('CLOVER_WEBHOOK_KEY'),
  // ---- v0.3 multi-POS: Shopify ----
  shopifyApiKey: opt('SHOPIFY_API_KEY'),
  shopifyApiSecret: opt('SHOPIFY_API_SECRET'),
  /** Admin API token for single-location demo mode (dev store custom app). */
  shopifyAdminToken: opt('SHOPIFY_ADMIN_TOKEN'),
  /** Webhook HMAC secret from the Shopify app dashboard. */
  shopifyWebhookSecret: opt('SHOPIFY_WEBHOOK_SECRET'),
  // ---- v0.3 multi-POS: Helcim ----
  /** API token from a Helcim API Access Configuration (single-location demo mode). */
  helcimApiToken: opt('HELCIM_API_TOKEN'),
  encryptionKeyHex: opt('ENCRYPTION_KEY'),
  // Bearer token for every staff-only API (see src/auth.ts). Empty = staff API rejects everything.
  staffApiToken: opt('STAFF_API_TOKEN'),
  // ---- v0.2 founder admin panel ----
  /** Admin panel username (for /admin login). */
  adminUsername: opt('ADMIN_USERNAME'),
  /** scrypt hash of the admin password (see crypto.hashPassword). */
  adminPasswordHash: opt('ADMIN_PASSWORD_HASH'),
  /** Cloudflare API token (Analytics:Read) for website stats in /admin. */
  cloudflareApiToken: opt('CLOUDFLARE_API_TOKEN'),
  /** Cloudflare account ID (for RUM/Web Analytics GraphQL queries). */
  cloudflareAccountId: opt('CLOUDFLARE_ACCOUNT_ID'),
  /** Cloudflare Web Analytics site tag for smarttablepay.com. */
  cloudflareSiteTag: opt('CLOUDFLARE_SITE_TAG'),
  /** Cloudflare zone ID for smarttablepay.com (kept for reference). */
  cloudflareZoneId: opt('CLOUDFLARE_ZONE_ID'),
  // ---- v0.3 wallets (Apple Pay / Google Pay via Square Web Payments SDK) ----
  /**
   * Contents of Apple's domain-association file for THIS domain, served at
   * /.well-known/apple-developer-merchantid-domain-association. Square issues
   * the file per domain in the Square Developer Dashboard (Apple Pay > Web >
   * register domain). Paste its full contents here. Empty = route answers 404
   * and the guest page simply never offers Apple Pay.
   */
  applePayDomainAssociation: opt('APPLE_PAY_DOMAIN_ASSOCIATION'),
  // ---- v0.2 receipts: Resend ----
  /** Resend API key for email receipts. Empty = emails logged & skipped. */
  resendApiKey: opt('RESEND_API_KEY'),
  /** Verified sender, e.g. receipts@smarttablepay.com. */
  receiptFromEmail: opt('RECEIPT_FROM_EMAIL'),
  /** v0.8.4: where owner-demo access requests are emailed. Empty = the
   * notification is skipped (the request row is still stored). v0.10.4
   * (C3-5-7): the address used to be a hard-coded personal-email default
   * in source — a deploy that forgot the variable emailed a personal
   * inbox; it is configuration now, never a source literal. */
  demoAccessNotifyEmail: opt('DEMO_ACCESS_NOTIFY_EMAIL'),
  /** True when running on Render (the platform sets RENDER=true). */
  isRender: !!process.env.RENDER,
};

export function requireSquareToken(): string {
  if (!config.squareAccessToken) throw new Error('SQUARE_ACCESS_TOKEN is not set');
  return config.squareAccessToken;
}

export type SafetyConfig = Pick<
  typeof config,
  | 'isProd'
  | 'nodeEnv'
  | 'usePgMem'
  | 'squareWebhookKey'
  | 'staffApiToken'
  | 'encryptionKeyHex'
  | 'adminPasswordHash'
  | 'appUrl'
  | 'squareEnv'
  | 'squareEnvSet'
  | 'squareAccessToken'
  | 'squareLocationId'
  | 'squareAppId'
  | 'squareAppSecret'
  | 'adminUsername'
  | 'cloverEnv'
  | 'resendApiKey'
  | 'helcimApiToken'
  | 'shopifyAdminToken'
  | 'port'
  | 'trustProxy'
  | 'isRender'
  | 'poolMax'
  | 'requestDeadlineMs'
>;

/**
 * Fail-closed startup checks. Throws (=> refuse to boot) when NODE_ENV=production and:
 *  - PG_MEM=1 (in-memory DB, silently drops row locks),
 *  - SQUARE_WEBHOOK_SIGNATURE_KEY is empty (webhooks would be unauthenticated),
 *  - STAFF_API_TOKEN is missing or shorter than 32 chars,
 *  - ENCRYPTION_KEY is not exactly 64 hex chars (stored POS credentials
 *    would be undecryptable — or, worse, decryptable by a guessed key),
 *  - ADMIN_PASSWORD_HASH is set but not in the scrypt$<salt>$<hash> shape
 *    hashPassword produces (a malformed value locks the founder out),
 *  - APP_URL is not https or points at localhost (the Square webhook URL
 *    is pinned to it; a wrong value silently breaks signature checks),
 *  - SQUARE_ENV is not 'sandbox' or 'production',
 *  - SQUARE_ENV was not set explicitly at all, SQUARE_ACCESS_TOKEN /
 *    SQUARE_LOCATION_ID are missing, or a secret is degenerate (a single
 *    repeated character/byte) — F5-8: these used to degrade into silent
 *    outages (sandbox payments, uncollected commission) instead of a
 *    refused boot,
 *  - RENDER is set while NODE_ENV says development/test (a mislabelled
 *    deploy would run with every production guard off),
 *  - PORT / TRUST_PROXY_HOPS did not parse to sane numbers (NaN port =
 *    random port; NaN proxy hops = spoofable rate-limit keys).
 * G-4 (Claude cycle-1 backlog). Two items are WARNING-only even in
 * production, deliberately: app-level Helcim/Shopify demo tokens may be
 * legitimately present while a location is explicitly flagged demo
 * (v0.6.5 demo flag), so refusing to boot would kill the live demo; and a
 * missing ADMIN_PASSWORD_HASH only disables the founder panel.
 * v0.10.4 (C3-5-7) adds two more deliberate warnings: SQUARE_APP_ID /
 * SQUARE_APP_SECRET (OAuth connect, token refresh and hosted card forms
 * need them — D-7 — but their presence in the production env was never
 * verified end-to-end, so a boot refusal could take payments down on a
 * guess; warn loudly instead), and ADMIN_USERNAME missing while
 * ADMIN_PASSWORD_HASH is set (the admin route already fails closed with a
 * 503 in that state — never a password-only login — so this is an
 * operability warning, not a hole).
 * In non-production the same problems only warn.
 */
export function assertSafeConfig(c: SafetyConfig = config, warn: (msg: string) => void = console.warn): void {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) {
    problems.push('PORT must be an integer between 1 and 65535');
  }
  if (!Number.isInteger(c.trustProxy) || c.trustProxy < 0 || c.trustProxy > 10) {
    problems.push('TRUST_PROXY_HOPS must be an integer between 0 and 10');
  }
  // FPA-01 M1/M2a: the new numeric knobs get the same NaN guard as PORT —
  // a typo'd POOL_MAX would otherwise silently size the pool at NaN and a
  // typo'd REQUEST_DEADLINE_MS would silently disable the deadline. The
  // parser above always supplies both; `undefined` is tolerated here so
  // partial config literals (older callers/tests) aren't rejected for a
  // field they predate — a PRESENT value must be a valid integer.
  if (c.poolMax !== undefined && (!Number.isInteger(c.poolMax) || c.poolMax < 1 || c.poolMax > 100)) {
    problems.push('POOL_MAX must be an integer between 1 and 100');
  }
  if (c.requestDeadlineMs !== undefined && (!Number.isInteger(c.requestDeadlineMs) || c.requestDeadlineMs < 100 || c.requestDeadlineMs > 600_000)) {
    problems.push('REQUEST_DEADLINE_MS must be an integer between 100 and 600000');
  }
  if (c.isProd) {
    if (c.usePgMem) problems.push('PG_MEM=1 is not allowed when NODE_ENV=production');
    if (!c.squareWebhookKey) problems.push('SQUARE_WEBHOOK_SIGNATURE_KEY must be set when NODE_ENV=production');
    if (c.staffApiToken.length < 32) {
      problems.push('STAFF_API_TOKEN must be set (>= 32 chars, e.g. `openssl rand -hex 32`) when NODE_ENV=production');
    }
    if (!/^[0-9a-fA-F]{64}$/.test(c.encryptionKeyHex)) {
      problems.push('ENCRYPTION_KEY must be 64 hex chars (32 bytes) when NODE_ENV=production');
    }
    if (c.adminPasswordHash && !/^scrypt\$[0-9a-fA-F]{32}\$[0-9a-fA-F]{128}$/.test(c.adminPasswordHash)) {
      problems.push('ADMIN_PASSWORD_HASH is set but malformed (expected scrypt$<32 hex salt>$<128 hex hash>)');
    }
    if (!c.adminPasswordHash) {
      warnings.push('ADMIN_PASSWORD_HASH is not set — the founder admin panel will reject every login.');
    }
    // v0.10.4 (C3-5-7): warning-only, see the doc comment above.
    if (c.adminPasswordHash && !c.adminUsername) {
      warnings.push(
        'ADMIN_USERNAME is not set while ADMIN_PASSWORD_HASH is — the founder admin login will answer 503 until both are set.',
      );
    }
    if (!c.squareAppId || !c.squareAppSecret) {
      warnings.push(
        'SQUARE_APP_ID / SQUARE_APP_SECRET are not both set — Square OAuth connect, token refresh and hosted card forms need them (D-7).',
      );
    }
    if (!c.appUrl.startsWith('https://') || /localhost|127\.0\.0\.1/.test(c.appUrl)) {
      problems.push('APP_URL must be an https URL (not localhost) when NODE_ENV=production');
    }
    if (c.squareEnv !== 'sandbox' && c.squareEnv !== 'production') {
      problems.push("SQUARE_ENV must be 'sandbox' or 'production'");
    }
    // F5-8: the checks below close the "can't fail / silently dead" gaps
    // Claude's F5 pass found — each of these previously degraded to a
    // silent outage (sandbox payments, uncollected commission, unsent
    // receipts) instead of a refused boot.
    if (!c.squareEnvSet) {
      problems.push('SQUARE_ENV must be set explicitly in production (the sandbox default must never decide silently)');
    }
    if (!c.squareAccessToken || !c.squareLocationId) {
      problems.push('SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID must be set when NODE_ENV=production (payments and commission collection run on them)');
    }
    if (/^(.)\1+$/.test(c.staffApiToken)) {
      problems.push('STAFF_API_TOKEN is a single repeated character — generate a real random token');
    }
    if (/^([0-9a-fA-F]{2})\1{31}$/.test(c.encryptionKeyHex)) {
      problems.push('ENCRYPTION_KEY is a single repeated byte — generate a real random key');
    }
    if (c.cloverEnv !== 'sandbox' && c.cloverEnv !== 'production') {
      problems.push("CLOVER_ENV must be 'sandbox' or 'production'");
    }
    if (!c.resendApiKey) {
      warnings.push('RESEND_API_KEY is not set — receipt and notification emails will be logged and skipped, never sent.');
    }
    if (c.helcimApiToken || c.shopifyAdminToken) {
      warnings.push(
        'app-level Helcim/Shopify demo tokens are set in production — only locations explicitly flagged demo may use them (v0.6.5).',
      );
    }
  }
  if (c.isRender && (c.nodeEnv === 'development' || c.nodeEnv === 'test')) {
    problems.push(`RENDER is set but NODE_ENV=${c.nodeEnv} — refusing to run a Render deploy in non-production mode`);
  }
  if (problems.length > 0) {
    if (c.isProd || c.isRender) throw new Error(`unsafe production configuration: ${problems.join('; ')}`);
    for (const p of problems) warn(`[smart-table] WARNING: ${p}`);
  }
  for (const w of warnings) warn(`[smart-table] WARNING: ${w}`);
  if (!c.isProd) {
    if (!c.staffApiToken) {
      warn('[smart-table] WARNING: STAFF_API_TOKEN is not set — all staff endpoints will answer 401.');
    }
    if (!c.squareWebhookKey) {
      warn('[smart-table] WARNING: SQUARE_WEBHOOK_SIGNATURE_KEY is empty — webhooks are accepted UNVERIFIED (non-production only).');
    }
  }
}
