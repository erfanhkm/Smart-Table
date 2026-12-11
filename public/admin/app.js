// Smart Table — Founder Admin (v0.10.13)
(function () {
  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'st_admin_token';
  let token = sessionStorage.getItem(TOKEN_KEY);
  let pollTimer = null;
  let loadInFlight = false;
  // C3-8 (M17): session epoch — bumped on every sign-out. An in-flight
  // load() that resolves afterwards must not render the previous
  // session's data into the DOM signOut() just wiped.
  let sessionEpoch = 0;

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  // F10-4: a malformed currency code from any POS must never break the
  // whole dashboard — fall back to a plain escaped "amount CODE" string.
  const money = (cents, cur) => {
    const c = cur || 'CAD';
    try {
      return new Intl.NumberFormat('en-CA', { style: 'currency', currency: c }).format((cents || 0) / 100);
    } catch {
      return esc(c) + ' ' + (num(cents) / 100).toFixed(2);
    }
  };
  const time = (iso) => new Date(iso).toLocaleString();

  async function api(path) {
    const res = await fetch(path, { headers: { Authorization: 'Bearer ' + token } });
    if (res.status === 401) { signOut(); throw new Error('Session expired'); }
    if (!res.ok) throw new Error('Request failed');
    return res.json();
  }

  // F10-14: the analytics route distinguishes "not configured" from a
  // fetch failure in its error body — read it instead of guessing.
  async function apiAnalytics() {
    const res = await fetch('/api/admin/analytics', { headers: { Authorization: 'Bearer ' + token } });
    if (res.status === 401) { signOut(); throw new Error('Session expired'); }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(/not configured/i.test(String(data.error || '')) ? 'not-configured' : 'Request failed');
    }
    return res.json();
  }

  // F10-7: exactly one polling interval, cleared on sign-out.
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(load, 30000);
  }
  function stopPolling() {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
  }

  function signOut() {
    sessionEpoch++;
    const t = token;
    token = null;
    sessionStorage.removeItem(TOKEN_KEY);
    stopPolling();
    // F10-2: invalidate the founder session server-side (best effort) —
    // clearing the local copy alone left it valid for hours.
    if (t) {
      fetch('/api/admin/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } }).catch(() => {});
    }
    $('username-input').value = '';
    $('token-input').value = '';
    $('stats').innerHTML = '';
    // The one-time summary card can hold a temporary password — wipe it
    // (and any half-filled create form) from the DOM on sign-out.
    $('nr-summary').innerHTML = '';
    $('nr-form').reset();
    nrProvisionKey = null;
    $('locations-body').innerHTML = '';
    $('payments-body').innerHTML = '';
    $('health-body').innerHTML = '';
    $('analytics-body').innerHTML = '';
    $('load-error').classList.add('hidden');
    $('login-view').classList.remove('hidden');
    $('dash-view').classList.add('hidden');
  }

  async function load() {
    if (loadInFlight) return;
    loadInFlight = true;
    const epoch = sessionEpoch;
    try {
      const [ov, locs, pays, health] = await Promise.all([
        api('/api/admin/overview'),
        api('/api/admin/locations'),
        api('/api/admin/payments?limit=20'),
        api('/api/admin/health'),
      ]);
      // C3-8 (M17): a sign-out (manual, or a 401 inside one of the calls
      // above) invalidates everything this load fetched — render nothing.
      if (epoch !== sessionEpoch) return;

      // Website analytics (best effort — may be unconfigured).
      try {
        const an = await apiAnalytics();
        if (epoch !== sessionEpoch) return;
        $('analytics-body').innerHTML = (an.daily || []).map((d) => `
          <tr><td>${esc(d.date)}</td><td>${num(d.visitors)}</td><td>${num(d.pageviews)}</td></tr>
        `).join('') || '<tr><td colspan="3">No data yet.</td></tr>';
      } catch (e) {
        if (epoch !== sessionEpoch) return;
        $('analytics-body').innerHTML = `<tr><td colspan="3">${e && e.message === 'not-configured' ? 'Analytics not configured.' : 'Analytics unavailable — could not load the data.'}</td></tr>`;
      }

      // F10-5: revenue is summed per currency by the API and labeled
      // with its real currency — never one mixed sum labeled CAD.
      const revByCur = Array.isArray(ov.revenue_24h_by_currency) ? ov.revenue_24h_by_currency : [];
      const revenue = revByCur.length
        ? revByCur.map((r) => money(num(r.total_cents), r.currency) + ' ' + esc(r.currency || 'CAD')).join(' + ')
        : money(ov.revenue_24h_cents);

      $('stats').innerHTML = [
        ['Locations', num(ov.locations), ''],
        ['Tables', num(ov.tables), ''],
        ['Open checks', num(ov.open_checks), ''],
        ['Payments 24h', num(ov.payments_24h), ''],
        ['Revenue 24h', revenue, 'ok'],
        ['Stuck pending', num(ov.stuck_pending ?? health.stuck_pending), (num(health.stuck_pending) > 0) ? 'bad' : 'ok'],
      ].map(([l, v, c]) => `<div class="stat-card"><div class="label">${l}</div><div class="value ${c}">${v}</div></div>`).join('');

      $('locations-body').innerHTML = locs.locations.map((l) => `
        <tr>
          <td>${esc(l.name)}</td>
          <td>${esc(l.pos_type)}</td>
          <td>${num(l.tables)}</td>
          <td>${num(l.open_checks)}</td>
          <td>${money(l.revenue_24h_cents, l.currency)}</td>
          <td><span class="badge ${l.qr_ordering_enabled ? 'on' : 'off'}">${l.qr_ordering_enabled ? 'ON' : 'OFF'}</span></td>
          <td><span class="badge ${l.loyalty_enabled ? 'on' : 'off'}">${l.loyalty_enabled ? 'ON' : 'OFF'}</span></td>
          <td>${esc(l.billing_plan || 'commission')}${l.subscription_status ? ' (' + esc(l.subscription_status) + ')' : ''}</td>
          <td>${money(Number(l.fees_this_month_cents || 0), l.currency)}</td>
          <td>${money(Number(l.fees_accrued_cents || 0), l.currency)}</td>
          <td><button type="button" class="btn secondary" data-reset-pw="${esc(l.id)}" data-loc-name="${esc(l.name)}">Reset owner password</button></td>
        </tr>`).join('') || '<tr><td colspan="10">No locations yet.</td></tr>';

      $('payments-body').innerHTML = pays.payments.map((p) => `
        <tr>
          <td>${time(p.created_at)}</td>
          <td>${esc(p.location_name || '—')}</td>
          <td>${esc(p.table_name || '—')}</td>
          <td>${money(num(p.amount_cents) + num(p.tip_cents), p.currency)}</td>
          <td>${esc(p.status)}</td>
        </tr>`).join('') || '<tr><td colspan="5">No payments yet.</td></tr>';

      $('health-body').innerHTML = `
        <tr><td>Stuck PENDING payments (&gt;10 min)</td><td>${num(health.stuck_pending)}</td></tr>
        <tr><td>FAILED payments (24h)</td><td>${num(health.failed_24h)}</td></tr>
        <tr><td>Orphaned Square subscriptions</td><td>${num((health.orphaned_subscriptions || []).length)}</td></tr>
        ${(health.orphaned_subscriptions || []).map((o) => `
        <tr><td>Orphaned subscription — cancel it in Square</td><td>${esc(o.orphaned_subscription_id || '')} (location ${esc(o.location_id || '')}, since ${esc(o.failed_at || '')})</td></tr>`).join('')}
        <tr><td>Server uptime</td><td>${Math.round(num(health.uptime) / 60)} min</td></tr>`;

      $('load-error').classList.add('hidden');
    } catch (e) {
      // F10-4: an inline banner, never a blocking alert that repeats
      // on every poll tick.
      if (e.message !== 'Session expired') {
        $('load-error').textContent = 'Failed to load: ' + e.message;
        $('load-error').classList.remove('hidden');
      }
    } finally {
      loadInFlight = false;
    }
  }

  // FPA-17 M1: "Reset owner password" per location row — the recovery
  // path when a temp password is lost. The fresh password is displayed
  // ONCE in the same one-time summary card the create flow uses.
  $('locations-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-reset-pw]');
    if (!btn) return;
    // FB2 correction (B-M4): a mis-click must not silently overwrite a
    // real owner's password — confirm first, naming the restaurant and
    // the consequence (old password dies, sessions are revoked).
    if (!confirm(`Reset the owner password for ${btn.dataset.locName || 'this restaurant'}?\n\nThe current password stops working immediately, the owner is signed out everywhere, and a new temporary password is issued.`)) return;
    btn.disabled = true;
    try {
      const r = await apiPost('/api/admin/locations/' + encodeURIComponent(btn.dataset.resetPw) + '/reset-owner-password', {});
      $('nr-summary').innerHTML = `
        <div class="summary-card">
          <div class="kv"><span class="k">Restaurant</span>${esc(btn.dataset.locName || '')}</div>
          <div class="kv"><span class="k">Portal</span>https://portal.smarttablepay.com/portal</div>
          <div class="kv"><span class="k">Owner email</span>${esc(r.owner_email)}</div>
          <div class="kv"><span class="k">Temporary password</span><code id="nr-temp-pw">${esc(r.temp_password)}</code>
            <button type="button" class="btn secondary" id="nr-copy-btn">Copy</button></div>
          <p class="warn">This password is shown only once — copy it now and send it to the owner. The previous password no longer works. They can change it later from the portal.</p>
          <div class="nr-actions"><button type="button" class="btn secondary" id="nr-done-btn">Done</button></div>
        </div>`;
      nrShow($('nr-summary'));
      wireSummaryButtons();
    } catch (err) {
      $('load-error').textContent = 'Could not reset the owner password: ' + (err.message || 'Request failed');
      $('load-error').classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // ---- New Restaurant provisioning (v0.10.0) ----
  // FPA-17 M1 (= FPA-04 M4): POSTs get a hard 15s timeout (a hung request
  // used to leave the founder not knowing whether the restaurant was
  // created) and may carry an Idempotency-Key. A fetch rejection is
  // flagged `network` — the request may STILL have committed server-side,
  // which the create flow's failure path must say out loud.
  async function apiPost(path, body, idempotencyKey) {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      const err = new Error(
        e && (e.name === 'TimeoutError' || e.name === 'AbortError')
          ? 'Request timed out'
          : 'Network error — the request may still have completed',
      );
      err.network = true;
      throw err;
    }
    if (res.status === 401) { signOut(); throw new Error('Session expired'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Request failed');
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  // FPA-17 M1: ONE idempotency key per create-form attempt, generated
  // when the form is opened and REUSED on every retry of that submission,
  // so a retry after a lost response resolves to the same location on the
  // server instead of a 409. Cleared on success / cancel / alreadyExisted.
  let nrProvisionKey = null;
  function nrKey() {
    if (!nrProvisionKey) nrProvisionKey = crypto.randomUUID();
    return nrProvisionKey;
  }

  // Shared wiring for the one-time summary card (create + reset flows):
  // the copy button must never claim success it didn't get (C3-8 L15),
  // and Done wipes the card — the temp password lives nowhere else.
  function wireSummaryButtons() {
    const copyBtn = $('nr-copy-btn');
    if (copyBtn) copyBtn.addEventListener('click', async () => {
      const pw = $('nr-temp-pw').textContent;
      let ok = false;
      if (navigator.clipboard) { try { await navigator.clipboard.writeText(pw); ok = true; } catch { ok = false; } }
      copyBtn.textContent = ok ? 'Copied' : 'Copy failed — select the password and copy it manually';
    });
    const doneBtn = $('nr-done-btn');
    if (doneBtn) doneBtn.addEventListener('click', () => { $('nr-summary').innerHTML = ''; nrShow(null); });
  }

  function nrShow(el) {
    ['nr-form', 'nr-summary'].forEach((id) => $(id).classList.add('hidden'));
    $('nr-open-btn').classList.add('hidden');
    if (el) el.classList.remove('hidden'); else $('nr-open-btn').classList.remove('hidden');
  }

  $('nr-open-btn').addEventListener('click', () => { nrProvisionKey = crypto.randomUUID(); nrShow($('nr-form')); });
  $('nr-cancel-btn').addEventListener('click', () => { nrProvisionKey = null; $('nr-error').classList.add('hidden'); nrShow(null); });

  $('nr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('nr-error');
    errBox.classList.add('hidden');
    // C3-8 (L16): a radio group with nothing checked used to throw on
    // `.value` and kill the submit silently — surface it as a form error.
    const tierEl = document.querySelector('input[name="nr-tier"]:checked');
    const planEl = document.querySelector('input[name="nr-plan"]:checked');
    if (!tierEl || !planEl) {
      errBox.textContent = 'Choose a tier and a plan first.';
      errBox.classList.remove('hidden');
      return;
    }
    const tier = tierEl.value;
    const plan = planEl.value;
    const tablesRaw = $('nr-tables').value;
    const body = {
      name: $('nr-name').value.trim(),
      owner_email: $('nr-email').value.trim(),
      tier,
      plan,
      table_count: tablesRaw === '' ? 10 : Number(tablesRaw),
    };
    const btn = $('nr-create-btn');
    btn.disabled = true;
    try {
      // FPA-17 M1: the attempt's idempotency key rides along — a retry of
      // THIS submission reuses it, so the server can resolve a lost first
      // response to the location it already created.
      const r = await apiPost('/api/admin/locations', body, nrKey());
      if (r.alreadyExisted) {
        // The earlier attempt DID create this location; its temp
        // password was shown (or lost) then and is NOT re-issued here.
        nrProvisionKey = null;
        $('nr-summary').innerHTML = `
          <div class="summary-card">
            <p class="warn">This location already exists — an earlier attempt created it, and no duplicate was made. No new password was issued.</p>
            <p class="note">If the original temporary password was lost, use “Reset owner password” on this location's row in the Locations list below.</p>
            <div class="nr-actions"><button type="button" class="btn secondary" id="nr-done-btn">Done</button></div>
          </div>`;
        nrShow($('nr-summary'));
        wireSummaryButtons();
        $('nr-form').reset();
        $('nr-tables').value = '10';
        load();
        return;
      }
      nrProvisionKey = null;
      // One-time summary: the temporary password exists ONLY in this
      // response — it is never stored or shown again.
      $('nr-summary').innerHTML = `
        <div class="summary-card">
          <div class="kv"><span class="k">Restaurant</span>${esc(body.name)}</div>
          <div class="kv"><span class="k">Portal</span>https://portal.smarttablepay.com/portal</div>
          <div class="kv"><span class="k">Owner email</span>${esc(r.owner_email)}</div>
          <div class="kv"><span class="k">Temporary password</span><code id="nr-temp-pw">${esc(r.temp_password)}</code>
            <button type="button" class="btn secondary" id="nr-copy-btn">Copy</button></div>
          <div class="kv"><span class="k">Tier / Plan</span>${esc(r.tier)} · ${esc(r.plan)}</div>
          <div class="kv"><span class="k">Tables created</span>${num(r.tables_created)}</div>
          <p class="warn">This password is shown only once — copy it now and send it to the owner. They can change it later from the portal.</p>
          <p class="note">Table QR codes live in the owner's Portal → Tables. For Base locations, devices are paired from the portal's Devices view. The restaurant connects its own Square account from the portal before it can take payments.</p>
          <div class="nr-actions"><button type="button" class="btn secondary" id="nr-done-btn">Done</button></div>
        </div>`;
      nrShow($('nr-summary'));
      wireSummaryButtons();
      $('nr-form').reset();
      $('nr-tables').value = '10';
      load(); // refresh the locations list (and counts) with the new restaurant
    } catch (err) {
      // FPA-17 M1: a network/timeout/5xx failure may mean the server
      // committed and only the RESPONSE was lost — say so, and refresh
      // the list so the founder can see whether the restaurant exists
      // before retrying (the retry reuses the same idempotency key).
      if (err.network || (typeof err.status === 'number' && err.status >= 500)) {
        errBox.textContent = (err.message || 'Request failed') +
          ' — the restaurant may have been created — check the Locations list below before retrying.';
        load();
      } else {
        errBox.textContent = err.message || 'Could not create the restaurant.';
      }
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  $('login-btn').addEventListener('click', async () => {
    const username = $('username-input').value.trim();
    const password = $('token-input').value;
    if (!username || !password) return;
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Login failed');
      token = data.token;
      sessionStorage.setItem(TOKEN_KEY, token);
      // F10-2: the password does not stay in the DOM after login.
      $('token-input').value = '';
      $('login-error').classList.add('hidden');
      $('login-view').classList.add('hidden');
      $('dash-view').classList.remove('hidden');
      load();
      startPolling();
    } catch (e) {
      token = null;
      $('login-error').textContent = e.message || 'Invalid credentials.';
      $('login-error').classList.remove('hidden');
    }
  });
  $('token-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('login-btn').click(); });
  $('logout-btn').addEventListener('click', signOut);

  if (token) {
    $('login-view').classList.add('hidden');
    $('dash-view').classList.remove('hidden');
    load();
    startPolling();
  }
})();
