// Vercel Serverless Function — Auto-sync order status from providers
// Runs on a schedule (see vercel.json "crons"). For every order that was
// sent to a provider and isn't finished yet, asks the provider for its
// current status/remains and updates our database automatically.
//
// Also doubles as other scheduled jobs, folded into this same file
// (rather than new ones) to stay under Vercel's Hobby-plan caps of 12
// serverless functions AND 2 cron jobs per deployment:
//   - ?job=email-campaign — daily re-engagement emails, per-user capped to
//     once every cooldownDays (default 7) (runEmailCampaignJob)
//   - the default daily run (this same 3am cron) ALSO generates fresh blog
//     content afterwards (runDailyContentJob), then posts a promo/gaming
//     update to Facebook + Telegram (runAutoPostJob) — there was no cron
//     slot left to give either of these their own schedule.

const SITE = 'https://www.afghanfollowers.online';
const { getAuth } = require('./_auth');
const { positiveRate, RELIABLE_SMM_URL, normalizeProviderService } = require('./_provider-prices');
const { resolveOrderProvider } = require('./_order-provider');
const { dbHeaders, DB_SERVICE_KEY, API_BASE, fetchInternal, logSystemError, notifyAdminBot, resolveAdminBot } = require('./_dbkey');
const { dispatchFingerprint, isPermanentDispatchError, sameFailure, dispatchAlertKey } = require('./_dispatch-errors');
const { KV_ENABLED, kvForget } = require('./_kv');
// (auto-post sends a promo image by URL from a public Supabase bucket — no
// runtime image renderer, so `sharp` is no longer pulled into this function's
// bundle; see PROMO_IMAGE_BASE / tgSendPhoto / fbPostPhoto below.)
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
// Single source of truth for the Groq model — Groq retires model IDs
// periodically (llama-3.3-70b-versatile was decommissioned, breaking the
// auto-post and blog jobs), so this stays overridable via one Vercel env var
// instead of being hardcoded here and in api/ai-chat.js separately.
// Ignore a GROQ_MODEL env var that points at a model Groq has decommissioned
// (llama-3.3-70b-versatile, the 8B-instant, and the Llama 4 pair were all
// retired 2026-06-17). If one of those is somehow set in Vercel it would make
// every AI job fail with "model does not exist" no matter how correct the code
// is — so treat a dead value as unset and fall back to the working default.
const _GROQ_DEAD_MODELS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'];
const GROQ_MODEL = (process.env.GROQ_MODEL && _GROQ_DEAD_MODELS.indexOf(process.env.GROQ_MODEL) === -1) ? process.env.GROQ_MODEL : 'openai/gpt-oss-120b';
// Reasoning models (gpt-oss, qwen3, deepseek-r1) spend part of the token
// budget on a hidden chain-of-thought and return empty content if starved —
// see api/ai-chat.js for the full note. Ask for low reasoning effort and give
// extra headroom for those; a plain model gets neither param.
const GROQ_IS_REASONING = /gpt-oss|qwen3|deepseek-r1/i.test(GROQ_MODEL);

// Social posting with a promo image. The auto-post used to RENDER a PNG per
// platform at runtime with `sharp` (see the old api/_autopost-image.js), but
// `sharp` bundles a ~100MB native binary into every function that
// transitively requires this file (sync-orders and the three that import it
// for dispatchOneOrder), which exhausted Vercel's 10GB free Function Storage.
// Now the three platform template images are plain static files served from
// this site's own /promo folder (committed to the repo, exactly like /icons),
// and we send them by URL — Telegram and Facebook fetch the image themselves.
// No image library, no native binary, zero npm deps: the function bundle stays
// a few KB, and static assets don't count against Vercel's Function Storage.
// Set PROMO_IMAGE_BASE in Vercel to override (e.g. point at a CDN/bucket);
// the default is this site's /promo directory.
const PROMO_IMAGE_BASE = process.env.PROMO_IMAGE_BASE || `${SITE}/promo`;

// templateKey is 'instagram' | 'tiktok' | 'youtube' (see AUTOPOST_PLATFORMS);
// the file names in the bucket match "<key>-template.png".
function promoImageUrl(templateKey) {
  return `${PROMO_IMAGE_BASE}/${templateKey}-template.png`;
}

async function tgSendMessage(token, chatId, text, replyMarkup) {
  const body = { chat_id: chatId, text: text, disable_web_page_preview: false };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.json();
}

// Send a photo (by URL) with the post as its caption. Telegram caps a photo
// caption at 1024 chars, so anything longer is sent as a normal follow-up
// message rather than being silently truncated.
async function tgSendPhoto(token, chatId, photoUrl, caption, replyMarkup) {
  const cap = caption && caption.length <= 1024 ? caption : '';
  const body = { chat_id: chatId, photo: photoUrl };
  if (cap) body.caption = cap;
  if (replyMarkup) body.reply_markup = replyMarkup;
  const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await r.json();
  if (data && data.ok && caption && !cap) {
    await tgSendMessage(token, chatId, caption).catch(() => {});
  }
  return data;
}

// Publish a photo (by URL) to the page with the post text as its caption.
// The Graph /photos edge takes `url` + `caption` and returns { id, post_id }.
async function fbPostPhoto(pageId, pageToken, photoUrl, caption) {
  const r = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photos`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: photoUrl, caption: caption, access_token: pageToken })
  });
  return r.json();
}

module.exports = async (req, res) => {
  // ?status=1 — a pure read: report whether today's email jobs (the daily
  // bulk campaign, the weekly re-engagement campaign) have actually sent
  // anything, without running ANY job. Every other query shape on this
  // endpoint (including a bare hit with no params at all) has real side
  // effects — it retries stuck order dispatches to the real provider and,
  // once a day, sends real customer emails — so "just check status" can
  // never safely reuse those paths; this is the one branch that only reads.
  if (req.query && (req.query.status === '1' || req.query.status === 'true')) {
    return runStatusCheck(req, res);
  }

  if (req.query && req.query.job === 'email-campaign') {
    return runEmailCampaignJob(req, res);
  }

  // ?job=auto-post — on-demand manual trigger for the daily promo/growth post,
  // outside the normal 3am cron. No schedule of its own (see vercel.json —
  // Hobby plan caps cron jobs at 2, already used by the daily sweep + weekly
  // email-campaign); this exists purely for manual testing/preview.
  // &dryrun=1 skips both Facebook and the real Telegram channel entirely and
  // only DMs the admin chat a labeled preview, so it never counts as (or
  // blocks) the real once-a-day post the 3am cron already handles.
  if (req.query && req.query.job === 'auto-post') {
    const isDryRun = req.query.dryrun === '1' || req.query.dryrun === 'true';
    const result = await runAutoPostJob({ dryRun: isDryRun }).catch(e => ({ ok: false, error: e.message }));
    return res.status(200).json(result);
  }

  // ?job=daily-report — on-demand manual trigger for the daily Telegram stats
  // report. Bypasses the once-per-day dedup guard so the admin can preview
  // the report any time without waiting for the 10PM cron.
  if (req.query && req.query.job === 'daily-report') {
    const result = await runDailyStatsReportJob({ force: true }).catch(e => ({ ok: false, error: e.message }));
    return res.status(200).json(result);
  }

  // ?job=balance-report — on-demand manual trigger for the daily "balance
  // report" (all users holding a positive wallet balance + total), to the
  // admin bot. Bypasses the once-per-day dedup guard for previewing on demand.
  if (req.query && req.query.job === 'balance-report') {
    const result = await runBalanceReportJob({ force: true }).catch(e => ({ ok: false, error: e.message }));
    return res.status(200).json(result);
  }

  if (req.query?.job === 'gift-rewards') return require('./_gift-rewards').giftRewards(req, res);

  if (req.query?.job === 'provider-prices') {
    const scheduled = req.method === 'GET' &&
      await require('./_price-schedule-auth').verifyPriceSchedule(req.headers.authorization);
    if (!scheduled && (req.method !== 'POST' || getAuth(req)?.role !== 'admin')) {
      return res.status(403).json({ ok: false, error: 'Admin login required' });
    }
    try {
      const body = scheduled ? {} : (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {});
      const providerId = body.providerId == null ? null : String(body.providerId);
      if (providerId !== null && !/^[a-zA-Z0-9_-]{1,80}$/.test(providerId)) {
        return res.status(400).json({ ok:false, error:'Invalid provider' });
      }
      const result = await runProviderPriceSync(scheduled ? 'automatic' : 'manual', providerId);
      if (result.skipped && result.error) return res.status(404).json(result);
      return res.status(result.ok ? 200 : 502).json(result);
    } catch (_) {
      return res.status(502).json({ ok: false, error: 'Could not synchronize provider prices' });
    }
  }

  if (req.query && req.query.job === 'provider-scan') {
    const result = await runProviderIntelJob({ force: true }).catch(e => ({ ok: false, error: e.message }));
    return res.status(200).json(result);
  }

  // ?job=bot-check — read-only: identify which real bot each token points at
  // (main = smm_tg_bot, admin = ADMIN_BOT_TOKEN), so a swapped/mis-set token
  // is obvious. Returns only bot usernames + chat ids, never the tokens.
  if (req.query && req.query.job === 'bot-check') {
    const admin = await resolveAdminBot();
    let cfg = {};
    try {
      const response = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
      const db = await response.json();
      cfg = db.smm_tg_bot || {};
    } catch (e) {}
    // Inspect every configured credential source, including shadowed env
    // overrides. Tokens stay server-side and are never echoed.
    const sources = [
      ['panel.main', cfg.token], ['panel.admin', cfg.adminToken],
      ['env.TG_BOT_TOKEN', process.env.TG_BOT_TOKEN],
      ['env.ADMIN_BOT_TOKEN', process.env.ADMIN_BOT_TOKEN]
    ];
    const unique = new Map();
    for (const [source, token] of sources) {
      if (!token) continue;
      if (!unique.has(token)) unique.set(token, []);
      unique.get(token).push(source);
    }
    const bots = await Promise.all(Array.from(unique, async ([token, sources]) => {
      async function read(method) {
        try {
          const result = await fetch('https://api.telegram.org/bot' + token + '/' + method).then(r => r.json());
          return result && result.ok ? result.result : null;
        } catch (e) { return null; }
      }
      const [me, hook, commands] = await Promise.all([
        read('getMe'), read('getWebhookInfo'), read('getMyCommands')
      ]);
      let webhookHost = null;
      if (hook && hook.url) {
        try { webhookHost = new URL(hook.url).hostname; } catch (e) {}
      }
      return {
        sources, username: me ? '@' + me.username : null,
        identityVerified: !!me, webhookChecked: !!hook,
        webhookConfigured: hook ? !!hook.url : null, webhookHost,
        pendingUpdates: hook ? hook.pending_update_count : null,
        commands: Array.isArray(commands) ? commands.map(c => c.command) : null,
        role: token === admin.token && token === cfg.token ? 'main+admin'
          : token === admin.token ? 'admin' : token === cfg.token ? 'main' : 'override'
      };
    }));
    const out = {
      configuredCredentialCount: sources.filter(pair => !!pair[1]).length,
      distinctCredentialCount: bots.length,
      verifiedBotCount: new Set(bots.filter(b => b.identityVerified).map(b => b.username)).size,
      bots
    };
    return res.status(200).json(out);
  }

  // ?job=email-check — browser-accessible health check for the daily customer
  // email campaign (the gated ?status=1 above returns the same figures but
  // needs the x-db-key header). Only non-sensitive status — booleans, counts,
  // config presence — never any recipient address.
  if (req.query && req.query.job === 'email-check') {
    try {
      const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
      const db = await dbResp.json();
      const today = todayKey();
      const cfg = db.smm_email_auto_cfg || {};
      const listData = db.smm_bulk_campaign_list;
      const hasList = !!(listData && Array.isArray(listData.all) && listData.all.length);
      const sentLog = db.smm_bulk_campaign_sent || {};
      const statuses = (listData && listData.statuses) || {};
      // Same merged pool the campaign uses: uploaded list (enabled statuses) +
      // panel users, deduped by lowercased email.
      const poolMap = {};
      if (hasList) listData.all.forEach(function (r) { if (r && r.email && statuses[r.status]) { const e = String(r.email).trim().toLowerCase(); if (e.indexOf('@') > -1) poolMap[e] = 1; } });
      (db.smm_users || []).forEach(function (u) { if (u && u.email && u.status !== 'suspended') { const e = String(u.email).trim().toLowerCase(); if (e.indexOf('@') > -1) poolMap[e] = 1; } });
      const poolEmails = Object.keys(poolMap);
      const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000, nowMs = Date.now();
      const dueToday = poolEmails.filter(function (e) { const ts = sentLog[e]; if (!ts) return true; const l = Date.parse(ts); return isNaN(l) || (nowMs - l) >= COOLDOWN_MS; }).length;
      const sentToday = Object.keys(sentLog).map(function (k) { return sentLog[k]; }).filter(function (ts) { return typeof ts === 'string' && ts.slice(0, 10) === today; }).length;
      return res.status(200).json({
        emailCheck: true,
        resendConfigured: !!RESEND_API_KEY,
        fromEmailConfigured: !!cfg.from,
        // effective sender the bulk campaign will actually use: panel From
        // Email, else the RESEND_FROM_EMAIL env fallback (if it's a real value)
        effectiveFrom: cfg.from || ((RESEND_FROM_EMAIL && RESEND_FROM_EMAIL !== 'onboarding@resend.dev') ? RESEND_FROM_EMAIL : null),
        fromName: cfg.fromName || null,
        uploadedListSize: hasList ? listData.all.length : 0,
        panelUsers: (db.smm_users || []).length,
        combinedPool: poolEmails.length,
        dailySend: Math.min(cfg.dailyLimit > 0 ? cfg.dailyLimit : Infinity, Math.max(1, Math.ceil(poolEmails.length / 7))),
        dueTodayWithin7dRule: dueToday,
        sentToday: sentToday,
        lastRunDate: db.smm_last_bulk_campaign_date || null,
        ranToday: db.smm_last_bulk_campaign_date === today,
        reengagementActive: !!cfg.active
      });
    } catch (e) { return res.status(200).json({ emailCheck: true, ok: false, error: e.message }); }
  }

  // Order syncing, daily content, and auto-post are three independent jobs
  // piggybacked on this one daily cron invocation (see the file header for
  // why). Each runs in its own try/catch so a failure in one (e.g. a
  // provider API being down) can never silently prevent the others from
  // running — previously an uncaught error anywhere in the order-sync logic
  // below skipped content/auto-post entirely while still returning HTTP 200,
  // which is exactly the kind of failure that's invisible unless someone
  // reads the response body instead of just the status code.
  // ?force=1 — a deliberate manual click on "Retry Sync Now" in the admin
  // panel, as opposed to the automatic daily cron (or Vercel's own retries/
  // uptime pings hitting this unauthenticated endpoint, which is what the
  // RETRY_AGE_MS cooldown below guards against). A conscious one-off admin
  // click doesn't carry that same double-dispatch risk, so it can skip the
  // cooldown and check every never-sent order immediately — but only when
  // authenticated as the admin panel (same x-db-key every other admin-only
  // action here requires), otherwise anyone hitting this public, unauthed
  // URL with ?force=1 could reintroduce the exact double-dispatch race the
  // cooldown exists to prevent.
  const force = !!(req.query && (req.query.force === '1' || req.query.force === 'true')
    && DB_SERVICE_KEY && req.headers['x-db-key'] === DB_SERVICE_KEY);

  // Email jobs run FIRST — the order-sync, content, and auto-post jobs below
  // can take many seconds (provider API calls per order, Groq, Telegram/FB
  // uploads), and Vercel's 10-second Hobby-plan function timeout silently
  // kills any work that hasn't started yet. Emails are the most business-
  // critical output of this cron and must not be starved by slow I/O below.
  let bulkEmailResult = null;
  try { bulkEmailResult = await runBulkEmailCampaignJob(); } catch (e) { bulkEmailResult = { ok: false, error: e.message }; }

  let reengagementResult = null;
  try { reengagementResult = await runReengagementEmailJob(); } catch (e) { reengagementResult = { ok: false, error: e.message }; }

  let syncResult;
  try {
    syncResult = await runOrderSyncJob(force);
  } catch (e) {
    syncResult = { ok: false, error: e.message };
  }

  let contentResult = null;
  try { contentResult = await runDailyContentJob(); } catch (e) { contentResult = { ok: false, error: e.message }; }

  let autoPostResult = null;
  try { autoPostResult = await runAutoPostJob(); } catch (e) { autoPostResult = { ok: false, error: e.message }; }

  let providerIntelResult = null;
  try { providerIntelResult = await runProviderIntelJob(); } catch (e) { providerIntelResult = { ok: false, error: e.message }; }

  return res.status(200).json(Object.assign({}, syncResult, { content: contentResult, autoPost: autoPostResult, bulkEmail: bulkEmailResult, reengagement: reengagementResult, providerIntel: providerIntelResult }));
};

// Exposed so api/place-order.js can dispatch a single order on demand
// (right after a customer places it, or an admin approves one) using the
// exact same claim-then-dispatch logic this file's own retry sweep uses —
// see dispatchOneOrder() above for why a shared implementation matters.
module.exports.dispatchOneOrder = dispatchOneOrder;

// Claim-then-dispatch for exactly one order, entirely server-side — the
// provider's URL/API key never leave this function (read from the DB
// snapshot passed in, or fetched fresh below), unlike the old
// place-order.js which took them straight from the client's request body.
// Used both by the batch retry loop below and, on demand, by
// api/place-order.js right after a customer places (or an admin approves)
// an order, so dispatch stays instant instead of waiting for the next cron.
//
// Re-checks against the LATEST server state immediately before dispatching
// (not just the snapshot the caller passed in) and writes a fresh
// dispatchAttemptedAt right away — this endpoint/job can be invoked more
// than once close together (Vercel retries, overlapping cron/manual runs,
// a customer's place-order call racing the daily retry sweep); without that
// re-check, two overlapping calls could both see the same "never sent"
// snapshot and both dispatch the same order to the provider before either
// wrote back — a genuine duplicate order to the same link.
//
// A handful of the core function's failure reasons are routine concurrency
// guards, not bugs (another call already claimed/finished this exact
// order) — logging those to the admin panel's System Alerts page would
// just be noise on every busy moment. Everything else (config missing,
// the provider itself rejecting the order, a thrown exception) is a real
// problem worth surfacing, so this thin wrapper is the one place that
// decides which is which, instead of scattering that judgment across every
// return statement inside the core function below.
const BENIGN_DISPATCH_ERRORS = ['Already dispatched or finished', 'Dispatch already in progress'];
async function dispatchOneOrder(order, dbSnapshot, opts) {
  opts = opts || {};
  // Read the persisted incident as well as the order, so a stale tab or a
  // fresh serverless instance cannot re-alert on an already blocked order.
  let latest = order;
  try {
    const response = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    const db = await response.json();
    if (response.ok) latest = (db.smm_orders || []).find(o => String(o.id) === String(order.id)) || order;
  } catch (_) { /* core still performs its own claim check before dispatch */ }
  const fingerprint = dispatchFingerprint(latest, dbSnapshot);
  const previous = latest.dispatchFailure;
  if (!opts.force && !latest.provOrderId && !['completed', 'cancelled', 'canceled', 'refunded', 'pending_approval'].includes(latest.status)
      && previous && previous.permanent
      && previous.fingerprint === fingerprint) {
    return { ok: false, error: previous.message, blocked: true };
  }
  const result = await dispatchOneOrderCore(latest, dbSnapshot, opts);
  if (result.ok) {
    if (previous) {
      if (KV_ENABLED) await kvForget(dispatchAlertKey('Order #' + latest.id + ' failed to dispatch: ' + previous.message, previous.fingerprint));
      await fetchInternal(API_BASE + '/api/db', {
        method: 'POST', headers: dbHeaders(),
        body: JSON.stringify({ smm_orders: [{ id: latest.id, dispatchFailure: null }],
          smm_error_log_resolve: { source: 'dispatch', orderId: latest.id }, smm_ts: Date.now() })
      }).catch(() => {});
    }
    return result;
  }
  if (BENIGN_DISPATCH_ERRORS.includes(result.error)) return result;
  const unchanged = sameFailure(previous, result.error, fingerprint);
  const failure = {
    id: unchanged ? previous.id : Date.now() + '-' + Math.random().toString(36).slice(2, 10),
    message: result.error, fingerprint, permanent: isPermanentDispatchError(result.error),
    firstSeenAt: unchanged ? previous.firstSeenAt : Date.now(), lastSeenAt: Date.now(),
    attempts: unchanged ? (Number(previous.attempts) || 1) + 1 : 1
  };
  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST', headers: dbHeaders(),
    body: JSON.stringify({ smm_orders: [{ id: latest.id, dispatchFailure: failure }], smm_ts: Date.now() })
  }).catch(() => {});
  // Transient failures may be retried, but the same unresolved incident
  // does not send another Telegram notification on each attempt.
  if (!unchanged) {
    await logSystemError('dispatch', 'Order #' + latest.id + ' failed to dispatch: ' + result.error, {
      orderId: latest.id, service: latest.svcName || latest.svc || latest.service,
      error: result.error, incident: fingerprint, eventId: failure.id, permanent: failure.permanent
    });
  }
  return result;
}
async function reportProviderBalance(prov, orderId) {
  const escape = (value) => String(value).replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  let balance = 'موجودی از پروایدر دریافت نشد';
  try {
    const response = await fetch(prov.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: prov.key, action: 'balance' }).toString(),
      signal: AbortSignal.timeout(3000)
    });
    if (response.ok) {
      const data = await response.json();
      const amount = String(data?.balance ?? '').trim();
      const currency = String(data?.currency ?? '').trim();
      if (!data?.error && /^[+-]?\d{1,18}(?:\.\d{1,12})?$/.test(amount)) {
        balance = '<code>' + amount + (/^[a-z]{3}$/i.test(currency) ? ' ' + currency.toUpperCase() : '') + '</code>';
      }
    }
  } catch (_) {
    // A failed balance lookup must not change the order outcome.
  }
  await notifyAdminBot('💳 <b>موجودی پروایدر پس از سفارش</b>\n'
    + '📦 سفارش #' + escape(orderId) + '\n'
    + '🏷 ' + escape(String(prov.name || prov.id || 'پروایدر').slice(0, 120)) + '\n'
    + 'موجودی: ' + balance);
}

async function dispatchOneOrderCore(order, dbSnapshot, opts) {
  opts = opts || {};
  const providers = (dbSnapshot && dbSnapshot.providers) || [];
  const svcList = (dbSnapshot && dbSnapshot.svcList) || [];
  const finishedStatuses = ['completed', 'canceled', 'cancelled', 'refunded', 'pending_approval'];
  const RETRY_AGE_MS = 30 * 60 * 1000; // 30 minutes

  if (order.provOrderId || finishedStatuses.includes(order.status)) {
    return { ok: false, error: 'Already dispatched or finished' };
  }

  // Prefer the stable IDs captured directly on the order at creation time
  // (smm-panel.html's placeOrder()/claimFreeLikes()) — immune to the
  // service catalog's free-text name drifting after a re-import or edit,
  // which is exactly what silently and permanently stuck real orders here
  // before: the name-only lookup below stopped matching anything the
  // moment a service got renamed. Only orders placed before this field
  // existed fall back to the name-based lookup.
  let provNumericId, provId;
  if (order.svcId && order.provId) {
    provNumericId = order.svcId;
    provId = order.provId;
  } else {
    const svcRow = svcList.find(s => s[2] === order.svcName || s[2] === order.svc || s[3] === order.svcName);
    if (!svcRow) return { ok: false, error: 'Service not found in catalog' };
    provNumericId = svcRow[1]; // provider's numeric service id
    provId = svcRow[5];
  }
  const prov = resolveOrderProvider(providers, provId);
  if (!prov || !prov.url || !prov.key) return { ok: false, error: 'Provider config not found' };

  let claimed;
  try {
    const freshResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    const freshDb = await freshResp.json();
    const freshOrder = (freshDb.smm_orders || []).find(x => String(x.id) === String(order.id));
    if (!freshOrder) return { ok: false, error: 'Order not found' };
    if (freshOrder.provOrderId || finishedStatuses.includes(freshOrder.status)) {
      return { ok: false, error: 'Already dispatched or finished' };
    }
    const freeLikeReward = freshOrder.free === true && Number(freshOrder.qty) === 100
      && ['instagram', 'tiktok'].includes(freshOrder.platform || freshOrder.plat)
      && /\blikes?\b/i.test(freshOrder.svcName || freshOrder.svc || freshOrder.service || '')
      && Number.isFinite(Date.parse(freshOrder.approvedAt));
    if (!(Number(freshOrder.cost) > 0) && !freeLikeReward) {
      return { ok: false, error: 'Order is missing a valid payment or approved reward' };
    }
    if (!opts.force && freshOrder.dispatchAttemptedAt && (Date.now() - freshOrder.dispatchAttemptedAt) <= RETRY_AGE_MS) {
      // Another call claimed (or already dispatched) this since our caller's
      // snapshot was taken — back off rather than race it.
      return { ok: false, error: 'Dispatch already in progress' };
    }
    claimed = Object.assign({}, freshOrder, { dispatchAttemptedAt: Date.now() });
    await fetchInternal(API_BASE + '/api/db', {
      method: 'POST',
      headers: dbHeaders(),
      body: JSON.stringify({ smm_orders: [claimed], smm_ts: Date.now() })
    });
  } catch (e) {
    return { ok: false, error: 'Claim check failed: ' + e.message };
  }

  try {
    const formData = new URLSearchParams();
    formData.append('key', prov.key);
    formData.append('action', 'add');
    formData.append('service', provNumericId);
    formData.append('link', claimed.link);
    formData.append('quantity', claimed.qty);

    const r = await fetch(prov.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formData.toString()
    });
    const text = await r.text();
    let result;
    try { result = JSON.parse(text); } catch (e) {
      return { ok: false, error: 'Bad response', rawText: text.slice(0, 200) };
    }
    if (result.order) {
      claimed.provOrderId = result.order;
      claimed.provId = prov.id;
      claimed.status = 'processing';
      // Write back immediately via a merge-safe single-order update (not a
      // full-array overwrite) so this can never clobber an order placed or
      // edited elsewhere while this call was running.
      await fetchInternal(API_BASE + '/api/db', {
        method: 'POST',
        headers: dbHeaders(),
        body: JSON.stringify({ smm_orders: [claimed], smm_ts: Date.now() })
      });
      await reportProviderBalance(prov, claimed.id).catch(() => {});
      return { ok: true, provOrderId: result.order };
    }
    return { ok: false, error: result.error || 'No order id returned', rawResponse: result };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Read-only status report for the two actual EMAIL jobs this file runs
// (the daily bulk campaign and the weekly re-engagement campaign) — see the
// ?status=1 branch in module.exports above for why this never triggers
// either job itself. Gated behind the same shared key every other
// admin-only read/write in this project requires (see place-order.js,
// notify-telegram.js, db.js) — nothing sensitive is returned (just dates
// and counts, no addresses or content), but keeping one consistent gate
// everywhere is simpler to reason about than deciding case by case which
// "harmless" endpoint gets to skip it.
async function runStatusCheck(req, res) {
  if (DB_SERVICE_KEY && req.headers['x-db-key'] !== DB_SERVICE_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    const db = await dbResp.json();
    const today = todayKey();

    // Bulk campaign: smm_last_bulk_campaign_date is the job's own
    // once-a-day guard (see runBulkEmailCampaignJob below) — it only gets
    // set to today's date on a day the job actually ran (found a recipient
    // list, had a configured "from" address, etc.), not just on any hit to
    // this file. smm_bulk_campaign_sent maps email -> ISO timestamp of the
    // last time each recipient was sent to, across all days.
    const sentLog = db.smm_bulk_campaign_sent || {};
    const sentTimestamps = Object.keys(sentLog).map(function (k) { return sentLog[k]; });
    const bulkSentToday = sentTimestamps.filter(function (ts) { return typeof ts === 'string' && ts.slice(0, 10) === today; }).length;
    const listData = db.smm_bulk_campaign_list;
    const hasRecipientList = !!(listData && Array.isArray(listData.all) && listData.all.length);
    const statuses = (listData && listData.statuses) || {};
    const remainingInCycle = hasRecipientList
      ? listData.all.filter(function (r) { return statuses[r.status] && !sentLog[r.email]; }).length
      : 0;
    // Mirrors runBulkEmailCampaignJob's own reset countdown so this status
    // check can show "restarts in N day(s)" without waiting for the next
    // cron run to report it.
    const CYCLE_RESET_MS = 7 * 24 * 60 * 60 * 1000;
    const cycleAt = db.smm_bulk_campaign_cycle_at || 0;
    let cycleResetInDays = null;
    if (hasRecipientList && remainingInCycle === 0) {
      cycleResetInDays = cycleAt ? Math.max(0, Math.ceil((CYCLE_RESET_MS - (Date.now() - cycleAt)) / 86400000)) : 7;
    }

    // Weekly re-engagement campaign has no single "did it run" flag —
    // runEmailCampaignJob only appends to each recipient's own emailLog, so
    // "sent today" here means "count of users with an emailLog entry dated
    // today", not a job-level marker. Runs daily now (see vercel.json's
    // ?job=email-campaign cron) — cooldownDays (default 7) is what keeps
    // any one user from being emailed more than once a week.
    const cfg = db.smm_email_auto_cfg || {};
    const users = db.smm_users || [];
    const reengagementSentToday = users.filter(function (u) {
      var log = u.emailLog || [];
      return log.some(function (ts) { return typeof ts === 'string' && ts.slice(0, 10) === today; });
    }).length;

    return res.status(200).json({
      ok: true,
      today: today,
      bulkEmailCampaign: {
        active: hasRecipientList,
        lastRunDate: db.smm_last_bulk_campaign_date || null,
        ranToday: db.smm_last_bulk_campaign_date === today,
        sentToday: bulkSentToday,
        totalEverSent: sentTimestamps.length,
        dailyLimit: (db.smm_email_auto_cfg && db.smm_email_auto_cfg.dailyLimit) || 200,
        remainingInCycle: remainingInCycle,
        cycleResetInDays: cycleResetInDays
      },
      weeklyReengagementEmail: {
        active: !!cfg.active,
        sentToday: reengagementSentToday,
        note: 'Runs daily via /api/sync-orders?job=email-campaign and the main cron — cooldownDays (default 7) prevents the same user being emailed more than once per week.'
      },
      resendConfigured: !!RESEND_API_KEY
    });
  } catch (e) {
    return res.status(200).json({ ok: false, error: e.message });
  }
}

async function runOrderSyncJob(force) {
  // 1. Get current data
  const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await dbResp.json();
  const orders = db.smm_orders || [];
  const providers = db.smm_providers || [];
  const svcList = db.smm_svc || []; // compact array format: [id, svcId, fullDesc, category, provName, provId, cost, price, min, max, active]

  // 1b. Retry orders that were never actually sent to the provider (no provOrderId yet).
  // 'pending_approval' (free-likes referral claims awaiting admin review) is excluded
  // here too — those must never reach the provider until an admin approves them.
  //
  // dispatchAttemptedAt is set the moment a customer order or an admin's
  // Free Likes approval fires its own /api/place-order call, *before*
  // provOrderId comes back. This retry sweep also catches place-order.js
  // calls that failed outright (network error, provider down) before they
  // could write anything back. Only orders stuck for a while (or with no
  // attempt recorded at all — e.g. legacy orders) are retried here; a fresh
  // attempt is left alone for RETRY_AGE_MS so this sweep can never race an
  // in-flight on-demand dispatch and send the same order twice.
  const RETRY_AGE_MS = 30 * 60 * 1000; // 30 minutes
  const finishedStatuses = ['completed', 'canceled', 'cancelled', 'refunded', 'pending_approval'];
  const neverSent = orders.filter(o => {
    if (o.provOrderId || finishedStatuses.includes(o.status)) return false;
    if (o.dispatchFailure && o.dispatchFailure.permanent) return true;
    if (force || !o.dispatchAttemptedAt) return true;
    return (Date.now() - o.dispatchAttemptedAt) > RETRY_AGE_MS;
  });
  let retried = 0;
  const retryDebug = [];

  for (const o of neverSent) {
    const result = await dispatchOneOrder(o, { providers, svcList }, { force });
    if (result.ok) {
      retried++;
      retryDebug.push({ orderId: o.id, ok: true, newProvOrderId: result.provOrderId });
    } else {
      retryDebug.push(Object.assign({ orderId: o.id }, result));
    }
  }

  // Persist stuck-order diagnostics so the admin panel can surface them —
  // previously retryDebug only existed in this HTTP response, invisible
  // unless someone happened to hit this endpoint directly and read the raw
  // JSON (which is how these got noticed at all). Replaced wholesale each
  // run so a resolved/succeeded order automatically drops off the list.
  // (Successful dispatches are already written back per-order above, not
  // batched here, so this write only ever touches the diagnostics field.)
  const stuckOrders = retryDebug.filter(d => d.error);
  if (retryDebug.length > 0) {
    await fetchInternal(API_BASE + '/api/db', {
      method: 'POST',
      headers: dbHeaders(),
      body: JSON.stringify({ smm_stuck_orders: stuckOrders, smm_ts: Date.now() })
    });
  }

  // 2. Find orders that still need checking (sent to a provider, not finished)
  const finished = ['completed', 'canceled', 'cancelled', 'refunded'];
  const pending = orders.filter(o => o.provOrderId && !finished.includes(o.status));

  if (!pending.length) {
    // Also backfill historical cancellations and retry queued refund messages.
    const saved = await fetchInternal(API_BASE + '/api/db', {
      method: 'POST', headers: dbHeaders(), body: JSON.stringify({ smm_refunds_reconcile: true })
    });
    const result = await saved.json();
    if (!saved.ok || !result.ok) throw new Error('Refund reconciliation could not be saved');
    return { ok: true, checked: 0, updated: 0, retried, retryDebug, message: 'No pending orders' };
  }

  // 3. Group pending orders by provider (matched via provId stored on the order, if present,
  //    otherwise fall back to trying every provider — most panels have one provider anyway)
  const byProvider = {};
  pending.forEach(o => {
    const key = o.provId === undefined || o.provId === null || o.provId === '' ? '' : String(o.provId);
    if (!byProvider[key]) byProvider[key] = [];
    byProvider[key].push(o);
  });

  let updated = 0;
  const changedOrders = [];
  const idToOrder = {};
  orders.forEach(o => { idToOrder[o.id] = o; });
  const debugInfo = [];

  for (const provId of Object.keys(byProvider)) {
    const group = byProvider[provId];
    const prov = resolveOrderProvider(providers, provId);
    if (!prov || !prov.url || !prov.key) {
      group.forEach(o => debugInfo.push({
        orderId: o.id, provOrderId: o.provOrderId,
        error: 'Provider missing or ambiguous; status left unchanged'
      }));
      continue;
    }

    // Check each order individually — this provider does not reliably
    // support bulk/comma-separated status requests.
    for (const o of group) {
      try {
        const formData = new URLSearchParams();
        formData.append('key', prov.key);
        formData.append('action', 'status');
        formData.append('order', String(o.provOrderId));

        const r = await fetch(prov.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: formData.toString()
        });
        const text = await r.text();
        let info;
        try { info = JSON.parse(text); } catch (e) {
          debugInfo.push({ orderId: o.id, provOrderId: o.provOrderId, error: 'JSON parse failed', rawText: text.slice(0, 200) });
          continue;
        }

        debugInfo.push({ orderId: o.id, provOrderId: o.provOrderId, rawResponse: info });

        if (!info || info.error) continue;

        let changed = false;
        if (info.status) {
          const mapped = mapStatus(info.status);
          if (mapped && mapped !== o.status) { o.status = mapped; changed = true; }
        }
        if (info.remains !== undefined) {
          const remainNum = parseInt(info.remains);
          if (!isNaN(remainNum) && remainNum !== o.remain) { o.remain = remainNum; changed = true; }
        }
        if (info.start_count !== undefined) {
          const startNum = parseInt(info.start_count);
          if (!isNaN(startNum) && startNum !== o.startCount) { o.startCount = startNum; changed = true; }
        }
        if (changed) { updated++; changedOrders.push(o); }
      } catch (e) {
        debugInfo.push({ orderId: o.id, provOrderId: o.provOrderId, error: e.message });
        continue;
      }
    }
  }

  // Persist only changed orders; reconcile refunds even when status is unchanged.
  const saved = await fetchInternal(API_BASE + '/api/db', {
    method: 'POST', headers: dbHeaders(),
    body: JSON.stringify({ smm_orders_sync: changedOrders, smm_refunds_reconcile: true, smm_ts: Date.now() })
  });
  const result = await saved.json();
  if (!saved.ok || !result.ok) throw new Error('Order status/refund changes could not be saved');

  return { ok: true, checked: pending.length, updated, retried, retryDebug, debugInfo };
}

function mapStatus(providerStatus) {
  const s = String(providerStatus).toLowerCase();
  if (s.includes('complet')) return 'completed';
  if (s.includes('partial')) return 'partial';
  if (s.includes('in progress')) return 'in_progress';
  if (s.includes('process')) return 'processing';
  if (s.includes('cancel')) return 'cancelled';
  if (s.includes('refund')) return 'refunded';
  if (s.includes('pending')) return 'pending';
  return null;
}

// ── Weekly re-engagement email campaign (server-side) ──
// Runs entirely on the server via vercel.json's cron schedule, so it fires
// reliably every week regardless of whether anyone has the admin panel's
// Email Automation tab open in a browser — a client-side setInterval() only
// ever ran while that exact tab stayed open continuously, which is not
// realistic over a week.
const DEFAULT_SUBJECT = 'We miss you, {{name}}! 🌟 Come back and grow your social media';
const DEFAULT_BODY = '<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#f8f9fa">'
  + '<div style="background:linear-gradient(135deg,#7c5cfc,#00d2a0);padding:20px;border-radius:12px 12px 0 0;text-align:center">'
  + '<h1 style="color:#fff;margin:0;font-size:22px">🌟 {{site_name}}</h1></div>'
  + '<div style="background:#fff;padding:28px;border-radius:0 0 12px 12px">'
  + '<h2 style="color:#1a202c;margin-bottom:8px">Hi {{name}}, we miss you! 👋</h2>'
  + '<p style="color:#555;line-height:1.7">You haven\'t visited {{site_name}} for {{days}} days. Your account balance is ${{balance}} — ready to use!</p>'
  + '<div style="text-align:center;margin:20px 0"><a href="{{panel_link}}" style="background:linear-gradient(135deg,#7c5cfc,#5b21b6);color:#fff;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700">🚀 Back to Panel</a></div>'
  + '</div></div>';

function fillVars(text, user, daysInactive, cfg) {
  const siteName = cfg.fromName || 'Afghan Followers';
  const panelLink = SITE + '/smm-panel.html';
  return text
    .replace(/\{\{name\}\}/g, user.fname || 'User')
    .replace(/\{\{email\}\}/g, user.email || '')
    .replace(/\{\{days\}\}/g, daysInactive || 0)
    .replace(/\{\{balance\}\}/g, (parseFloat(user.balance) || 0).toFixed(2))
    .replace(/\{\{panel_link\}\}/g, panelLink)
    .replace(/\{\{site_name\}\}/g, siteName);
}

function getInactiveUsers(users, cfg) {
  const thresholdMs = (cfg.days || 30) * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const target = cfg.target || 'all';
  return users.filter(u => {
    if (!u.email || u.email.indexOf('@') < 0) return false;
    if (u.status === 'suspended') return false;
    const last = u.lastVisit ? new Date(u.lastVisit).getTime() : new Date(u.joined).getTime();
    if (now - last < thresholdMs) return false;
    if (target === 'no_orders' && (u.orders || 0) > 0) return false;
    if (target === 'has_orders' && (u.orders || 0) === 0) return false;
    if (target === 'low_balance' && (u.balance || 0) >= 5) return false;
    return true;
  });
}

function canSendTo(u, cfg) {
  const log = u.emailLog || [];
  if (log.length >= (cfg.maxEmails || 3)) return false;
  if (log.length > 0) {
    const lastMs = new Date(log[log.length - 1]).getTime();
    if (Date.now() - lastMs < (cfg.cooldownDays || 7) * 24 * 60 * 60 * 1000) return false;
  }
  return true;
}

async function sendViaResend(payload) {
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await resp.json();
  if (!resp.ok || !data.id) return { ok: false, error: data.message || data.error || JSON.stringify(data) };
  return { ok: true, id: data.id };
}

async function runEmailCampaignJob(req, res) {
  try {
    const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    const db = await dbResp.json();
    const users = db.smm_users || [];
    const cfg = db.smm_email_auto_cfg || {};

    if (!cfg.active) {
      return res.status(200).json({ ok: true, skipped: true, reason: 'Automation is disabled (toggle it on in Admin -> Settings -> Email Automation)' });
    }
    if (!RESEND_API_KEY) {
      return res.status(200).json({ ok: false, error: 'RESEND_API_KEY missing in Vercel env vars' });
    }
    if (!cfg.from) {
      return res.status(200).json({ ok: false, error: 'From Email not configured in Admin -> Settings -> Email Automation' });
    }

    const inactive = getInactiveUsers(users, cfg);
    const eligible = inactive.filter(u => canSendTo(u, cfg));
    const limit = cfg.dailyLimit || 0;
    const toSend = limit > 0 ? eligible.slice(0, limit) : eligible;

    const subjTpl = cfg.subject || DEFAULT_SUBJECT;
    const bodyTpl = cfg.bodyHtml || DEFAULT_BODY;

    let sent = 0, failed = 0;
    const updatedLogs = [];
    for (const u of toSend) {
      const last = u.lastVisit || u.joined;
      const days = Math.floor((Date.now() - new Date(last).getTime()) / (24 * 60 * 60 * 1000));
      const subject = fillVars(subjTpl, u, days, cfg);
      const html = fillVars(bodyTpl, u, days, cfg);
      const payload = {
        from: cfg.fromName ? cfg.fromName + ' <' + cfg.from + '>' : cfg.from,
        to: [u.email],
        subject: subject,
        html: html
      };
      if (cfg.replyTo) payload.reply_to = cfg.replyTo;

      const result = await sendViaResend(payload);
      if (result.ok) {
        sent++;
        const log = (u.emailLog || []).concat([new Date().toISOString()]);
        updatedLogs.push({ id: u.id, emailLog: log });
      } else {
        failed++;
      }
    }

    if (updatedLogs.length) {
      await fetchInternal(API_BASE + '/api/db', {
        method: 'POST',
        headers: dbHeaders(),
        body: JSON.stringify({ smm_users_email_log: updatedLogs, smm_ts: Date.now() })
      });
    }

    // Also run the bulk campaign from this 10PM cron — the 3AM cron runs it
    // too but bulk email is idempotent (smm_last_bulk_campaign_date guard
    // prevents double-sending on the same day) and this slot gives emails
    // a second guaranteed window in case the 3AM function timed out early.
    const bulkResult = await runBulkEmailCampaignJob().catch(e => ({ ok: false, error: e.message }));

    // Daily Telegram stats report — fires at 22:00 German time (20:00 UTC)
    // alongside this cron, deduped by smm_last_daily_report_date.
    const dailyReport = await runDailyStatsReportJob().catch(e => ({ ok: false, error: e.message }));

    // Daily balance report — deduped by smm_last_balance_report_date, same slot.
    const balanceReport = await runBalanceReportJob().catch(e => ({ ok: false, error: e.message }));

    return res.status(200).json({ ok: true, inactive: inactive.length, eligible: eligible.length, sent, failed, bulk: bulkResult, dailyReport, balanceReport });
  } catch (e) {
    return res.status(200).json({ ok: false, error: e.message });
  }
}

// Standalone version of the re-engagement job — called from the main daily
// cron (no req/res) so inactive-user emails fire every day at 3 AM UTC
// alongside order sync and the bulk campaign, not only at 8 AM via the
// separate ?job=email-campaign cron. Having both crons still fire is fine:
// canSendTo()'s per-user cooldown (default 7 days) prevents double-sending.
async function runReengagementEmailJob() {
  const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await dbResp.json();
  const users = db.smm_users || [];
  const cfg = db.smm_email_auto_cfg || {};

  if (!cfg.active) return { ok: true, skipped: true, reason: 'Automation disabled' };
  if (!RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY missing' };
  if (!cfg.from) return { ok: false, error: 'From Email not configured' };

  const inactive = getInactiveUsers(users, cfg);
  const eligible = inactive.filter(u => canSendTo(u, cfg));
  const limit = cfg.dailyLimit || 0;
  const toSend = limit > 0 ? eligible.slice(0, limit) : eligible;

  const subjTpl = cfg.subject || DEFAULT_SUBJECT;
  const bodyTpl = cfg.bodyHtml || DEFAULT_BODY;

  let sent = 0, failed = 0;
  const updatedLogs = [];
  for (const u of toSend) {
    const last = u.lastVisit || u.joined;
    const days = Math.floor((Date.now() - new Date(last).getTime()) / (24 * 60 * 60 * 1000));
    const subject = fillVars(subjTpl, u, days, cfg);
    const html = fillVars(bodyTpl, u, days, cfg);
    const payload = {
      from: cfg.fromName ? cfg.fromName + ' <' + cfg.from + '>' : cfg.from,
      to: [u.email],
      subject: subject,
      html: html
    };
    if (cfg.replyTo) payload.reply_to = cfg.replyTo;
    const result = await sendViaResend(payload);
    if (result.ok) {
      sent++;
      const log = (u.emailLog || []).concat([new Date().toISOString()]);
      updatedLogs.push({ id: u.id, emailLog: log });
    } else { failed++; }
  }

  if (updatedLogs.length) {
    await fetchInternal(API_BASE + '/api/db', {
      method: 'POST', headers: dbHeaders(),
      body: JSON.stringify({ smm_users_email_log: updatedLogs, smm_ts: Date.now() })
    });
  }

  // Admin copy: send summary to admin email (dailyPreviewEmail or cfg.from)
  const adminEmail = cfg.dailyPreviewEmail || cfg.from;
  if (adminEmail && (sent > 0 || failed > 0)) {
    try {
      await sendViaResend({
        from: cfg.fromName ? cfg.fromName + ' <' + cfg.from + '>' : cfg.from,
        to: [adminEmail],
        subject: '[Admin] Re-engagement emails sent: ' + sent + ' sent, ' + failed + ' failed (' + new Date().toISOString().slice(0, 10) + ')',
        html: '<p dir="rtl" style="font-family:Tahoma,sans-serif">گزارش روزانه ایمیل‌های کاربران غیرفعال:<br>'
          + '<b>ارسال شد:</b> ' + sent + '<br>'
          + '<b>خطا:</b> ' + failed + '<br>'
          + '<b>کل غیرفعال:</b> ' + inactive.length + '<br>'
          + '<b>واجد شرایط:</b> ' + eligible.length + '</p>'
      });
    } catch (e) { /* best-effort — never block the real job */ }
  }

  return { ok: true, inactive: inactive.length, eligible: eligible.length, sent, failed };
}

// ── Daily blog content refresh ──
// Generates 3 AI-written Instagram/TikTok growth-tip posts per day (rotating
// topics, standing in for "daily trending hashtags" — there is no free/
// reliable live Google Trends API reachable from here). New posts are
// prepended and the list is capped at BLOG_POST_CAP so JSONBin's ~100KB
// per-record limit is never at risk, while still keeping weeks of content
// live long enough for Google to actually index it.
const BLOG_POST_CAP = 60;
// Evenly split across all 5 platforms the panel actually sells — this used
// to be all-Instagram/TikTok (10/10 posts), which is why every blog post
// and Facebook/Telegram broadcast ended up on the same two platforms.
const GROWTH_TOPICS = [
  { platform: 'instagram', topic: 'افزایش فالوور واقعی اینستاگرام با استفاده از ریلز' },
  { platform: 'tiktok', topic: 'چگونه یک ویدیوی تیک‌تاک وایرال شود' },
  { platform: 'telegram', topic: 'راه‌های افزایش ممبر واقعی کانال تلگرام' },
  { platform: 'youtube', topic: 'ترفندهای افزایش ساب‌اسکرایبر واقعی یوتیوب' },
  { platform: 'facebook', topic: 'چگونه لایک و فالوور صفحه فیسبوک را افزایش دهیم' },
  { platform: 'instagram', topic: 'بهترین زمان پست گذاشتن در اینستاگرام برای مخاطب افغان و ایرانی' },
  { platform: 'tiktok', topic: 'انتخاب هشتگ درست برای افزایش فالوور تیک‌تاک' },
  { platform: 'telegram', topic: 'چگونه بازدید پست‌های کانال تلگرام را بالا ببریم' },
  { platform: 'youtube', topic: 'نکات افزایش ویو ویدیوهای یوتیوب' },
  { platform: 'facebook', topic: 'افزایش تعامل و کامنت واقعی روی پست‌های فیسبوک' }
];

function todayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function dayOfYear() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
  return Math.floor((now - start) / 86400000);
}

async function generateAiBlogPost(topic, platform) {
  const resp = await fetchInternal(API_BASE + '/api/ai-chat', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({ mode: 'generate_blog', topic: topic })
  });
  const data = await resp.json();
  if (!data.ok) return null;
  return {
    id: Date.now() + Math.floor(Math.random() * 1000),
    title: data.title,
    slug: slugify(data.title),
    excerpt: data.excerpt,
    content: data.html,
    platform: platform || 'other',
    emoji: data.emoji || '📈',
    published: true,
    source: 'ai',
    createdAt: new Date().toISOString()
  };
}

function slugify(title) {
  return String(title).trim().toLowerCase()
    .replace(/[^؀-ۿa-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
}

async function broadcastNewPost(post, tgCfg) {
  const url = SITE + '/blog.html?post=' + post.slug;

  if (tgCfg.token && tgCfg.channelId) {
    const text = '📝 <b>مقاله جدید</b>'
      + '\n\n' + post.emoji + ' <b>' + post.title + '</b>\n' + (post.excerpt || '')
      + '\n\n🔗 ' + url;
    try {
      await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgCfg.channelId, text: text, parse_mode: 'HTML' })
      });
    } catch (e) { /* best-effort — a broadcast failure must not break the cron */ }
  }

  if (process.env.FB_PAGE_ID && process.env.FB_PAGE_TOKEN) {
    // Title must be the very first thing in the text — Facebook can collapse
    // long posts behind "See More", and a generic "📝 مقاله جدید" label ahead
    // of the real title reads as if that filler text IS the headline. The
    // excerpt is the least essential part, so it moves right before the link.
    const fbText = post.emoji + ' ' + post.title + '\n\n' + (post.excerpt || '') + '\n\n🔗 ' + url;
    try {
      await fetch(`https://graph.facebook.com/v21.0/${process.env.FB_PAGE_ID}/feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Explicit `link` (not just a URL buried in the message text) is what
        // makes Facebook reliably attach a link-preview card with the site's
        // og:image — text-only URL detection is inconsistent.
        body: JSON.stringify({ message: fbText, link: url, access_token: process.env.FB_PAGE_TOKEN })
      });
    } catch (e) { /* best-effort — a broadcast failure must not break the cron */ }
  }
}

async function runDailyContentJob() {
  const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await dbResp.json();

  // This endpoint has no auth and is hit by more than just the daily cron
  // (Vercel retries, uptime pings, manual visits while testing) — without
  // this guard every single hit generated 3 fresh AI blog posts and
  // re-broadcast them to Facebook/Telegram, which is what looked like
  // "a post after every order" since order-sync runs in the same request.
  const today = todayKey();
  if (db.smm_last_daily_content_date === today) {
    return { ok: true, added: 0, reason: 'Already ran today (' + today + ')' };
  }

  const existing = db.smm_blog || [];
  const tgCfg = db.smm_tg_bot || {};

  const doy = dayOfYear();
  const topics = [
    GROWTH_TOPICS[doy % GROWTH_TOPICS.length],
    GROWTH_TOPICS[(doy + 3) % GROWTH_TOPICS.length],
    GROWTH_TOPICS[(doy + 6) % GROWTH_TOPICS.length]
  ]; // three offset picks so consecutive days rarely repeat the same topic

  const newPosts = [];
  for (const t of topics) {
    const post = await generateAiBlogPost(t.topic, t.platform).catch(() => null);
    if (post) newPosts.push(post);
  }

  if (!newPosts.length) {
    return { ok: true, added: 0, reason: 'No posts generated (AI unavailable)' };
  }

  const combined = newPosts.concat(existing).slice(0, BLOG_POST_CAP);

  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({ smm_blog: combined, smm_last_daily_content_date: today, smm_ts: Date.now() })
  });

  for (const p of newPosts) {
    await broadcastNewPost(p, tgCfg);
  }

  return { ok: true, added: newPosts.length, total: combined.length };
}

const AUTOPOST_ADMIN_CHAT_ID = '7993801735';

async function runAutoPostJob(opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  // Reuse the Telegram bot already configured in Admin → Settings → Integrations
  // (same smm_tg_bot record used for blog broadcasts) instead of requiring the
  // token/channel to be duplicated as separate Vercel env vars.
  let tgCfg = {};
  const today = todayKey();
  try {
    const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    const db = await dbResp.json();
    tgCfg = db.smm_tg_bot || {};
    // Same reasoning as runDailyContentJob's guard — this endpoint gets hit
    // more than once a day (retries, manual visits, etc.), and without this
    // check each hit fired off a brand new promo post to Facebook/Telegram.
    // Dry runs never write smm_last_autopost_date, so they must also never
    // be blocked by it — a preview should always be available on demand
    // regardless of whether today's real post went out.
    if (!dryRun && db.smm_last_autopost_date === today) {
      return { ok: true, skipped: true, reason: 'Already ran today (' + today + ')' };
    }
  } catch (e) { /* fall through with empty tgCfg — job still runs, just skips Telegram */ }

  try {
    return await runAutoPostJobInner(tgCfg, today, dryRun);
  } catch (err) {
    if (tgCfg.token) {
      await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgCfg.chatId || AUTOPOST_ADMIN_CHAT_ID, text: '❌ خطا در پست خودکار:\n' + err.message })
      }).catch(() => {});
    }
    throw err;
  }
}

// Single source of truth for the daily platform rotation — template image
// AND content focus AND hashtags all come from the SAME entry, so they can
// never drift apart. Previously the template picked from a 3-length array
// (pickTemplate, dayOfYear % 3) while the content focus picked from an
// unrelated 5-length array (dayOfYear % 5) and hashtags from a 20-length
// pool (dayOfYear*4 % 20) — three different cycle lengths meant the
// template and the text it was captioning agreed only by coincidence (e.g.
// an Instagram template paired with TikTok-focused copy). One entry per
// platform image that exists in /promo (instagram, tiktok, youtube, facebook)
// so the daily rotation cycles through all four, each with its own artwork,
// focus copy and hashtags. Telegram is still where every post is published,
// it just isn't a content FOCUS topic since there's no template art for it.
const AUTOPOST_PLATFORMS = [
  {
    template: 'instagram',
    focus: 'فالوور و لایک واقعی اینستاگرام',
    hashtags: ['#فالوور_اینستاگرام', '#افزایش_فالوور', '#پیج_اینستاگرام', '#تبلیغات_اینستاگرام']
  },
  {
    template: 'tiktok',
    focus: 'لایک و ویو واقعی تیک‌تاک',
    hashtags: ['#تیک_تاک_افغانستان', '#فالوور_تیک_تاک', '#ویو_تیک_تاک', '#رشد_پیج']
  },
  {
    template: 'youtube',
    focus: 'ساب‌اسکرایب و ویو واقعی یوتیوب',
    hashtags: ['#یوتیوب_افغانستان', '#ساب_اسکرایب_یوتیوب', '#افغان_فالوورز', '#سوشال_مدیا_مارکتینگ']
  },
  {
    template: 'facebook',
    focus: 'لایک و فالوور واقعی صفحه فیسبوک',
    hashtags: ['#فیسبوک', '#افزایش_لایک_فیسبوک', '#فالوور_فیسبوک', '#افغان_فالوورز']
  }
];

// Rotating post ANGLE — independent of the platform rotation above (these
// are generic style/structure choices, not platform-specific), so
// consecutive days differ in how the post is written even on a day the
// platform rotation repeats. Previously every day used the exact same
// prompt structure with only ${focus} swapped in, which reads as "the same
// template reworded" even though the topic technically rotated.
const AUTOPOST_ANGLES = [
  'روی فوریت و پیشنهاد زمان‌دار امروز تمرکز کن',
  'با یک سوال جذاب برای مخاطب شروع کن',
  'به یک ادعای اجتماعی اشاره کن (مثلاً تعداد مشتریان راضی یا سفارش‌های موفق)',
  'روی سرعت واقعی تحویل و کیفیت سرویس تمرکز کن',
  'با یک نکته یا ترفند کوچک درباره رشد واقعی در شبکه‌های اجتماعی شروع کن'
];

// Rotating urgency/time-limited appeal — folded naturally into the post
// text, not tacked on as a separate generic line every day.
// Pure urgency/CTA wording only — no "تخفیف"/"پیشنهاد ویژه" or any other
// phrasing implying an active discount or special price, since no such
// mechanism actually exists. High energy, but never a false claim.
const AUTOPOST_URGENCY = [
  'همین امروز شروع کن — چرا صبر کنی؟ 🔥',
  'وقت محدوده — الان اقدام کن ⏰',
  'دیرتر نره، همین حالا سفارش بده ⚡',
  'رشد پیجت رو امروز شروع کن، نه فردا 🎯',
  'فرصت امروز رو از دست نده — همین الان بخر 💥'
];

async function runAutoPostJobInner(tgCfg, today, dryRun) {
  const doy = dayOfYear();
  const platform = AUTOPOST_PLATFORMS[doy % AUTOPOST_PLATFORMS.length];
  const focus = platform.focus;
  const hashtags = platform.hashtags;
  const angle = AUTOPOST_ANGLES[doy % AUTOPOST_ANGLES.length];
  const urgency = AUTOPOST_URGENCY[doy % AUTOPOST_URGENCY.length];

  const promoPrompt = `یک پست تبلیغاتی کوتاه، پرانرژی و با شخصیت به زبان فارسی/دری برای AfghanFollowers (afghanfollowers.online) بنویس — پنل فروش فالوور، لایک و ویو واقعی برای اینستاگرام، تیک‌تاک، یوتیوب، تلگرام و فیسبوک، مخصوصاً برای مخاطب افغان و ایرانی.\n\nامروز تمرکز پست را روی این موضوع بگذار: ${focus}\nزاویه نوشتن امروز: ${angle}\nاین پیام فوریت/پیشنهاد را به‌طور طبیعی داخل متن بگنجان (نه به شکل جمله جدا و بریده): ${urgency}\n\nقوانین:\n- حداکثر ۶ خط\n- لحن دوستانه، پرانرژی و با شخصیت — انگار داری با یک دوست حرف می‌زنی، نه یک آگهی رسمی و خشک\n- با ایموجی‌های مناسب (نه بیش از حد)\n- درباره سرویس دیگری غیر از AfghanFollowers چیزی ننویس\n- در پایان دقیقاً همین هشتگ‌ها را بیار: ${hashtags.join(' ')}\n- بعد از هشتگ‌ها آدرس سایت afghanfollowers.online را بنویس\n- تمام متن باید کاملاً فارسی/دری باشد — هیچ کلمه‌ی انگلیسی، ترکی یا هر زبان دیگری داخل جمله‌ها استفاده نکن؛ تنها استثنا خود کلمه "AfghanFollowers"، آدرس سایت و هشتگ‌های داده‌شده است\n- فقط متن پست را بنویس، هیچ توضیح اضافه نده`;

  const groqResp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`
    },
    body: JSON.stringify(Object.assign({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: promoPrompt }],
      temperature: 0.9,
      max_tokens: GROQ_IS_REASONING ? 2000 : 500
    }, GROQ_IS_REASONING ? { reasoning_effort: 'low' } : {}))
  });
  const groqData = await groqResp.json();
  const postText = groqData?.choices?.[0]?.message?.content?.trim();
  if (!postText) throw new Error('Groq هیچ متنی تولید نکرد: ' + JSON.stringify(groqData));

  // Same platform entry the focus/hashtags above came from — guaranteed to
  // match (see AUTOPOST_PLATFORMS).
  const templateKey = platform.template;

  // Dry run: preview only — no Facebook publish, no real Telegram channel
  // post, no smm_last_autopost_date write (so it can never block or count as
  // today's real run). Only DMs the admin chat, clearly labeled. No
  // approval buttons — there's nothing to approve, this is a plain preview.
  if (dryRun) {
    // Surface exactly what happened with the Telegram send instead of
    // swallowing it — a dry run whose whole point is to verify the admin's
    // re-entered smm_tg_bot config must report whether the token/chatId are
    // present and what Telegram actually answered, not just a blanket ok.
    let telegram;
    const chatUsed = tgCfg.chatId || AUTOPOST_ADMIN_CHAT_ID;
    // Identify which bot the SAVED token belongs to, server-side, so a manual
    // getMe URL's copy-paste errors can't muddy the diagnosis. Returns the
    // bot's username (not the token) — the admin must press Start on exactly
    // this bot for "chat not found" to clear. If botInfo.ok is false the
    // stored token itself is bad and must be re-entered from BotFather.
    let botInfo = null;
    if (tgCfg.token) {
      try {
        const meResp = await fetch(`https://api.telegram.org/bot${tgCfg.token}/getMe`);
        const me = await meResp.json();
        botInfo = me && me.ok
          ? { ok: true, username: me.result && me.result.username, name: me.result && me.result.first_name }
          : { ok: false, telegramError: me };
      } catch (e) { botInfo = { ok: false, error: e.message }; }
    }
    if (!tgCfg.token) {
      telegram = { sent: false, reason: 'smm_tg_bot.token is empty — re-enter Bot Token in Admin → Settings → Integrations' };
    } else {
      try {
        // Send the real promo image as the preview so the admin sees exactly
        // what would be published (the caption carries the DRY RUN banner + text).
        const tgResp = await tgSendPhoto(
          tgCfg.token, chatUsed, promoImageUrl(templateKey),
          `🧪 DRY RUN — پیش‌نمایش پست خودکار (${focus})\n`
            + `هیچ‌چیز منتشر نشد (نه فیسبوک، نه کانال تلگرام).\n\n`
            + `متن پست:\n${postText}`
        );
        telegram = tgResp && tgResp.ok
          ? { sent: true, chatId: chatUsed, image: promoImageUrl(templateKey) }
          : { sent: false, chatId: chatUsed, telegramError: tgResp };
      } catch (e) {
        telegram = { sent: false, chatId: chatUsed, error: e.message };
      }
    }
    return {
      ok: true, dryRun: true, focus, template: templateKey, post: postText,
      image: promoImageUrl(templateKey),
      tgConfig: { hasToken: !!tgCfg.token, hasChatId: !!tgCfg.chatId, usingFallbackChat: !tgCfg.chatId },
      bot: botInfo,
      telegram
    };
  }

  // Real run: publish directly — no approval gate. A rare AI glitch (stray
  // non-Farsi characters, foreign-language mixing, an off-topic tangent) now
  // reaches Facebook and the real Telegram channel unreviewed — the text goes
  // out exactly as Groq wrote it. logSystemError below is a monitoring/audit
  // trail, not a safety gate — it only records what already happened.
  const results = { facebook: null, telegram: null };
  const promoImg = promoImageUrl(templateKey);

  if (process.env.FB_PAGE_ID && process.env.FB_PAGE_TOKEN) {
    const fbData = await fbPostPhoto(process.env.FB_PAGE_ID, process.env.FB_PAGE_TOKEN, promoImg, postText);
    const fbId = fbData.post_id || fbData.id;
    results.facebook = fbId ? '✅ موفق: ' + fbId : '❌ خطا: ' + JSON.stringify(fbData.error || fbData);
  } else {
    results.facebook = '⏭ تنظیم نشده';
  }

  const tgChannel = tgCfg.channelId || tgCfg.chatId;
  if (tgCfg.token && tgChannel) {
    const tgData = await tgSendPhoto(tgCfg.token, tgChannel, promoImg, postText);
    results.telegram = tgData.ok ? '✅ موفق' : '❌ خطا: ' + JSON.stringify(tgData);
    // A missing image (e.g. the templates haven't been uploaded to the bucket
    // yet) must never mean a missing post — fall back to publishing the text.
    if (!tgData.ok) {
      const tgText = await tgSendMessage(tgCfg.token, tgChannel, postText);
      if (tgText.ok) results.telegram = '✅ موفق (متن — ارسال عکس ناموفق بود)';
    }
  } else {
    results.telegram = '⏭ تنظیم نشده (بخش Telegram در Settings → Integrations پنل ادمین را کامل کنید)';
  }

  // Monitoring: surfaces in the admin panel's System Alerts page
  // (smm_error_log, same mechanism dispatchOneOrder and the email jobs
  // already use) regardless of outcome, so today's run can be audited
  // without digging through Telegram history. Best-effort, never throws.
  const failed = /❌/.test(results.facebook) || /❌/.test(results.telegram);
  await logSystemError(
    'autopost',
    failed ? 'Auto-post run had a failure' : 'Auto-post run completed',
    { focus, template: templateKey, results, postText }
  );

  // Notification only — informational, no buttons, nothing to act on.
  if (tgCfg.token) {
    await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: tgCfg.chatId || AUTOPOST_ADMIN_CHAT_ID,
        text: `📢 گزارش پست خودکار (${focus})\n\n`
          + `فیسبوک: ${results.facebook}\n`
          + `تلگرام: ${results.telegram}\n\n`
          + `متن پست:\n${postText}`
      })
    }).catch(() => {});
  }

  if (today) {
    await fetchInternal(API_BASE + '/api/db', {
      method: 'POST',
      headers: dbHeaders(),
      body: JSON.stringify({ smm_last_autopost_date: today, smm_ts: Date.now() })
    }).catch(() => {});
  }

  return { ok: true, focus, template: templateKey, results };
}

// ── Daily Telegram stats report ──
// Sends a brief panel-performance summary to the admin's Telegram chat every
// day at 3 AM UTC alongside the order-sync and auto-post jobs. Deduped by
// smm_last_daily_report_date so a retry/manual hit the same day is a no-op.
async function runDailyStatsReportJob(opts) {
  opts = opts || {};
  let tgCfg = {};
  const today = todayKey();
  let db = {};
  try {
    const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    db = await dbResp.json();
    tgCfg = db.smm_tg_bot || {};
  } catch (e) {
    return { ok: false, error: 'DB fetch failed: ' + e.message };
  }

  // The daily report is an admin-only summary, so it prefers the dedicated
  // admin bot (env ADMIN_BOT_* or panel smm_tg_bot.adminToken); the main
  // customer bot (smm_tg_bot) is only the fallback. Skip only when NEITHER
  // destination exists.
  const adminBot = await resolveAdminBot();
  const adminBotReady = !!(adminBot.token && adminBot.chatId);
  if (!adminBotReady && (!tgCfg.token || !tgCfg.chatId)) {
    return { ok: true, skipped: true, reason: 'No Telegram destination (admin bot not set, and smm_tg_bot missing)' };
  }

  if (!opts.force && db.smm_last_daily_report_date === today) {
    return { ok: true, skipped: true, reason: 'Already sent today (' + today + ')' };
  }

  const orders = db.smm_orders || [];
  const users = db.smm_users || [];

  // Today's data — compare ISO date prefix (YYYY-MM-DD in UTC)
  const todayOrders = orders.filter(o => o.date && String(o.date).slice(0, 10) === today);
  const todayRevenue = todayOrders.reduce((sum, o) => sum + (parseFloat(o.cost) || 0), 0);
  const todayUsers = users.filter(u => u.joined && String(u.joined).slice(0, 10) === today);

  const pendingOrders = orders.filter(o => {
    const s = (o.status || '').toLowerCase();
    return s === 'pending' || s === 'processing' || s === 'in_progress';
  });
  const completedToday = todayOrders.filter(o => {
    const s = (o.status || '').toLowerCase();
    return s === 'completed' || s === 'partial';
  });

  const totalUsers = users.length;
  const totalOrders = orders.length;
  const totalRevenue = orders.reduce((sum, o) => sum + (parseFloat(o.cost) || 0), 0);

  const msg = '📊 <b>گزارش روزانه — ' + today + '</b>\n\n'
    + '👥 کاربران جدید: <b>' + todayUsers.length + '</b>\n'
    + '📦 سفارش‌های جدید: <b>' + todayOrders.length + '</b>\n'
    + '💰 درآمد امروز: <b>$' + todayRevenue.toFixed(2) + '</b>\n'
    + '✅ تکمیل‌شده امروز: <b>' + completedToday.length + '</b>\n'
    + '🔄 در انتظار/درحال انجام: <b>' + pendingOrders.length + '</b>\n\n'
    + '📈 <b>کل آمار پنل</b>\n'
    + '👤 کل کاربران: ' + totalUsers + '\n'
    + '📋 کل سفارش‌ها: ' + totalOrders + '\n'
    + '💵 کل درآمد: $' + totalRevenue.toFixed(2);

  // Send to the admin bot first; only fall back to the main bot if the admin
  // bot isn't configured (or its send fails).
  let sentVia = null, sendErr = null;
  if (adminBotReady) {
    const adminResp = await notifyAdminBot(msg);
    if (adminResp && adminResp.ok) sentVia = 'admin-bot';
    else sendErr = 'admin bot: ' + JSON.stringify(adminResp);
  }
  if (!sentVia && tgCfg.token && tgCfg.chatId) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgCfg.chatId, text: msg, parse_mode: 'HTML' })
      });
      const data = await r.json();
      if (data.ok) sentVia = 'main-bot';
      else sendErr = (sendErr ? sendErr + ' | ' : '') + 'main bot: ' + JSON.stringify(data);
    } catch (e) {
      sendErr = (sendErr ? sendErr + ' | ' : '') + 'main bot: ' + e.message;
    }
  }
  if (!sentVia) return { ok: false, error: 'Telegram send failed — ' + sendErr };

  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({ smm_last_daily_report_date: today, smm_ts: Date.now() })
  }).catch(() => {});

  return { ok: true, sentVia, todayOrders: todayOrders.length, todayRevenue, todayUsers: todayUsers.length };
}

// Daily "balance report" — lists every user who currently holds a positive
// wallet balance, sorted highest-first, with the grand total. Requested so
// the admin has a once-a-day snapshot of outstanding customer credit on their
// own Telegram channel, separate from the stats report above. Routed to the
// dedicated admin bot first (env ADMIN_BOT_* or panel smm_tg_bot.adminToken),
// falling back to the main customer bot only if the admin bot isn't set.
// Deduped by smm_last_balance_report_date so retries / manual hits the same
// day are no-ops (pass opts.force to bypass, used by the ?job=balance-report
// manual trigger). Telegram caps a message at 4096 chars, so the per-user
// list is capped at BALANCE_REPORT_MAX rows (the total still reflects everyone).
const BALANCE_REPORT_MAX = 50;
async function runBalanceReportJob(opts) {
  opts = opts || {};
  const today = todayKey();
  let db = {};
  try {
    const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
    db = await dbResp.json();
  } catch (e) {
    return { ok: false, error: 'DB fetch failed: ' + e.message };
  }

  const tgCfg = db.smm_tg_bot || {};
  const adminBot = await resolveAdminBot();
  const adminBotReady = !!(adminBot.token && adminBot.chatId);
  if (!adminBotReady && (!tgCfg.token || !tgCfg.chatId)) {
    return { ok: true, skipped: true, reason: 'No Telegram destination (admin bot not set, and smm_tg_bot missing)' };
  }

  if (!opts.force && db.smm_last_balance_report_date === today) {
    return { ok: true, skipped: true, reason: 'Already sent today (' + today + ')' };
  }

  const users = db.smm_users || [];
  const withBalance = users
    .map(u => ({ u, bal: parseFloat(u.balance) || 0 }))
    .filter(x => x.bal > 0)
    .sort((a, b) => b.bal - a.bal);
  const totalBalance = withBalance.reduce((s, x) => s + x.bal, 0);

  let msg;
  if (!withBalance.length) {
    msg = '💰 <b>گزارش موجودی کاربران — ' + today + '</b>\n\nهیچ کاربری موجودی مثبت ندارد.';
  } else {
    const rows = withBalance.slice(0, BALANCE_REPORT_MAX).map((x, i) => {
      const name = x.u.fname || x.u.email || ('#' + x.u.id);
      // escape the few HTML-significant chars so a name/email can't break parse_mode=HTML
      const safe = String(name).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return (i + 1) + '. ' + safe + ' — <b>$' + x.bal.toFixed(2) + '</b>';
    }).join('\n');
    const extra = withBalance.length > BALANCE_REPORT_MAX
      ? '\n… و ' + (withBalance.length - BALANCE_REPORT_MAX) + ' کاربر دیگر'
      : '';
    msg = '💰 <b>گزارش موجودی کاربران — ' + today + '</b>\n\n'
      + '👥 کاربران دارای موجودی: <b>' + withBalance.length + '</b>\n'
      + '💵 مجموع موجودی: <b>$' + totalBalance.toFixed(2) + '</b>\n\n'
      + rows + extra;
  }

  let sentVia = null, sendErr = null;
  if (adminBotReady) {
    const adminResp = await notifyAdminBot(msg);
    if (adminResp && adminResp.ok) sentVia = 'admin-bot';
    else sendErr = 'admin bot: ' + JSON.stringify(adminResp);
  }
  if (!sentVia && tgCfg.token && tgCfg.chatId) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgCfg.chatId, text: msg, parse_mode: 'HTML' })
      });
      const data = await r.json();
      if (data.ok) sentVia = 'main-bot';
      else sendErr = (sendErr ? sendErr + ' | ' : '') + 'main bot: ' + JSON.stringify(data);
    } catch (e) {
      sendErr = (sendErr ? sendErr + ' | ' : '') + 'main bot: ' + e.message;
    }
  }
  if (!sentVia) return { ok: false, error: 'Telegram send failed — ' + sendErr };

  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({ smm_last_balance_report_date: today, smm_ts: Date.now() })
  }).catch(() => {});

  return { ok: true, sentVia, usersWithBalance: withBalance.length, totalBalance: Number(totalBalance.toFixed(2)) };
}

// ── Daily bulk email campaign ──
// The admin panel's Bulk Campaign tab used to be entirely client-side: the
// admin had to keep their browser tab open and manually click "Send" every
// single day, re-uploading the same CSV each time since the list only ever
// lived in that page's memory. Requested explicitly: make it run on its own
// every day, sending up to the configured daily limit, with a fresh
// AI-generated message instead of the same static text every time.
//
// Reuses the branded-template wrapping admin.html's generateEmailAI() does
// client-side (see wrapEmailTemplate() there) — duplicated here in minimal
// form since this runs server-side with no access to that JS.
function wrapBulkEmailHtml(innerHtml, siteName) {
  return '<div dir="rtl" style="font-family:Tahoma,\'Segoe UI\',Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#f8f9fa;text-align:right">'
    + '<div style="background:linear-gradient(135deg,#7c5cfc,#00d2a0);padding:18px 20px;border-radius:12px 12px 0 0;text-align:center">'
    + '<span style="color:#fff;font-size:22px;font-weight:800">🌟 ' + siteName + '</span></div>'
    + '<div style="background:#fff;padding:28px;border-radius:0 0 12px 12px;box-shadow:0 4px 20px rgba(0,0,0,.08);line-height:1.9">'
    + innerHtml
    + '<div style="text-align:center;margin:20px 0 0">'
    + '<a href="{{panel_link}}" style="background:linear-gradient(135deg,#7c5cfc,#5b21b6);color:#fff;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;display:inline-block">🚀 ورود به پنل</a>'
    + '</div>'
    + '<p style="font-size:12px;color:#aaa;text-align:center;border-top:1px solid #eee;padding-top:14px;margin:20px 0 0">© ' + siteName + ' · تمامی حقوق محفوظ است</p>'
    + '</div></div>';
}

const BULK_EMAIL_TOPICS = [
  'دعوت به استفاده از سرویس‌های افزایش فالوور و لایک اینستاگرام',
  'معرفی سرویس‌های تیک‌تاک (فالوور، لایک، ویو)',
  'یادآوری برنامه لایک رایگان و نحوه دریافت آن',
  'معرفی سرویس‌های افزایش ممبر و بازدید تلگرام',
  'معرفی سرویس‌های یوتیوب (ساب‌اسکرایب و ویو)',
  'یادآوری تحویل سریع و پشتیبانی ۲۴ ساعته'
];

async function runBulkEmailCampaignJob() {
  const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await dbResp.json();
  const listData = db.smm_bulk_campaign_list || {};
  const cfg = db.smm_email_auto_cfg || {};
  const today = todayKey();
  // Fall back to the RESEND_FROM_EMAIL env sender when the panel's From Email
  // isn't set (e.g. after the datastore migration wiped smm_email_auto_cfg),
  // but only if it's a real configured value, not the resend.dev placeholder.
  if (!cfg.from && RESEND_FROM_EMAIL && RESEND_FROM_EMAIL !== 'onboarding@resend.dev') {
    cfg.from = RESEND_FROM_EMAIL;
  }
  // No early "list required" guard any more: the recipient pool below unions
  // the uploaded list (if any) with every panel user, so the campaign still
  // runs for registered customers even when no CSV was ever uploaded (the
  // normal state right after the datastore migration). We skip only if the
  // final pool turns out empty (checked right after it is built).

  // Same guard pattern as the other daily jobs in this file — this endpoint
  // gets hit more than once a day (retries, manual /api/sync-orders visits),
  // so without this a second hit the same day would send a whole extra
  // batch to the next 200 people instead of waiting for tomorrow.
  if (db.smm_last_bulk_campaign_date === today) {
    return { ok: true, skipped: true, reason: 'Already ran today (' + today + ')' };
  }
  if (!RESEND_API_KEY) {
    return { ok: false, error: 'RESEND_API_KEY missing in Vercel env vars' };
  }
  if (!cfg.from) {
    return { ok: false, error: 'From Email not configured in Admin -> Email Automation' };
  }

  let sentLog = db.smm_bulk_campaign_sent || {};
  const statuses = listData.statuses || {};

  // Recipient pool = the uploaded bulk list (only its enabled statuses) UNIONED
  // with every panel user's email, deduped by lowercased address — so the
  // campaign always covers registered customers too (including anyone who
  // signs up later) without re-uploading a list.
  const poolMap = {};
  (listData.all || []).forEach(function (r) {
    if (!r || !r.email || !statuses[r.status]) return;
    const e = String(r.email).trim().toLowerCase();
    if (e.indexOf('@') < 0 || poolMap[e]) return;
    poolMap[e] = { email: e, name: r.name || '' };
  });
  (db.smm_users || []).forEach(function (u) {
    if (!u || !u.email || u.status === 'suspended') return;
    const e = String(u.email).trim().toLowerCase();
    if (e.indexOf('@') < 0 || poolMap[e]) return;
    poolMap[e] = { email: e, name: u.fname || u.name || '' };
  });
  const pool = Object.keys(poolMap).map(function (k) { return poolMap[k]; });
  if (!pool.length) {
    return { ok: true, skipped: true, reason: 'No recipients — empty uploaded list and no eligible panel users' };
  }

  // Weekly no-repeat pacing: a recipient is due only if they were NOT emailed
  // in the last 7 days (sentLog holds each address's last-send ISO timestamp),
  // and each day we send at most ceil(total / 7) of them — so the whole pool
  // is covered once across a week with nobody emailed twice within it. Sending
  // updates the timestamp, so each address naturally becomes due again exactly
  // a week later; there is no cycle to reset. A smaller explicit dailyLimit
  // still caps the daily volume (e.g. to respect a Resend tier limit).
  const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const eligible = pool.filter(function (r) {
    const prev = sentLog[r.email];
    if (!prev) return true;
    const last = Date.parse(prev);
    return isNaN(last) || (nowMs - last) >= COOLDOWN_MS;
  });
  if (!eligible.length) {
    return { ok: true, sent: 0, reason: 'Everyone in the pool was emailed within the last 7 days — nothing due today', poolSize: pool.length };
  }
  let limit = Math.max(1, Math.ceil(pool.length / 7));
  if (cfg.dailyLimit > 0 && cfg.dailyLimit < limit) limit = cfg.dailyLimit;
  const batch = eligible.slice(0, limit);
  const siteName = cfg.fromName || 'Afghan Followers';

  // One fresh AI-written message per day, personalized per recipient below
  // — regenerating per-recipient would be slow and mostly redundant.
  const topic = BULK_EMAIL_TOPICS[dayOfYear() % BULK_EMAIL_TOPICS.length];
  let subject = null, innerHtml = null;
  try {
    const aiResp = await fetchInternal(API_BASE + '/api/ai-chat', {
      method: 'POST',
      headers: dbHeaders(),
      body: JSON.stringify({ mode: 'generate_email', topic, lang: 'fa' })
    });
    const aiData = await aiResp.json();
    if (aiData.ok) { subject = aiData.subject; innerHtml = aiData.html; }
  } catch (e) { /* falls through to the saved static template below */ }
  if (!subject || !innerHtml) {
    subject = cfg.subject || ('🌟 به‌روزرسانی امروز از ' + siteName);
    innerHtml = '<p>سرویس‌های ما را همین امروز بررسی کنید!</p>';
  }
  const fullHtml = wrapBulkEmailHtml(innerHtml, siteName);
  const panelLink = SITE + '/smm-panel.html';

  // Best-effort daily preview copy — lets the admin see exactly what this
  // job is actually sending each day (the AI-generated content varies by
  // day, so there was previously no way to know without waiting for a
  // customer to forward one) without needing to be one of the real
  // recipients. Uses the same content real recipients get (with the
  // {{name}}/{{email}} placeholders filled generically, not left raw) but
  // must never block or fail the real batch below if it errors.
  // Admin copy: use dailyPreviewEmail if set, otherwise fall back to cfg.from
  // so the admin always receives a copy of what went out today.
  const previewTarget = cfg.dailyPreviewEmail || cfg.from;
  if (previewTarget) {
    try {
      const previewHtml = fullHtml
        .replace(/\{\{name\}\}/g, 'دوست عزیز')
        .replace(/\{\{email\}\}/g, previewTarget)
        .replace(/\{\{site_name\}\}/g, siteName)
        .replace(/\{\{panel_link\}\}/g, panelLink);
      const previewPayload = {
        from: cfg.fromName ? cfg.fromName + ' <' + cfg.from + '>' : cfg.from,
        to: [previewTarget],
        subject: '[Preview] ' + subject + ' (' + batch.length + ' recipient(s) today)',
        html: previewHtml
      };
      if (cfg.replyTo) previewPayload.reply_to = cfg.replyTo;
      await sendViaResend(previewPayload);
    } catch (e) { /* best-effort — must not block the real send below */ }
  }

  // Build all personalized payloads first, then send in chunks via the Resend
  // batch endpoint (/emails/batch, up to 100 per call) so 200 emails cost 2
  // HTTP calls instead of 200 sequential ones — prevents Vercel's 60s timeout
  // from killing the job before smm_last_bulk_campaign_date ever gets saved.
  const fromField = cfg.fromName ? cfg.fromName + ' <' + cfg.from + '>' : cfg.from;
  const ts = new Date().toISOString();
  const payloads = batch.map(r => {
    const p = {
      from: fromField,
      to: [r.email],
      subject: subject.replace(/\{\{name\}\}/g, r.name || 'دوست عزیز'),
      html: fullHtml
        .replace(/\{\{name\}\}/g, r.name || 'دوست عزیز')
        .replace(/\{\{email\}\}/g, r.email)
        .replace(/\{\{site_name\}\}/g, siteName)
        .replace(/\{\{panel_link\}\}/g, panelLink)
    };
    if (cfg.replyTo) p.reply_to = cfg.replyTo;
    return p;
  });

  let sent = 0, failed = 0;
  const CHUNK = 100; // Resend batch limit
  for (let i = 0; i < payloads.length; i += CHUNK) {
    const chunk = payloads.slice(i, i + CHUNK);
    try {
      const resp = await fetch('https://api.resend.com/emails/batch', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk)
      });
      const data = await resp.json();
      // Resend batch returns { data: [{ id }, ...] } — one entry per email
      const results = (data && Array.isArray(data.data)) ? data.data : [];
      chunk.forEach((p, idx) => {
        const r = batch[i + idx];
        if (results[idx] && results[idx].id) { sentLog[r.email] = ts; sent++; }
        else failed++;
      });
    } catch (e) {
      // Count the whole chunk as failed but don't abort — the DB write below
      // still saves whatever was tracked before this chunk errored.
      failed += chunk.length;
    }
  }

  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({ smm_bulk_campaign_sent: sentLog, smm_last_bulk_campaign_date: today, smm_ts: Date.now() })
  });

  // Daily campaign report to the admin bot (@takrun_bot). Best-effort — a
  // report failure must never affect the campaign's own result.
  try {
    await notifyAdminBot(
      '📧 <b>گزارش کمپین ایمیل روزانه</b> — ' + today + '\n\n'
      + '✅ ارسال موفق: <b>' + sent + '</b>\n'
      + (failed ? '❌ ناموفق: <b>' + failed + '</b>\n' : '')
      + '📤 ارسال امروز: <b>' + batch.length + '</b> (سقف روزانه: ' + limit + ')\n'
      + '⏳ باقی‌مانده‌ی امروز: <b>' + (eligible.length - batch.length) + '</b>\n\n'
      + '👥 کل لیست (پنل + آپلود): <b>' + pool.length + '</b>\n'
      + '📬 امروز موعددار (قانون ۷ روزه): <b>' + eligible.length + '</b>\n\n'
      + '📝 موضوع: ' + (subject || '—')
    );
  } catch (e) { /* best-effort */ }

  return { ok: true, sent, failed, poolSize: pool.length, dueToday: eligible.length, dailySend: limit, remainingDue: eligible.length - batch.length, topic, subject };
}

// ── PROVIDER INTEL JOB ──────────────────────────────────────────────────────
// Runs daily (piggybacked on the existing cron) and also available on-demand
// via ?job=provider-scan. Fetches the service list from every stored provider
// plus a preset list of public wholesale panels (many return their service
// catalogue without a key), compares IDs against the first stored provider
// to detect upstream relationships, then saves results to smm_provider_intel
// in the DB. If a ≥40% upstream match is found, sends an admin Telegram alert.
const PI_PRESET_PANELS = [
  { name: 'Peakerr',          url: 'https://peakerr.com/api/v2' },
  { name: 'JustAnotherPanel', url: 'https://justanotherpanel.com/api/v2' },
  { name: 'SmmStone',         url: 'https://smmstone.com/api/v2' },
  { name: 'SmmFollows',       url: 'https://smmfollows.com/api/v2' },
  { name: 'VipProSMM',        url: 'https://vipprosmm.com/api/v2' },
  { name: 'SMMKings',         url: 'https://smmkings.com/api/v2' },
  { name: 'Likes.io',         url: 'https://likes.io/api/v2' },
  { name: 'Panel.cheap',      url: 'https://panel.cheap/api/v2' },
  { name: 'SMMXNX',           url: 'https://smmxnx.com/api/v2' },
  { name: 'Smm-Heaven',       url: 'https://smm-heaven.net/api/v2' },
  { name: 'Boostlikes',       url: 'https://boostlikes.com/api/v2' },
  { name: 'TopFollows',       url: 'https://topfollows.com/api/v2' },
  { name: 'SMMBuzz',          url: 'https://smmbuzz.net/api/v2' },
  { name: 'CheapestSMM',      url: 'https://cheapestsmm.com/api/v2' },
  { name: 'GrowthSMM',        url: 'https://growthsmm.io/api/v2' },
  { name: 'SocialPanel',      url: 'https://socialpanel.com/api/v2' },
  { name: 'FameBlast',        url: 'https://fameblast.com/api/v2' },
  { name: 'SMMRaja',          url: 'https://smmraja.com/api/v2' },
  { name: 'BulkFollows',      url: 'https://bulkfollows.com/api/v2' },
  { name: 'InstantSMM',       url: 'https://instantsmmpanel.com/api/v2' }
];

async function fetchProviderServices(url, key) {
  const t0 = Date.now();
  try {
    const body = new URLSearchParams({ key: key || '', action: 'services' });
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined
    });
    if (!r.ok) return { services: null, ms: Date.now() - t0, err: 'HTTP ' + r.status };
    const data = await r.json();
    if (Array.isArray(data) && data.length > 0) return { services: data, ms: Date.now() - t0, err: null };
    if (data && data.error) return { services: null, ms: Date.now() - t0, err: String(data.error) };
    return { services: null, ms: Date.now() - t0, err: 'empty' };
  } catch (e) {
    return { services: null, ms: Date.now() - t0, err: e.message || 'error' };
  }
}

async function runProviderPriceSync(mode, requestedProvider = null) {
  const callDb = async (body) => {
    const response = await fetchInternal(API_BASE + '/api/db', {
      method: 'POST', headers: dbHeaders(), body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error('Service catalog operation failed');
    return result;
  };

  if (mode === 'automatic') {
    const config = await callDb({ action: 'provider_price_status' });
    if (!config.automatic || !config.available) return { ok: true, skipped: true };
  }

  const startedAt = Date.now();
  const response = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await response.json();
  if (!response.ok || db.error || db.diag || !Array.isArray(db.smm_svc)) {
    throw new Error('Could not read the service catalog');
  }
  const imported = new Map();
  for (const row of db.smm_svc) {
    if (!Array.isArray(row) || !row[5] || !row[1]) continue;
    const providerId = String(row[5]);
    if (requestedProvider !== null && providerId !== requestedProvider) continue;
    if (!imported.has(providerId)) imported.set(providerId, new Set());
    imported.get(providerId).add(String(row[1]));
  }
  const providers = db.smm_providers || [];
  if (requestedProvider !== null && !resolveOrderProvider(providers, requestedProvider)) {
    return { ok:false, skipped:true, error:'Provider is not saved on the server' };
  }
  if (requestedProvider !== null && !imported.has(requestedProvider)) {
    return { ok:false, skipped:true, error:'No imported services for this provider' };
  }
  const observations = [];
  const failed = [];
  let feed;
  if (mode === 'automatic') {
    const provider = providers.find(p => p?.url === RELIABLE_SMM_URL || p?.url === RELIABLE_SMM_URL + '/');
    if (!provider?.id || !provider.key) {
      return { ok:false, error:'ReliableSMM URL and API key must be saved on the server' };
    }
    const { services } = await fetchProviderServices(RELIABLE_SMM_URL, provider.key);
    const normalized = (services || []).map(normalizeProviderService).filter(Boolean);
    if (!normalized.length) return { ok:false, error:'ReliableSMM did not return valid services' };
    const configuredMargin = Number(provider.margin ?? 20);
    const markup = Number.isFinite(configuredMargin) && configuredMargin > -100 ? configuredMargin : 20;
    feed = { id: provider.id, name: 'ReliableSMM', markup, services: normalized };
    const serviceIds = imported.get(String(provider.id));
    for (const [serviceId, , , rate] of normalized) {
      if (serviceIds?.has(serviceId)) observations.push([String(provider.id), serviceId, rate, markup]);
    }
  } else await Promise.all([...imported].map(async ([providerId, serviceIds]) => {
    const provider = resolveOrderProvider(providers, providerId);
    const name = String(provider?.name || providerId).slice(0, 100);
    if (!provider?.url || !provider.key) {
      failed.push(name + ': API key or URL is not configured');
      return;
    }
    const { services } = await fetchProviderServices(provider.url, provider.key);
    if (!services) {
      failed.push(name + ': provider did not return a service catalog');
      return;
    }
    const configuredMargin = Number(provider.margin ?? 20);
    const markup = Number.isFinite(configuredMargin) ? configuredMargin : 20;
    let matched = 0;
    for (const service of services) {
      const serviceId = String(service?.service ?? service?.id ?? '');
      const rate = positiveRate(service?.rate);
      if (!serviceIds.has(serviceId) || !rate) continue;
      observations.push([providerId, serviceId, rate, markup]);
      matched++;
    }
    if (!matched) failed.push(name + ': no matching service IDs with valid rates');
  }));
  return callDb({ action: 'provider_price_apply', mode, startedAt, observations, failed, feed, providerId: feed?.id ?? requestedProvider });
}

function medianPrice(services, filterByIds) {
  const prices = [];
  (filterByIds ? services.filter(s => filterByIds.has(String(s.service || s.id || ''))) : services)
    .forEach(s => {
      const r = parseFloat(s.rate || 0);
      if (r > 0 && r <= 500) prices.push(r);
    });
  if (!prices.length) return null;
  prices.sort((a, b) => a - b);
  return prices.length % 2 === 0
    ? (prices[prices.length / 2 - 1] + prices[prices.length / 2]) / 2
    : prices[Math.floor(prices.length / 2)];
}

async function runProviderIntelJob(opts) {
  opts = opts || {};
  const today = todayKey();

  const dbResp = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  const db = await dbResp.json();
  const storedProviders = db.smm_providers || [];
  const tgCfg = db.smm_tg_bot || {};

  if (!opts.force && db.smm_last_provider_intel_date === today) {
    return { ok: true, skipped: true, reason: 'Already ran today (' + today + ')' };
  }

  if (!storedProviders.length) {
    return { ok: true, skipped: true, reason: 'No providers stored in Settings → Providers' };
  }

  // Use the first stored provider as the source for upstream comparison
  const srcProv = storedProviders[0];

  // Build target list: other stored providers + preset panels (deduped by URL)
  const targets = [];
  const seenUrls = new Set([srcProv.url.replace(/\/$/, '').toLowerCase()]);
  storedProviders.slice(1).forEach(p => {
    const norm = p.url.replace(/\/$/, '').toLowerCase();
    if (!seenUrls.has(norm)) { seenUrls.add(norm); targets.push({ name: p.name, url: p.url, key: p.key || '' }); }
  });
  PI_PRESET_PANELS.forEach(bp => {
    const norm = bp.url.replace(/\/$/, '').toLowerCase();
    if (!seenUrls.has(norm)) { seenUrls.add(norm); targets.push({ name: bp.name, url: bp.url, key: '' }); }
  });

  // Fetch source services first
  const srcFetch = await fetchProviderServices(srcProv.url, srcProv.key);
  if (!srcFetch.services) {
    return { ok: false, error: 'Source provider (' + srcProv.name + ') failed: ' + srcFetch.err };
  }
  const srcIds = new Set(srcFetch.services.map(s => String(s.service || s.id || '')).filter(Boolean));

  // Fetch all targets in parallel
  const fetches = await Promise.all(targets.map(t => fetchProviderServices(t.url, t.key)));

  const results = targets.map((t, i) => {
    const f = fetches[i];
    if (!f.services) return { name: t.name, url: t.url, count: 0, ms: f.ms, upstreamPct: null, matchCount: 0, medianPrice: null, err: f.err };
    const cmpIds = new Set(f.services.map(s => String(s.service || s.id || '')).filter(Boolean));
    let matchCount = 0; srcIds.forEach(id => { if (cmpIds.has(id)) matchCount++; });
    const upstreamPct = srcIds.size > 0 ? Math.round(matchCount / srcIds.size * 100) : null;
    const price = medianPrice(f.services, srcIds.size > 0 ? srcIds : null);
    return { name: t.name, url: t.url, count: f.services.length, ms: f.ms, upstreamPct, matchCount, medianPrice: price, err: null };
  });

  // Sort: upstream % desc, then count desc
  results.sort((a, b) => (b.upstreamPct || 0) - (a.upstreamPct || 0) || b.count - a.count);

  const topUpstream = results.find(r => r.upstreamPct !== null && r.upstreamPct >= 40) || null;

  // Save results to DB
  await fetchInternal(API_BASE + '/api/db', {
    method: 'POST',
    headers: dbHeaders(),
    body: JSON.stringify({
      smm_provider_intel: {
        scannedAt: new Date().toISOString(),
        srcName: srcProv.name,
        srcCount: srcFetch.services.length,
        results,
        topUpstream: topUpstream ? { name: topUpstream.name, url: topUpstream.url, pct: topUpstream.upstreamPct } : null
      },
      smm_last_provider_intel_date: today,
      smm_ts: Date.now()
    })
  });

  // Telegram alert if upstream discovered
  if (topUpstream && tgCfg.token && tgCfg.chatId) {
    const msg = '🔍 <b>Upstream Provider پیدا شد!</b>\n\n'
      + '📡 منبع: <b>' + srcProv.name + '</b> (' + srcFetch.services.length + ' سرویس)\n'
      + '🔗 Upstream: <b>' + topUpstream.name + '</b>\n'
      + '📊 تطابق: <b>' + topUpstream.upstreamPct + '%</b> ('
      + topUpstream.matchCount + ' سرویس مشترک)\n'
      + '🌐 URL: ' + topUpstream.url + '\n\n'
      + '➡️ برای جزئیات کامل به Provider Intel در ادمین پنل مراجعه کن';
    await fetch(`https://api.telegram.org/bot${tgCfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: tgCfg.chatId, text: msg, parse_mode: 'HTML' })
    }).catch(() => {});
  }

  return {
    ok: true,
    srcProvider: srcProv.name,
    srcServices: srcFetch.services.length,
    scanned: results.length,
    responded: results.filter(r => r.count > 0).length,
    topUpstream: topUpstream ? { name: topUpstream.name, pct: topUpstream.upstreamPct } : null
  };
}
// redeploy: force Vercel to serve latest main (Groq model = GROQ_MODEL || openai/gpt-oss-120b)



