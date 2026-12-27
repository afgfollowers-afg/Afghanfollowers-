const { randomUUID } = require('node:crypto');
const { priceUpdates, syncReliableCatalog } = require('./_provider-prices');
// Vercel Serverless Function — Real persistent cross-device sync via JSONBin.io
// Uses TWO bins (JSONBin free plan caps each record at 100KB):
//  - Main bin (JSONBIN_BIN_ID): smm_users, smm_orders, smm_tickets
//  - Services bin (JSONBIN_SVC_BIN_ID): smm_svc, GZIP-COMPRESSED to fit the size limit
//
// Env vars needed: JSONBIN_BIN_ID, JSONBIN_SVC_BIN_ID, JSONBIN_API_KEY

const { publicTicket } = require('../ticket-order-context');
const { createOrderSupport } = require('./_order-support');
const { kvClaim: claimSupportRequest, kvRelease: releaseSupportRequest } = require('./_kv');
const zlib = require('zlib');
const { appendSystemAlert } = require('./_alert-dedupe');
const { settleRefunds, deliverRefundNotifications } = require('./_refunds');
const { DB_SERVICE_KEY } = require('./_dbkey');
const { getAuth, diagnoseAuth, AUTH_CONFIGURED, SECRET_FINGERPRINT } = require('./_auth');
const { KV_ENABLED, kvGet, kvSet, KV_MAIN_KEY, KV_SVC_KEY, notePresence, readPresence, PRESENCE_WINDOW_MS } = require('./_kv');
const AGENT_SECRET = process.env.AGENT_SECRET;

// Refund credits are server-issued alongside an accepted order cancellation.
const PRIVILEGED_TX_TYPES = ['admin_credit', 'admin_debit', 'bonus', 'refund'];

// Restricts an smm_users push from a plain customer token (or no/invalid
// token at all) to only what that customer could legitimately have caused
// themselves: their own record, and only balance changes justified by a
// transaction type they're allowed to self-create, computed against the
// CURRENT server-side balance — never whatever the client claims. Every
// other user in the incoming array is dropped outright; balance, role,
// status, and the transaction ledger are always server-authoritative here,
// no matter what the client sent for them. This is what actually closes
// the gap the rest of this file's history documents repeatedly: a customer
// forging their own balance, another user's balance, or a self-granted
// bonus/admin_credit by POSTing a crafted smm_users array directly.
function sanitizeCustomerUserWrites(incoming, currentUsers, subId) {
  if (subId === undefined || subId === null) return [];
  const currentMap = {};
  (currentUsers || []).forEach(function (u) { if (u && u.id !== undefined) currentMap[u.id] = u; });
  const out = [];
  (incoming || []).forEach(function (item) {
    if (!item || String(item.id) !== String(subId)) return;
    const existing = currentMap[item.id];
    const serverBalance = existing ? (parseFloat(existing.balance) || 0) : 0;
    const existingTxIds = {};
    (existing && existing.transactions || []).forEach(function (t) { if (t && t.id !== undefined) existingTxIds[t.id] = true; });

    // Only genuinely NEW transaction ids matter — anything matching an id
    // that already exists server-side is ignored here entirely (the
    // server's own copy always wins via mergeUsersById's union below), so a
    // customer token can never edit an existing transaction's status,
    // amount, or type in place, only add brand new ones.
    const incomingTx = Array.isArray(item.transactions) ? item.transactions : [];
    const candidateNewTx = incomingTx.filter(function (t) { return t && t.id !== undefined && !existingTxIds[t.id]; });

    let runningBalance = serverBalance;
    const acceptedTx = [];
    candidateNewTx.forEach(function (t) {
      if (PRIVILEGED_TX_TYPES.indexOf(t.type) !== -1 || (t.type === 'deposit' && t.status === 'approved')) {
        return; // only an admin token or a trusted server-to-server caller may create these
      }
      if (t.type === 'deposit_pending') {
        acceptedTx.push(t); // must not itself change balance — credited only on admin approval
        return;
      }
      if (t.type === 'withdrawal' || t.type === 'spend') {
        const amt = parseFloat(t.amount) || 0;
        if (amt > 0 && amt <= runningBalance) {
          runningBalance = parseFloat((runningBalance - amt).toFixed(t.type === 'spend' ? 4 : 2));
          acceptedTx.push(t);
        }
        return;
      }
      // Unrecognized type from a customer token — dropped, fail safe.
    });

    out.push(Object.assign({}, item, {
      transactions: acceptedTx,
      balance: runningBalance,
      role: existing ? existing.role : 'user',
      status: existing ? existing.status : 'active',
      freeLikesClaims: existing?.freeLikesClaims || 0,
      flVisitUnlocks: existing?.flVisitUnlocks || 0,
      lastClaimAt: existing?.lastClaimAt || null
    }));
  });
  return out;
}

// When Upstash (KV) is enabled but the old JSONBIN_* ids aren't set, fall back
// to sentinels so every "is a bin configured?" guard below still passes and
// readBin/writeBin can tell the main store from the service store by comparing
// the passed id against SVC_BIN_ID (unchanged from the JSONBin code path).
const KV_MAIN_SENTINEL = '__kv_main__';
const KV_SVC_SENTINEL = '__kv_svc__';
const BIN_ID = process.env.JSONBIN_BIN_ID || (KV_ENABLED ? KV_MAIN_SENTINEL : undefined);
const SVC_BIN_ID = process.env.JSONBIN_SVC_BIN_ID || (KV_ENABLED ? KV_SVC_SENTINEL : undefined);
const API_KEY = process.env.JSONBIN_API_KEY;
const BASE = 'https://api.jsonbin.io/v3/b/';
// True once a storage backend (Upstash KV, or the classic JSONBin trio) is
// configured — replaces the old bare "!BIN_ID || !API_KEY" checks so KV-only
// deployments (no JSONBIN_API_KEY) aren't wrongly reported as unconfigured.
const STORE_CONFIGURED = KV_ENABLED || !!(process.env.JSONBIN_BIN_ID && API_KEY);
const SITE_ORIGIN = 'https://afghanfollowers.online';

// Which fixed Upstash key a given bin id maps to. Service-catalog calls pass
// SVC_BIN_ID; everything else is the main record.
function kvKeyFor(binId) { return (SVC_BIN_ID && binId === SVC_BIN_ID) ? KV_SVC_KEY : KV_MAIN_KEY; }

async function readBin(binId) {
  if (KV_ENABLED) {
    const g = await kvGet(kvKeyFor(binId));
    if (!g.ok) return { ok: false, status: g.status, raw: g.raw };
    // A never-written key returns null — treat as an empty record so a fresh
    // Upstash database behaves like a fresh JSONBin bin (the app seeds it on
    // first write) rather than looking like a read failure.
    if (g.value === null || g.value === undefined || g.value === '') return { ok: true, record: {} };
    try { return { ok: true, record: JSON.parse(g.value) }; }
    catch (e) { return { ok: false, status: 500, raw: 'kv parse error: ' + e.message }; }
  }
  // See api/paypal-verify.js's readRecord() for why: a write JSONBin's own
  // PUT confirmed can still be invisible to a GET moments later, and it
  // happened consistently across repeated real-world attempts rather than
  // as an occasional fluke — pointing at a caching layer in front of
  // JSONBin's read endpoint rather than an application-level race. Bust it
  // explicitly on every read here too, since this is what both the
  // pre-write re-check and every other caller's baseline read go through.
  const r = await fetch(BASE + binId + '/latest?_=' + Date.now(), {
    headers: { 'X-Master-Key': API_KEY, 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch (e) { return { ok: false, status: r.status, raw: text.slice(0, 300) }; }
  if (!r.ok || !j.record) return { ok: false, status: r.status, raw: JSON.stringify(j).slice(0, 300) };
  return { ok: true, record: j.record };
}

async function writeBin(binId, record) {
  if (KV_ENABLED) {
    return await kvSet(kvKeyFor(binId), JSON.stringify(record));
  }
  const r = await fetch(BASE + binId, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Master-Key': API_KEY },
    body: JSON.stringify(record)
  });
  const text = await r.text();
  if (!r.ok) return { ok: false, status: r.status, raw: text.slice(0, 300) };
  return { ok: true };
}

// Price updates and normal catalog writes share the same lock on Redis.
async function withCatalogWrite(task) {
  if (!KV_ENABLED) return task();
  const key = KV_SVC_KEY + ':write';
  const owner = randomUUID();
  for (let attempt = 0; attempt < 6; attempt++) {
    const lock = await claimSupportRequest(key, owner, 30);
    if (!lock.ok) break;
    if (lock.claimed) {
      try { return await task(); }
      finally { await releaseSupportRequest(key, owner); }
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  return { status: 409, body: { ok: false, error: 'Service catalog is busy. Try again.' } };
}

async function providerPriceAction(req, body) {
  const auth = getAuth(req);
  if (!auth || auth.role !== 'admin' || (body.action === 'provider_price_apply' && auth.sub !== 'service')) {
    return { status: 403, body: { ok: false, error: 'Admin login required' } };
  }
  if (!SVC_BIN_ID) return { status: 503, body: { ok: false, error: 'Service catalog is not configured' } };
  const available = KV_ENABLED;
  const operation = async () => {
    const latest = await readBin(SVC_BIN_ID);
    if (!latest.ok) return { status: 502, body: { ok: false, error: 'Could not read the service catalog' } };
    const record = latest.record;
    const config = record.provider_price_sync || {};
    const history = record.provider_price_audit_gz ? base64ToObj(record.provider_price_audit_gz) : [];
    let syncedCatalog;
    const status = () => ({ ok: true, available, automatic: available && config.automatic !== false, lastRun: config.lastRun, history, catalog: syncedCatalog });
    if (body.action === 'provider_price_status') return { status: 200, body: status() };
    if (body.action === 'provider_price_settings') {
      if (body.automatic === true && !available) {
        return { status: 409, body: { ok: false, error: 'Automatic sync requires Redis in production' } };
      }
      config.automatic = body.automatic === true;
    } else {
      if (body.mode === 'automatic' && (!available || config.automatic === false)) return { status: 200, body: { ok: true, skipped: true } };
      const catalog = record.svc_gz ? base64ToObj(record.svc_gz) : (record.smm_svc || []);
      const lastObserved = config.lastObserved || {};
      const fresh = body.observations.filter(([providerId]) => (lastObserved[providerId] || 0) <= body.startedAt);
      const { rows, changes } = priceUpdates(catalog, fresh);
      let catalogSync;
      if (body.mode === 'automatic' && body.feed) {
        const snapshot = record.reliable_smm_snapshot_gz ? base64ToObj(record.reliable_smm_snapshot_gz) : null;
        if (snapshot?.observedAt >= body.startedAt) return { status: 200, body: { ok: true, skipped: true } };
        catalogSync = syncReliableCatalog(rows, body.feed, snapshot, body.startedAt);
        record.reliable_smm_snapshot_gz = gzipToBase64(catalogSync.snapshot);
      }
      if (body.mode === 'manual') syncedCatalog = rows;
      for (const [providerId] of fresh) lastObserved[providerId] = body.startedAt;
      config.lastObserved = lastObserved;
      const run = { at: new Date().toISOString(), startedAt: body.startedAt, mode: body.mode,
        providerId: body.providerId ?? null, matched: fresh.length, changed: changes.length, failed: body.failed,
        imported: catalogSync?.added ?? 0, metadataChanged: catalogSync?.metadataChanged ?? 0 };

      config.lastRun = run;
      if (changes.length || catalogSync?.added || catalogSync?.reordered) {
        record.svc_gz = gzipToBase64(catalogSync?.rows ?? rows);
        delete record.smm_svc;
      }
      if (changes.length) {
        history.unshift(...changes.map(change => ({ ...change, at: run.at, mode: run.mode })));
        history.length = Math.min(history.length, 1000);
        record.provider_price_audit_gz = gzipToBase64(history);
      }
    }
    record.provider_price_sync = config;
    const saved = await writeBin(SVC_BIN_ID, record);
    return saved.ok
      ? { status: 200, body: status() }
      : { status: 502, body: { ok: false, error: 'Could not save provider prices' } };
  };
  return body.action === 'provider_price_status' ? operation() : withCatalogWrite(operation);
}

// Delivery runs only after the wallet and outbox have been persisted. Read the
// latest record before acknowledging, so a Telegram response cannot overwrite
// a newer wallet balance or unrelated orders with our old request snapshot.
async function flushRefundNotifications(record) {
  try {
    const delivered = await deliverRefundNotifications(record);
    if (!delivered.length) return;
    const latest = await readBin(BIN_ID);
    if (!latest.ok) return;
    latest.record.smm_refund_notifications = (latest.record.smm_refund_notifications || [])
      .filter(item => !delivered.includes(item.id));
    await writeBin(BIN_ID, latest.record);
  } catch (_) { /* persisted outbox remains available for retry */ }
}

function gzipToBase64(obj) {
  const json = JSON.stringify(obj);
  const gz = zlib.gzipSync(Buffer.from(json, 'utf8'));
  return gz.toString('base64');
}

function base64ToObj(b64) {
  const buf = Buffer.from(b64, 'base64');
  const json = zlib.gunzipSync(buf).toString('utf8');
  return JSON.parse(json);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', SITE_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-db-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // ?diag=jsonbin — a read-only JSONBin connectivity probe, folded in here
  // instead of its own api/test-jsonbin.js (Vercel Hobby caps this project at
  // 12 functions; a 13th fails the whole deployment). Deliberately placed
  // BEFORE the x-db-key gate so it can be checked straight from a browser.
  // That is safe only because, unlike the old standalone file (which echoed
  // the first 100 bytes of the raw bin), this NEVER returns record contents —
  // only whether the env vars are set, whether JSONBin answers, and
  // non-sensitive counts (no balances, emails, or any PII).
  if (req.query && req.query.diag === 'jsonbin') {
    const backend = KV_ENABLED ? 'upstash' : 'jsonbin';
    if (!STORE_CONFIGURED) {
      return res.status(200).json({ diag: 'jsonbin', backend, binId: !!BIN_ID, apiKey: !!API_KEY, ok: false, error: 'not configured' });
    }
    try {
      const probe = await readBin(BIN_ID);
      const svcProbe = SVC_BIN_ID ? await readBin(SVC_BIN_ID) : null;
      const out = {
        diag: 'jsonbin', backend, binId: true, apiKey: KV_ENABLED ? undefined : true,
        binIdUsed: BIN_ID,
        svcBinIdUsed: SVC_BIN_ID || null,
        // the backend's OWN response, so a failure's real cause is visible
        // (jsonbin: "Invalid X-Master-Key" / "Requests exhausted"; upstash: an
        // auth or URL error) rather than a bare status code.
        main: { ok: probe.ok, status: probe.status, message: probe.ok ? 'ok' : probe.raw },
        svc: svcProbe ? { ok: svcProbe.ok, status: svcProbe.status, message: svcProbe.ok ? 'ok' : svcProbe.raw } : null,
        ok: probe.ok, status: probe.status,
        users: probe.ok && Array.isArray(probe.record.smm_users) ? probe.record.smm_users.length : null,
        orders: probe.ok && Array.isArray(probe.record.smm_orders) ? probe.record.smm_orders.length : null,
        smm_ts: probe.ok ? probe.record.smm_ts : null
      };
      // Sizes and order-shape counts only (no values) — for diagnosing a
      // customer panel that can't show orders: an oversized GET response or
      // browser cache, or orders whose userId doesn't match any account.
      if (probe.ok) {
        const rec = probe.record || {};
        const sizes = {};
        Object.keys(rec).forEach(function (k) { try { sizes[k] = JSON.stringify(rec[k]).length; } catch (e) { sizes[k] = -1; } });
        out.mainChars = JSON.stringify(rec).length;
        out.keyChars = sizes;
        if (svcProbe && svcProbe.ok) {
          let svcArr = [];
          try { svcArr = svcProbe.record.svc_gz ? base64ToObj(svcProbe.record.svc_gz) : (svcProbe.record.smm_svc || []); } catch (e) { svcArr = []; }
          out.svcCount = Array.isArray(svcArr) ? svcArr.length : null;
          out.svcChars = JSON.stringify(svcArr).length;
        }
        const userIds = {};
        (rec.smm_users || []).forEach(function (u) { if (u && u.id !== undefined) userIds[String(u.id)] = 1; });
        const userEmails = {};
        (rec.smm_users || []).forEach(function (u) { if (u && u.email) userEmails[String(u.email).toLowerCase()] = 1; });
        const shape = { total: 0, guest: 0, matchesUser: 0, noUserId: 0, unknownUser: 0, unknownButEmailMatches: 0, unknownIdLens: {}, unknownDistinctUsers: {}, idTypes: {}, userIdTypes: {}, dates: {} };
        function track(kind, o) {
          const d = String(o.date || '').slice(0, 10);
          const t = shape.dates[kind] || (shape.dates[kind] = { first: null, last: null });
          if (d && (!t.first || d < t.first)) t.first = d;
          if (d && (!t.last || d > t.last)) t.last = d;
        }
        (rec.smm_orders || []).forEach(function (o) {
          shape.total++;
          if (!o) return;
          shape.idTypes[typeof o.id] = (shape.idTypes[typeof o.id] || 0) + 1;
          shape.userIdTypes[typeof o.userId] = (shape.userIdTypes[typeof o.userId] || 0) + 1;
          if (o.userId === 'guest') shape.guest++;
          else if (o.userId === undefined || o.userId === null || o.userId === '') { shape.noUserId++; (shape.noUserIdIds = shape.noUserIdIds || []).push(o.id); }
          else if (userIds[String(o.userId)]) { shape.matchesUser++; track('matched', o); }
          else {
            shape.unknownUser++;
            track('unknown', o);
            if (o.email && userEmails[String(o.email).toLowerCase()]) shape.unknownButEmailMatches++;
            const idLen = String(o.userId).length;
            shape.unknownIdLens[idLen] = (shape.unknownIdLens[idLen] || 0) + 1;
            shape.unknownDistinctUsers[String(o.userId)] = 1;
          }
        });
        shape.unknownDistinctUsers = Object.keys(shape.unknownDistinctUsers).length;
        const fieldTypes = {};
        ['link', 'qty', 'cost', 'remain', 'startCount', 'status', 'date', 'email', 'svc', 'svcName', 'service'].forEach(function (f) {
          const c = {};
          (rec.smm_orders || []).forEach(function (o) { if (!o) return; const t = o[f] === null ? 'null' : Array.isArray(o[f]) ? 'array' : typeof o[f]; c[t] = (c[t] || 0) + 1; });
          fieldTypes[f] = c;
        });
        shape.fieldTypes = fieldTypes;
        const uIdLens = {};
        (rec.smm_users || []).forEach(function (u) { if (u) { const l = String(u.id).length; uIdLens[l] = (uIdLens[l] || 0) + 1; } });
        shape.userIdLens = uIdLens;
        const usersWithOrders = {};
        (rec.smm_orders || []).forEach(function (o) { if (o && userIds[String(o.userId)]) usersWithOrders[String(o.userId)] = 1; });
        shape.usersWithMatchedOrders = Object.keys(usersWithOrders).length;
        out.orderShape = shape;
      }
      // JSONBin-only: safe key fingerprints (NOT the key) to catch a corrupted
      // master key (leading "$" eaten by a .env bulk-paste, truncation, or a
      // trailing space). Meaningless under Upstash, so omitted there.
      if (!KV_ENABLED && API_KEY) {
        out.keyLen = API_KEY.length;
        out.keyPrefix = API_KEY.slice(0, 4);
        out.keyEndsClean = /[A-Za-z0-9./]$/.test(API_KEY);
      }
      return res.status(200).json(out);
    } catch (err) {
      return res.status(200).json({ diag: 'jsonbin', backend, ok: false, error: err.message });
    }
  }

  // ?diag=balances — per-user balance-vs-ledger reconciliation report, to
  // find which balances were lost when the record got rolled back. Returns
  // ONLY non-identifying numbers (user id, current balance, a per-type
  // transaction breakdown, the net computed from the ledger, and the delta) —
  // never name/email/phone/password. Placed before the x-db-key gate so it's
  // checkable from a browser; the figures are balances with no identity
  // attached. Read-only.
  if (req.query && req.query.diag === 'balances') {
    if (!STORE_CONFIGURED) return res.status(200).json({ diag: 'balances', ok: false, error: 'not configured' });
    let rec;
    try {
      const probe = await readBin(BIN_ID);
      if (!probe.ok) return res.status(200).json({ diag: 'balances', ok: false, status: probe.status });
      rec = probe.record;
    } catch (err) {
      return res.status(200).json({ diag: 'balances', ok: false, error: err.message });
    }
    const CREDIT = { deposit: 1, bonus: 1, admin_credit: 1, refund: 1 };
    const DEBIT = { spend: 1, withdrawal: 1, admin_debit: 1 };
    const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
    const report = (rec.smm_users || []).map(u => {
      const txs = Array.isArray(u.transactions) ? u.transactions : [];
      const byType = {};
      let net = 0;
      txs.forEach(t => {
        if (!t || !t.type) return;
        // deposit credits by `credit` (amount minus fees) when present, else amount
        let v = t.type === 'deposit'
          ? (t.status === 'approved' ? Math.abs(parseFloat(t.credit !== undefined ? t.credit : t.amount) || 0) : 0)
          : Math.abs(parseFloat(t.amount) || 0);
        byType[t.type] = round2((byType[t.type] || 0) + v);
        if (CREDIT[t.type]) net += v;
        else if (DEBIT[t.type]) net -= v;
      });
      const balance = round2(parseFloat(u.balance) || 0);
      net = round2(net);
      return { id: u.id, balance, ledgerNet: net, delta: round2(balance - net), txCount: txs.length, byType };
    });
    return res.status(200).json({ diag: 'balances', ok: true, userCount: report.length, users: report });
  }

  // Security data is private even when the client database key is public.
  if (req.query?.diag === 'admin-audit') {
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed' });
    const auth = getAuth(req);
    if (auth?.role !== 'admin') return res.status(403).json({ ok: false, error: 'Admin login required' });
    if (!STORE_CONFIGURED) return res.status(503).json({ ok: false, error: 'Database is unavailable' });
    try {
      const [probe, presence] = await Promise.all([
        readBin(BIN_ID),
        readPresence().catch(() => null)
      ]);
      if (!probe.ok) throw new Error('Database is unavailable');
      const rec = probe.record;
      const users = new Map((rec.smm_users || []).map(user => [String(user.id), user]));
      const online = presence?.flatMap(account => {
        if (account.role === 'admin') {
          return account.id === rec.smm_admin_creds?.username ? [{ ...account, name: account.id }] : [];
        }
        const user = users.get(account.id);
        return user ? [{ ...account, name: user.email || user.fname || account.id }] : [];
      }) ?? null;
      const fresh = Array.isArray(rec.smm_security_login_log) ? rec.smm_security_login_log : [];
      const legacy = Array.isArray(rec.smm_admin_login_log) ? rec.smm_admin_login_log : [];
      const log = fresh.map(entry => ({ entry, verified: true }))
        .concat(legacy.map(entry => ({ entry, verified: false })));
      return res.status(200).json({
        ok: true, online, windowMinutes: PRESENCE_WINDOW_MS / 60000,
        adminCredsChangedAt: rec.smm_admin_creds_changed_at || null,
        log: log.filter(({ entry }) => entry && typeof entry.ok === 'boolean').slice(0, 100).map(({ entry, verified }) => ({
          ok: entry.ok, ts: Number(entry.ts) || null, verified,
          reason: String(entry.reason || '').slice(0, 80),
          username: String(entry.username || '').slice(0, 120),
          ip: String(entry.ip || '').slice(0, 64),
          device: String(entry.device || entry.ua || '').slice(0, 160)
        }))
      });
    } catch (_) {
      return res.status(502).json({ ok: false, error: 'Could not load security activity' });
    }
  }

  // ?diag=paypal — read-only PayPal-config health check (browser-openable,
  // before the gate). NEVER returns the client secret — only whether the
  // pieces the verify flow needs are actually present, so we can tell "the
  // secret got stripped on restore" from an auth problem. clientIdPrefix is
  // a public-facing PayPal app id fragment, not a secret.
  if (req.query && req.query.diag === 'paypal') {
    if (!STORE_CONFIGURED) return res.status(200).json({ diag: 'paypal', ok: false, error: 'not configured' });
    let rec;
    try {
      const probe = await readBin(BIN_ID);
      if (!probe.ok) return res.status(200).json({ diag: 'paypal', ok: false, status: probe.status });
      rec = probe.record;
    } catch (err) {
      return res.status(200).json({ diag: 'paypal', ok: false, error: err.message });
    }
    const pms = Array.isArray(rec.smm_pm) ? rec.smm_pm : [];
    const pp = pms.find(m => m && m.method === 'paypal') || null;
    return res.status(200).json({
      diag: 'paypal', ok: true,
      dbServiceKeyConfigured: !!DB_SERVICE_KEY,
      authConfigured: AUTH_CONFIGURED,
      paypalMethodPresent: !!pp,
      enabled: pp ? (pp.enabled !== false) : null,
      hasClientId: !!(pp && pp.clientId),
      clientIdPrefix: (pp && pp.clientId) ? String(pp.clientId).slice(0, 10) : null,
      // the REAL secret (not just the _has_ placeholder the stripped GET leaves)
      clientSecretPresent: !!(pp && pp.clientSecret),
      onlyHasSecretPlaceholder: !!(pp && !pp.clientSecret && pp._has_clientSecret),
      mode: pp ? (pp.sandbox ? 'sandbox' : (pp.mode || 'live')) : null
    });
  }

  // Require the shared service key (once configured) so this endpoint isn't
  // wide open to the entire internet. Server-side callers send it via
  // _dbkey.js; first-party pages send it via the DB_CLIENT_KEY constant
  // injected near the top of admin.html/smm-panel.html/auth.html.
  const isAgentRequest = !!(AGENT_SECRET && req.headers['x-agent-secret'] === AGENT_SECRET);
  if (!isAgentRequest && DB_SERVICE_KEY && req.headers['x-db-key'] !== DB_SERVICE_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const agentBody = isAgentRequest ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : null;

  if (isAgentRequest && req.method === 'POST') {
    const _AGENT_ACTIONS = ['ticket_reply', 'cancel_order', 'add_funds', 'edit_blog'];
    if (!_AGENT_ACTIONS.includes(agentBody.action)) {
      return res.status(405).json({ error: 'Agent: action not allowed' });
    }
    if (!STORE_CONFIGURED) return res.status(500).json({ error: 'Database not configured' });
    const { ticketId, text } = agentBody;
    if (!ticketId || !text) return res.status(200).json({ ok: false, error: 'missing ticketId or text' });

    const trMain = await readBin(BIN_ID);
    if (!trMain.ok) return res.status(200).json({ ok: false, error: 'read failed' });
    const trData = trMain.record;
    const trTickets = trData.smm_tickets || [];
    const trIdx = trTickets.findIndex(t => t.id === ticketId);
    if (trIdx === -1) return res.status(200).json({ ok: false, error: 'ticket not found' });

    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    trTickets[trIdx].messages = trTickets[trIdx].messages || [];
    trTickets[trIdx].messages.push({ from: 'admin', text: String(text).slice(0, 1000), time: `${hh}:${mm}` });
    trTickets[trIdx].status = 'answered';
    trData.smm_tickets = trTickets;
    trData.smm_ts = Date.now();

    const trWrite = await writeBin(BIN_ID, trData);
    return res.status(200).json({ ok: trWrite.ok, error: trWrite.ok ? undefined : 'write failed' });
  }

  // cancel_order
  if (isAgentRequest && agentBody && agentBody.action === 'cancel_order') {
    const { orderId } = agentBody;
    if (!orderId) return res.status(200).json({ ok: false, error: 'missing orderId' });
    if (!STORE_CONFIGURED) return res.status(500).json({ error: 'Database not configured' });
    const coMain = await readBin(BIN_ID);
    if (!coMain.ok) return res.status(200).json({ ok: false, error: 'read failed' });
    const coData = coMain.record;
    const coOrders = coData.smm_orders || [];
    const coIdx = coOrders.findIndex(o => String(o.id) === String(orderId));
    if (coIdx === -1) return res.status(200).json({ ok: false, error: 'order not found' });
    const storedOrders = coOrders.map(o => Object.assign({}, o));
    const prevStatus = coOrders[coIdx].status;
    coOrders[coIdx].status = 'cancelled';
    coOrders[coIdx].cancel = true;
    coData.smm_orders = coOrders;
    coData.smm_ts = Date.now();
    settleRefunds(coData, storedOrders);
    const coWrite = await writeBin(BIN_ID, coData);
    if (coWrite.ok) await flushRefundNotifications(coData);
    return res.status(200).json({ ok: coWrite.ok, prevStatus, error: coWrite.ok ? undefined : 'write failed' });
  }

  // add_funds
  if (isAgentRequest && agentBody && agentBody.action === 'add_funds') {
    const { userId, amount, note } = agentBody;
    if (!userId || !amount) return res.status(200).json({ ok: false, error: 'missing userId or amount' });
    const addAmt = parseFloat(amount);
    if (isNaN(addAmt) || addAmt <= 0) return res.status(200).json({ ok: false, error: 'invalid amount' });
    if (!STORE_CONFIGURED) return res.status(500).json({ error: 'Database not configured' });
    const afMain = await readBin(BIN_ID);
    if (!afMain.ok) return res.status(200).json({ ok: false, error: 'read failed' });
    const afData = afMain.record;
    const afUsers = afData.smm_users || [];
    const afIdx = afUsers.findIndex(u => String(u.id) === String(userId));
    if (afIdx === -1) return res.status(200).json({ ok: false, error: 'user not found' });
    const prevBalance = parseFloat(afUsers[afIdx].balance || 0);
    afUsers[afIdx].balance = Math.round((prevBalance + addAmt) * 10000) / 10000;
    afUsers[afIdx].transactions = afUsers[afIdx].transactions || [];
    afUsers[afIdx].transactions.unshift({
      id: Date.now(),
      type: 'admin_credit',
      amount: addAmt,
      desc: note || 'Admin credit',
      date: new Date().toISOString(),
      status: 'approved',
    });
    afData.smm_users = afUsers;
    afData.smm_ts = Date.now();
    const afWrite = await writeBin(BIN_ID, afData);
    return res.status(200).json({ ok: afWrite.ok, prevBalance, newBalance: afUsers[afIdx].balance, error: afWrite.ok ? undefined : 'write failed' });
  }

  // edit_blog
  if (isAgentRequest && agentBody && agentBody.action === 'edit_blog') {
    const { postId, fields } = agentBody;
    if (!postId || !fields) return res.status(200).json({ ok: false, error: 'missing postId or fields' });
    if (!STORE_CONFIGURED) return res.status(500).json({ error: 'Database not configured' });
    const ebMain = await readBin(BIN_ID);
    if (!ebMain.ok) return res.status(200).json({ ok: false, error: 'read failed' });
    const ebData = ebMain.record;
    const ebPosts = ebData.smm_blog || [];
    const ebIdx = ebPosts.findIndex(p => String(p.id) === String(postId));
    if (ebIdx === -1) return res.status(200).json({ ok: false, error: 'post not found' });
    const _ALLOWED = ['title', 'content', 'excerpt', 'published', 'platform', 'emoji'];
    _ALLOWED.forEach(function(f) { if (fields[f] !== undefined) ebPosts[ebIdx][f] = fields[f]; });
    ebData.smm_blog = ebPosts;
    ebData.smm_ts = Date.now();
    const ebWrite = await writeBin(BIN_ID, ebData);
    return res.status(200).json({ ok: ebWrite.ok, error: ebWrite.ok ? undefined : 'write failed' });
  }

  if (isAgentRequest && req.method !== 'GET') {
    return res.status(405).json({ error: 'Agent: read-only' });
  }

  if (!STORE_CONFIGURED) {
    return res.status(500).json({ error: 'Database not configured. Set JSONBIN_BIN_ID and JSONBIN_API_KEY.' });
  }

  if (req.method === 'GET') {
    const main = await readBin(BIN_ID);
    if (!main.ok) return res.status(200).json({ diag: 'GET_MAIN_FAILED', jsonbinStatus: main.status, jsonbinBodyRaw: main.raw });

    let svc = [];
    // ?nosvc=1 lets a frequent poller (the admin/customer 30s auto-refresh)
    // skip the SECOND bin read. The service catalog changes rarely, so
    // re-reading it on every poll just burns the storage quota for nothing;
    // callers that actually need services (first page load, the Services
    // page, a manual sync) omit the flag and get them as before. Halves the
    // per-poll read cost, which is what keeps a 30s refresh affordable.
    const skipSvc = !!(req.query && (req.query.nosvc === '1' || req.query.nosvc === 'true'));
    if (SVC_BIN_ID && !skipSvc) {
      const svcResult = await readBin(SVC_BIN_ID);
      if (svcResult.ok) {
        try {
          if (svcResult.record.svc_gz) {
            svc = base64ToObj(svcResult.record.svc_gz);
          } else if (svcResult.record.smm_svc) {
            svc = svcResult.record.smm_svc; // legacy uncompressed fallback
          }
        } catch (e) { svc = []; }
      }
    }
    // smm_ref_visits holds every visitor's raw IP address per referral
    // code — every logged-in customer (and any public page holding the
    // shared client key) hits this GET, so the full per-visit log must
    // never go out verbatim. Reduce it to a per-code count, which is all
    // the "X / 50 visits" progress UI actually needs.
    const visitCounts = {};
    const rawVisits = main.record.smm_ref_visits || {};
    Object.keys(rawVisits).forEach(function (k) { visitCounts[k] = (rawVisits[k] || []).length; });
    // Admin-set manual overrides (Admin -> User Invites -> edit) win over the
    // real deduped count, for correcting a user's progress without touching
    // the underlying IP log.
    const visitOverrides = main.record.smm_ref_visit_overrides || {};
    Object.keys(visitOverrides).forEach(function (k) { visitCounts[k] = visitOverrides[k]; });
    const record = Object.assign({}, main.record);
    delete record.smm_ref_visits;
    delete record.smm_admin_login_log;
    delete record.smm_security_login_log;
    delete record.smm_admin_creds_change_log;
    delete record.smm_admin_creds_changed_at;
    delete record.smm_refund_notifications; // internal outbox contains private chat IDs

    // dbHeaders() (_dbkey.js) mints a short-lived {sub:'service',role:'admin'}
    // token for every genuinely internal, server-to-server call this project
    // makes into its own /api/db (dispatchOneOrder in sync-orders.js reading
    // smm_providers to actually place an order with the supplier, auth.js
    // reading smm_users, etc.) — distinct from a real admin's own browser
    // session, which also carries role:'admin' but with sub set to the
    // admin's username, not the literal string 'service'. Secrets below must
    // stay stripped from every browser response, admin's included (that was
    // the whole point of Track A — see the comments on smm_providers[].key),
    // but a same-process dispatch call needs the real key to call the
    // provider at all. Without this distinction, EVERY order dispatch —
    // both the daily retry sweep and every on-demand placeOrder() call —
    // silently received a keyless provider config and failed with
    // "Provider config not found" ever since Track A shipped.
    const _getAuthForGet = AUTH_CONFIGURED ? getAuth(req) : null;
    const isInternalServiceCall = !!(_getAuthForGet && _getAuthForGet.role === 'admin' && _getAuthForGet.sub === 'service');
    if (!isInternalServiceCall) delete record.smm_admin_creds;
    if (KV_ENABLED && !isInternalServiceCall && req.headers['x-panel-visible'] === '1' &&
        ['user', 'admin'].includes(_getAuthForGet?.role) && _getAuthForGet.sub != null) {
      await notePresence(_getAuthForGet).catch(() => {});
    }
    if(!isInternalServiceCall&& !(_getAuthForGet&&_getAuthForGet.role==='admin') && !isAgentRequest && Array.isArray(record.smm_tickets)){
      record.smm_tickets=record.smm_tickets.map(publicTicket);
    }

    // smm_pm carries admin-configured payment-method secrets (PayPal client
    // secret, Binance/Stripe API secrets). This endpoint is reachable by any
    // logged-in customer (and any public page holding the shared client
    // key), so those secrets must never leave the server — strip them here
    // rather than trusting every caller of this data to ignore them.
    if (!isInternalServiceCall && Array.isArray(record.smm_pm)) {
      record.smm_pm = record.smm_pm.map(function (m) {
        const c = Object.assign({}, m);
        // Replace each secret with a boolean "is it set" flag rather than
        // just deleting it silently — the admin panel needs to tell "this
        // secret is configured server-side, just not shown here" apart
        // from "genuinely never configured", otherwise a fresh browser/
        // device with no local copy of the secret looks identical to one
        // where PayPal was never set up, and re-saving from that blank
        // state would overwrite the real secret with nothing.
        ['clientSecret', 'secretKey', 'apiKey', 'secKey'].forEach(function (k) {
          c['_has_' + k] = !!c[k];
          delete c[k];
        });
        return c;
      });
    }

    // smm_providers[].key is the real API key for the panel's SMM supplier
    // account — used server-side (dispatchOneOrder in sync-orders.js) to
    // actually place orders with the provider. It was previously shipped to
    // every browser via this same GET, and smm-panel.html's own order-
    // placement code read it straight out of that cached response to call
    // /api/place-order directly — meaning any visitor could extract a live
    // supplier credential and abuse it outside this site entirely. Strip it
    // here, same as smm_pm's secrets above; order dispatch no longer needs
    // the client to see it (see dispatchOneOrder()/place-order.js).
    if (!isInternalServiceCall && Array.isArray(record.smm_providers)) {
      record.smm_providers = record.smm_providers.map(function (p) {
        const c = Object.assign({}, p);
        // Same "_has_x" boolean pattern as smm_pm's secrets above — without
        // it, a browser that never had the real key locally (any device
        // other than the one it was originally entered on) can't tell "a
        // key is genuinely configured, just hidden here" from "no key was
        // ever set", which read as "the key isn't being saved" even though
        // it always was, safely, on the server.
        c._has_key = !!c.key;
        delete c.key;
        return c;
      });
    }

    // smm_users previously went out to this GET completely unfiltered: every
    // customer's email, phone, balance, full transaction ledger, and salted
    // password hash+salt, to ANY caller holding the shared DB_CLIENT_KEY —
    // which is a literal constant visible via view-source on every public
    // page, no login required. api/auth.js's login/register/google actions
    // need the real, un-redacted array (they look up an arbitrary user by
    // email/phone/id to verify a password or check for a duplicate), so the
    // internal service token keeps seeing it exactly as before. A real admin
    // session legitimately needs full customer records for user management,
    // but never reads password/salt (verified: admin.html only ever checks
    // those fields against smm_admin_creds, never against an smm_users
    // entry), so those two fields are dropped even for admin. Every other
    // caller — a logged-in customer, or no token at all (auth.html fetches
    // this pre-login just to seed its local cache) — gets their OWN record
    // untouched (smm-panel.html's profile "change password" flow verifies
    // the old password client-side and needs its own hash+salt for that),
    // and every OTHER user reduced to only the fields the referral "Free
    // Likes" feature actually scans for (id/fname/inviteCode/joined/status)
    // plus email (only used for auth.html's pre-submit "already registered"
    // duplicate check — api/auth.js re-validates this server-side regardless,
    // so exposing it changes nothing a registration attempt wouldn't already
    // reveal one step later).
    if (!isInternalServiceCall && Array.isArray(record.smm_users)) {
      const callerIsAdmin = !!(_getAuthForGet && _getAuthForGet.role === 'admin') || isAgentRequest;
      const callerSub = _getAuthForGet ? _getAuthForGet.sub : null;
      if (callerIsAdmin) {
        record.smm_users = record.smm_users.map(function (u) {
          const c = Object.assign({}, u);
          delete c.password;
          delete c.salt;
          return c;
        });
      } else {
        record.smm_users = record.smm_users.map(function (u) {
          if (callerSub !== null && callerSub !== undefined && String(u.id) === String(callerSub)) {
            return Object.assign({}, u);
          }
          return { id: u.id, email: u.email, fname: u.fname, inviteCode: u.inviteCode, joined: u.joined, status: u.status };
        });
      }
    }

    // Surfaced so the admin panel can show a clear "auth not active" warning
    // instead of the alternative — a customer/admin silently getting the
    // pre-auth, unprotected write path with no visible sign why a balance
    // update might not be sticking (see admin.html's authStatus banner).
    const out = Object.assign({}, record, { smm_svc: svc, smm_ref_visit_counts: visitCounts, authConfigured: AUTH_CONFIGURED });
    return res.status(200).json(out);
  }

  if (req.method === 'POST') {
    let walletLock;
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if(body.action==='order_support_request'){
        const handler=createOrderSupport({
          read:()=>readBin(BIN_ID),write:record=>writeBin(BIN_ID,record),
          atomic:KV_ENABLED,
          claim:(key,owner)=>claimSupportRequest(key,owner,90*24*60*60),
          release:releaseSupportRequest,fetch:(url,options)=>fetch(url,options),
          notify:ticketId=>require('./_dbkey').fetchInternal(require('./_dbkey').API_BASE+'/api/notify-telegram',{
            method:'POST',headers:require('./_dbkey').dbHeaders(),body:JSON.stringify({ticketId,skipGeo:true})
          })
        });
        const outcome=await handler(getAuth(req),body);
        return res.status(outcome.status).json(outcome.body);
      }


      // Referral visit tracking for the "invite 100 → 50 confirmed visits"
      // Free Likes path. Kept as its own early-return branch (own bin
      // read/write) since it's a high-frequency, narrow write that has
      // nothing to do with the general smm_users/smm_orders merge below.
      if (body.action === 'track_ref_visit' && body.ref) {
        const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '')
          .split(',')[0].trim() || 'unknown';
        const ref = String(body.ref).trim().toUpperCase().slice(0, 20);
        const vid = String(body.vid || '').trim().slice(0, 64);
        if (!ref || !vid) return res.status(200).json({ ok: false, error: 'missing ref/vid' });

        const main = await readBin(BIN_ID);
        if (!main.ok) return res.status(200).json({ diag: 'POST_READ_MAIN_FAILED', jsonbinStatus: main.status });
        const current = main.record;
        current.smm_ref_visits = current.smm_ref_visits || {};
        const log = current.smm_ref_visits[ref] || [];

        // Admin-configurable via Admin -> Settings -> General -> "Link Visits
        // Required" (g-fl-visits), falls back to 50 if never configured.
        const VISIT_GOAL = parseInt((current.smm_general || {})['g-fl-visits'], 10) || 50;
        // Already hit the goal — stop growing this ref's log forever once
        // it has served its purpose (also caps storage growth per code).
        if (log.length >= VISIT_GOAL) {
          return res.status(200).json({ ok: true, counted: false, reason: 'goal_already_reached', total: log.length });
        }

        // Strict dedup: either the same IP or the same browser (vid) having
        // already been recorded for this ref code disqualifies the visit —
        // matches the "no two credited visits may share an IP or browser"
        // requirement (accepting some false negatives from shared/carrier
        // IPs as the safer tradeoff against inflated fake visit counts).
        const isDup = log.some(v => v.ip === ip || v.vid === vid);
        if (isDup) {
          return res.status(200).json({ ok: true, counted: false, reason: 'duplicate', total: log.length });
        }

        log.push({ ip, vid, ts: Date.now() });
        current.smm_ref_visits[ref] = log;

        let qualified = false;
        if (log.length >= VISIT_GOAL) {
          current.smm_ref_visit_queue = current.smm_ref_visit_queue || [];
          const already = current.smm_ref_visit_queue.some(q => q.ref === ref);
          if (!already) {
            current.smm_ref_visit_queue.push({ ref, count: log.length, ts: Date.now(), status: 'pending' });
            qualified = true;
          }
        }
        current.smm_ts = Date.now();

        const w = await writeBin(BIN_ID, current);
        if (!w.ok) return res.status(200).json({ diag: 'PUT_MAIN_FAILED', jsonbinStatus: w.status });

        if (qualified) {
          // Best-effort admin ping — must never fail the visit-tracking response.
          try {
            const cfg = current.smm_tg_bot || {};
            if (cfg.token && cfg.chatId) {
              await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: cfg.chatId,
                  parse_mode: 'HTML',
                  text: `🎁 <b>Free Likes — Visit Milestone Reached</b>\nReferral code <b>${ref}</b> just hit ${VISIT_GOAL} unique, verified visits.\nReview it in Admin → Orders and approve if legitimate.`
                })
              });
            }
          } catch (e) { /* best-effort, ignore */ }
        }

        return res.status(200).json({ ok: true, counted: true, total: log.length, qualified });
      }

      if (['provider_price_status', 'provider_price_settings', 'provider_price_apply'].includes(body.action)) {
        const outcome = await providerPriceAction(req, body);
        return res.status(outcome.status).json(outcome.body);
      }

      if (body.smm_svc && Array.isArray(body.smm_svc)) {
        if (!SVC_BIN_ID) {
          return res.status(200).json({ diag: 'NO_SVC_BIN_CONFIGURED', error: 'Set JSONBIN_SVC_BIN_ID env var.' });
        }
        const gz = gzipToBase64(body.smm_svc);
        const outcome = await withCatalogWrite(async () => {
          const latest = await readBin(SVC_BIN_ID);
          if (!latest.ok) return { status: 502, body: { ok: false, error: 'Could not read the service catalog' } };
          const record = latest.record;
          record.svc_gz = gz;
          delete record.smm_svc;
          const w = await writeBin(SVC_BIN_ID, record);
          if (!w.ok) return { status: 502, body: { ok: false, diag: 'PUT_SVC_FAILED', jsonbinStatus: w.status } };
          return { status: 200 };
        });
        if (outcome.body) return res.status(outcome.status).json(outcome.body);
        const onlyServices = !body.smm_users && !body.smm_orders && !body.smm_tickets && !body.smm_panel_cat_order;
        if (onlyServices) {
          return res.status(200).json({ ok: true, services: body.smm_svc.length, compressedSizeKB: Math.round(gz.length / 1024) });
        }
      }

      const orderActor = Array.isArray(body.smm_orders) ? getAuth(req) : null;
      if (Array.isArray(body.smm_orders) && !orderActor) {
        return res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED', error: 'Login required' });
      }
      if (KV_ENABLED && orderActor?.role === 'user') {
        const key = 'wallet-order:' + orderActor.sub;
        const owner = randomUUID();
        const lock = await claimSupportRequest(key, owner, 30);
        if (!lock.ok || !lock.claimed) return res.status(409).json({ ok: false, error: 'Another order request is in progress. Try again.' });
        walletLock = { key, owner };
      }
      const acceptedNewOrders = [];
      const requiredOrderDebits = [];
      let acceptedFreeClaim;
      const insufficientFunds = () => res.status(409).json({ ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Add funds to place an order.' });

      const main = await readBin(BIN_ID);
      if (!main.ok) return res.status(200).json({ diag: 'POST_READ_MAIN_FAILED', jsonbinStatus: main.status, jsonbinBodyRaw: main.raw });
      const current = main.record;
      // Captured before anything below mutates current.smm_orders — this is
      // what a 'refund' transaction (see sanitizeCustomerUserWrites) and the
      // order-ownership gate (see sanitizeCustomerOrderWrites) validate
      // against, specifically so a forged order in THIS SAME request body
      // can never be used to justify a matching forged refund in it.
      const ordersAtRequestStart = current.smm_orders || [];
      const usersAtRequestStart = current.smm_users || [];
      if (body.action === 'refund_order') {
        const auth = getAuth(req);
        if (!auth || auth.role !== 'admin') return res.status(403).json({ ok: false, error: 'Admin login required' });
        const order = ordersAtRequestStart.find(o => o && String(o.id) === String(body.orderId));
        if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
        body.smm_orders = [Object.assign({}, order, { status: 'refunded' })];
        delete body.smm_users;
      }
      if (body.action === 'cancel_order') {
        const auth = getAuth(req);
        if (!auth) return res.status(401).json({ ok: false, error: 'Login required' });
        const order = ordersAtRequestStart.find(o => o && String(o.id) === String(body.orderId));
        if (!order || String(order.userId) !== String(auth.sub)) {
          return res.status(403).json({ ok: false, error: 'Order not found' });
        }
        if (!['cancelled', 'canceled', 'refunded'].includes(order.status)
            && (!['pending', 'processing', 'in_progress'].includes(order.status)
              || order.cancel !== true || order.provOrderId || order.dispatchAttemptedAt)) {
          return res.status(409).json({ ok: false, error: 'This order can no longer be cancelled here' });
        }
        body.smm_orders = [Object.assign({}, order, { status: 'cancelled' })];
        delete body.smm_users; // the stored wallet and cost determine the refund
      }


      // Merge by unique id — this prevents one browser's push from wiping out
      // records another browser already saved (the old "keep longer array"
      // approach caused real data loss whenever two browsers each had
      // similar-sized but different data).
      function mergeById(currentArr, incomingArr) {
        var map = {};
        (currentArr || []).forEach(function (item) { if (item && item.id !== undefined) map[item.id] = item; });
        (incomingArr || []).forEach(function (item) { if (item && item.id !== undefined) map[item.id] = item; });
        return Object.keys(map).map(function (k) { return map[k]; });
      }

      // smm_users needs one thing mergeById's plain "incoming replaces
      // current" can't give it: transactions is itself a growing ledger
      // written from many independent places (a customer's own deposit/
      // withdrawal, a signup bonus, an admin's balance adjustment, an order
      // refund...), and admin.html has ~10 call sites that push the WHOLE
      // smm_users array as a side effect of one unrelated action, using
      // whatever is in that browser's local cache at that moment. Any of
      // those pushes racing a few seconds ahead of the admin's own 30s poll
      // picking up a customer's brand new transaction would — under a plain
      // per-user replace — silently erase that transaction (e.g. a just-
      // granted signup bonus, or a deposit the customer submitted seconds
      // earlier) the moment the stale copy overwrote the user object. Union
      // transactions by their own id instead, so neither side can ever drop
      // an entry the other doesn't know about yet; every other field still
      // takes the incoming value, same as before.
      //
      // That union alone still left one gap: it protects the transaction
      // RECORD, but not the numeric `balance` field, which reconcileBalance
      // is for. An admin browser's cache can sit stale for minutes (it only
      // refreshes on its own 30s poll, or when a page happens to re-render)
      // — a customer's PayPal payment landing in that window, then ANY
      // unrelated admin click (order status, ticket reply, free-likes
      // approval — any of those ~10 call sites) pushes that admin's whole,
      // now-stale smm_users array straight back, including this customer's
      // OLD balance. The transaction itself survives (unioned above), but
      // the balance the admin's browser never knew about is silently
      // discarded — money "vanishes" the next time this user's balance is
      // read, even though its own transaction is still sitting right there
      // in the ledger. Reconcile by adding back the effect of any
      // transaction the incoming push doesn't know about yet, instead of
      // trusting its balance figure outright. Only used for the fully-
      // trusted admin-role merge (see call site below) — the customer-role
      // path already computes balance freshly against this same read on
      // every request via sanitizeCustomerUserWrites, so re-applying this
      // here would double-count.
      function txBalanceDelta(t) {
        if (!t || !t.type) return 0;
        if (t.type === 'deposit') {
          // A PayPal deposit's `amount` is the gross amount paid — what
          // actually landed on the balance is `credit` (amount minus fees,
          // see api/paypal-verify.js). Other deposit-crediting paths don't
          // split the two, so fall back to `amount` if `credit` is absent.
          if (t.status !== 'approved') return 0;
          var c = t.credit !== undefined ? parseFloat(t.credit) : parseFloat(t.amount);
          return c > 0 ? c : 0;
        }
        var amt = parseFloat(t.amount) || 0;
        if (amt <= 0) return 0;
        if (t.type === 'bonus' || t.type === 'refund' || t.type === 'admin_credit') return amt;
        if (t.type === 'withdrawal' || t.type === 'spend' || t.type === 'admin_debit') return -amt;
        return 0; // deposit_pending and anything unrecognized never affect balance
      }
      function mergeUsersById(currentArr, incomingArr, reconcileBalance) {
        var map = {};
        (currentArr || []).forEach(function (item) { if (item && item.id !== undefined) map[item.id] = item; });
        (incomingArr || []).forEach(function (item) {
          if (!item || item.id === undefined) return;
          var existing = map[item.id];
          // GET /api/db strips password+salt from every smm_users record it
          // returns EXCEPT a caller's own, unexpired session (see the
          // smm_users leak fix above) — meaning both admin.html's cache and
          // a logged-in customer's cache of everyone ELSE (and, briefly
          // post-login, even their own record — see auth.html's doLogin(),
          // whose response also has these deleted) routinely holds objects
          // with no password/salt keys at all. This `map[item.id] = item`
          // replace is a FULL object replacement, not a per-field patch —
          // pushing one of those objects back used to silently erase that
          // user's real password+salt server-side, permanently locking
          // them out on their next login. Preserve the server's existing
          // values whenever the incoming item doesn't supply BOTH halves of
          // a genuinely new pair (a real password change always sets salt
          // and password together — see saveProfile()/reset-password.js —
          // so requiring both is never a legitimate rejection).
          if (existing && (item.password === undefined || item.salt === undefined)) {
            item = Object.assign({}, item, { password: existing.password, salt: existing.salt });
          }
          if (existing && Array.isArray(existing.transactions) && Array.isArray(item.transactions)) {
            var incomingTxIds = {};
            item.transactions.forEach(function (t) { if (t && t.id !== undefined) incomingTxIds[t.id] = true; });
            var missedDelta = 0;
            if (reconcileBalance) {
              existing.transactions.forEach(function (t) {
                if (t && t.id !== undefined && !incomingTxIds[t.id]) missedDelta += txBalanceDelta(t);
              });
            }
            var txMap = {};
            existing.transactions.forEach(function (t) { if (t && t.id !== undefined) txMap[t.id] = t; });
            item.transactions.forEach(function (t) { if (t && t.id !== undefined) txMap[t.id] = t; });
            item = Object.assign({}, item, {
              transactions: Object.keys(txMap).map(function (k) { return txMap[k]; })
                .sort(function (a, b) { return (b.id || 0) - (a.id || 0); })
            });
            if (missedDelta !== 0) {
              item.balance = parseFloat(((parseFloat(item.balance) || 0) + missedDelta).toFixed(2));
            }
          }
          map[item.id] = item;
        });
        return Object.keys(map).map(function (k) { return map[k]; });
      }

      // Set below whenever an smm_users write went through the restricted
      // customer path (or was silently dropped for having no valid
      // identity at all) instead of the full admin merge — reported back
      // in the response so a caller that expected admin-level access (an
      // admin.html write, run with a stale pre-token session) can tell its
      // "success" toast was a lie instead of finding out only when the
      // change reappears missing after the next fresh pull.
      let smmUsersRestricted = false;
      let smmUsersAuth = null; // computed once, reused by the re-check right before the write
      // Factored out so it can run twice against two different baselines:
      // once now (against the record read at the top of this request), and
      // once again immediately before the final write if something else
      // wrote in between (see below) — reconcileBalance's per-transaction
      // recovery only works if it's comparing against a baseline that's as
      // fresh as possible.
      let smmUsersAuthDiagnostic = null;
      function computeMergedUsers(baselineUsers) {
        if (!AUTH_CONFIGURED) {
          return { merged: mergeUsersById(baselineUsers, body.smm_users, true), restricted: false };
        }
        smmUsersAuth = smmUsersAuth || getAuth(req);
        if (smmUsersAuth && smmUsersAuth.role === 'admin') {
          return { merged: mergeUsersById(baselineUsers, body.smm_users, true), restricted: false };
        }
        // The secret-fingerprint check already ruled out a mismatched
        // AUTH_JWT_SECRET between processes — capture exactly why THIS
        // token still failed (missing header, bad signature, expired,
        // wrong role) so a server-to-server caller can report it directly
        // instead of the mystery repeating with no way to narrow further.
        smmUsersAuthDiagnostic = smmUsersAuthDiagnostic || diagnoseAuth(req);
        const allowed = sanitizeCustomerUserWrites(body.smm_users, baselineUsers, smmUsersAuth && smmUsersAuth.sub);
        // "restricted" is the signal the client uses to force a re-login
        // (see forceCustomerReauth()/forceAdminReauth()) — it must mean
        // "there was no valid identity to write as at all" (no token,
        // expired, bad signature — see diagnoseAuth() above), NOT merely
        // "this wasn't an admin token". A customer with a perfectly valid,
        // unexpired role:'user' token writing their own record through the
        // narrower self-service rules in sanitizeCustomerUserWrites is
        // completely normal, expected traffic — every such write used to
        // set this true unconditionally, which meant saveCurrentUser()'s
        // own restricted-check forced every logged-in customer back to the
        // login page on essentially their next profile/wallet update.
        return { merged: allowed.length ? mergeUsersById(baselineUsers, allowed) : baselineUsers, restricted: !smmUsersAuth };
      }
      if (body.smm_users && Array.isArray(body.smm_users)) {
        const usersResult = computeMergedUsers(current.smm_users);
        current.smm_users = usersResult.merged;
        smmUsersRestricted = usersResult.restricted;
      }
      if (body.smm_users_delete_id !== undefined) {
        // Deleting a user is admin-only. Previously this had NO auth check at
        // all, so any caller past the public x-db-key gate could erase any
        // customer (and their balance/history) — a data-destruction hole.
        // Gated the same way smm_orders_delete_id already is.
        const delUAuth = AUTH_CONFIGURED ? (smmUsersAuth || getAuth(req)) : null;
        if (!AUTH_CONFIGURED || (delUAuth && delUAuth.role === 'admin')) {
          current.smm_users = (current.smm_users || []).filter(function (u) {
            return String(u.id) !== String(body.smm_users_delete_id);
          });
        }
      }
      // Looks up a service's real per-1000 price from the compressed smm_svc
      // catalog array (see admin.html's syncServicesToPanel(): index 1=svcId,
      // 2=name, 5=provId, 7=price). Prefers the stable svcId+provId pair
      // placeOrder() stamps on every new order — immune to a service's
      // display name drifting — falling back to a name match only for
      // legacy orders that predate those fields.
      function findSvcRow(svcCatalog, item) {
        if (!Array.isArray(svcCatalog)) return null;
        var row = null;
        if (item && item.svcId !== undefined && item.svcId !== '' && item.provId !== undefined && item.provId !== '') {
          row = svcCatalog.find(function (s) { return Array.isArray(s) && String(s[1]) === String(item.svcId) && String(s[5]) === String(item.provId); });
        }
        else if (item) {
          row = svcCatalog.find(function (s) { return Array.isArray(s) && (s[2] === item.svcName || s[2] === item.service || s[2] === item.svc); });
        }
        return row && row[10] !== 0 ? row : null;
      }
      // Restricts an smm_orders push from a plain customer token (or no/
      // invalid token) to only orders that customer could legitimately have
      // caused: creating a brand-new order under their own userId, with its
      // cost re-derived from the real server-side price catalog rather than
      // trusted from the client — closes placing an order for less than its
      // real price outright (separate from the refund-amplification gap
      // already closed below, which stopped a forged cost from being cashed
      // out, but not from being spent as free/underpriced services). Or
      // flipping a small fixed set of safe fields (status -> 'cancelled'
      // pre-dispatch, refillRequested) on an order they already own. Every
      // economically sensitive field on an EXISTING order — cost, qty,
      // service, userId, provOrderId — is frozen to the server's stored
      // value no matter what the client sends. This is what stops "edit my
      // own past order's cost upward, then refund it": settleRefunds only
      // trusts the stored cost and owner, never the client's refund amount.
      function sanitizeCustomerOrderWrites(incoming, currentOrders, subId, svcCatalog) {
        if (subId === undefined || subId === null) return [];
        const currentMap = {};
        (currentOrders || []).forEach(function (o) { if (o && o.id !== undefined) currentMap[o.id] = o; });
        const FINISHED = ['completed', 'cancelled', 'canceled', 'partial', 'refunded'];
        const originalUser = usersAtRequestStart.find(u => u && String(u.id) === String(subId));
        const mergedUser = (current.smm_users || []).find(u => u && String(u.id) === String(subId));
        const oldTxIds = new Set((originalUser && originalUser.transactions || []).map(t => String(t.id)));
        const newSpends = (mergedUser && mergedUser.transactions || []).filter(t => t && t.type === 'spend'
          && !oldTxIds.has(String(t.id)));
        const usedSpends = new Set();
        const out = [];
        const seenNewIds = new Set();
        for (const item of incoming || []) {
          if (!item || item.id === undefined) continue;
          const existing = currentMap[item.id];
          if (!existing) {
            if (String(item.userId) !== String(subId) || seenNewIds.has(String(item.id))) continue;
            const row = findSvcRow(svcCatalog, item);
            const qty = Number(item.qty);
            const claimedCost = Number(item.cost);
            if (!row || !Number.isSafeInteger(qty) || qty < 1 || typeof item.link !== 'string' || !item.link.trim()) continue;
            const free = item.free === true && item.status === 'pending_approval';
            if (free) {
              const platform = item.platform || item.plat;
              const category = String(row[2]) + ' ' + String(row[3]);
              const ref = Number(originalUser.id).toString(36).toUpperCase();
              const inviteAge = 86400000;
              const acceptedFriends = usersAtRequestStart.filter(user => user && String(user.id) !== String(subId)
                && user.status === 'active' && String(user.inviteCode || '').toUpperCase() === ref
                && Date.now() - Date.parse(user.joined) >= inviteAge).length;
              const need = Math.max(1, Number(main.record.smm_general_settings?.['g-fl-friends']) || 5);
              const claimed = Math.max(Number(originalUser.freeLikesClaims) || 0, (currentOrders || []).filter(order =>
                order && order.free === true && String(order.userId) === String(subId)).length);
              const available = Math.floor(acceptedFriends / need) + (Number(originalUser.flVisitUnlocks) || 0) - claimed;
              const recentClaim = (currentOrders || []).some(order => order && order.free === true && String(order.userId) === String(subId)
                && Date.now() - Date.parse(order.date) < inviteAge);
              if (qty !== 100 || claimedCost !== 0 || !['instagram', 'tiktok'].includes(platform)
                  || !category.toLowerCase().includes(platform) || !/\blikes?\b/i.test(category)
                  || available <= 0 || recentClaim || acceptedNewOrders.length) continue;
            } else {
              if (item.free || !['pending', 'processing'].includes(item.status)) continue;
              const price = Number(row[7]);
              if (!Number.isFinite(price) || price <= 0 || qty < Number(row[8] || 1) || (Number(row[9]) > 0 && qty > Number(row[9]))) continue;
              const expected = Math.max(0.0001, Number((price * qty / 1000).toFixed(4)));
              if (!Number.isFinite(claimedCost) || claimedCost <= 0 || claimedCost < expected * 0.9995) continue;
              const debit = newSpends.find(tx => !usedSpends.has(String(tx.id))
                && Math.abs(Number(tx.amount) - claimedCost) < 0.0000001);
              if (!debit) continue;
              usedSpends.add(String(debit.id));
              requiredOrderDebits.push({ userId: subId, id: String(debit.id) });
            }
            seenNewIds.add(String(item.id));
            acceptedNewOrders.push(item.id);
            const order = { ...item, svcId: row[1], provId: row[5], service: row[2], svcName: row[2], svc: row[2],
              qty, cost: claimedCost, free, startCount: 0, remain: qty, date: new Date().toISOString(),
              cancel: !free && row[11] === 1, refill: !free && row[12] === 1 };
            delete order.provOrderId;
            delete order.approvedAt;
            delete order.dispatchFailure;
            if (free) acceptedFreeClaim = order;
            out.push(order);
            continue;
          }
          if (String(existing.userId) !== String(subId)) continue; // not this customer's order
          const next = Object.assign({}, existing);
          if (item.status === 'cancelled' && FINISHED.indexOf(existing.status) === -1
              && existing.cancel === true && !existing.provOrderId && !existing.dispatchAttemptedAt) {
            next.status = 'cancelled';
          }
          if (item.refillRequested === true && !existing.refillRequested) {
            next.refillRequested = true;
          }
          out.push(next);
        }
        return out;
      }
      if (body.smm_orders && Array.isArray(body.smm_orders)) {
        const ordersAuth = AUTH_CONFIGURED ? (smmUsersAuth || getAuth(req)) : null;
        if (!AUTH_CONFIGURED || (ordersAuth && ordersAuth.role === 'admin')) {
          // A plain mergeById replaces a stored order with whatever object
          // arrives under its id — a partial patch ({id, status, ...} with no
          // userId/qty) then wiped the real order and left a half record that
          // matched every customer's "My Orders" filter and crashed it. Keep
          // the stored fields when the incoming copy has no owner, and never
          // create a brand-new order that has no owner at all.
          const _existingById = {};
          (current.smm_orders || []).forEach(function (o) { if (o && o.id !== undefined) _existingById[o.id] = o; });
          const _incomingOrders = body.smm_orders.map(function (o) {
            if (!o || o.id === undefined) return o;
            const ex = _existingById[o.id];
            const noOwner = o.userId === undefined || o.userId === null || o.userId === '';
            if (ex && noOwner) return Object.assign({}, ex, o, { userId: ex.userId });
            if (!ex && noOwner) return null;
            // Browser snapshots created before an incident was stored must
            // not erase the server's dispatch retry/notification guard.
            if (ex && o.dispatchFailure === undefined && ex.dispatchFailure !== undefined) {
              return Object.assign({}, o, { dispatchFailure: ex.dispatchFailure });
            }
            return o;
          }).filter(Boolean);
          current.smm_orders = mergeById(current.smm_orders, _incomingOrders);
        } else {
          // Only pay the extra JSONBin round-trip for the service catalog
          // when there's actually a brand-new order to price-check — a
          // ticket reply or profile save that happens to also re-send the
          // unchanged local orders array shouldn't incur it.
          const requested = body.smm_orders.filter(order => order && order.id !== undefined
            && !ordersAtRequestStart.some(existing => existing && String(existing.id) === String(order.id)));
          const hasNewOrder = requested.length > 0;
          const customer = usersAtRequestStart.find(user => user && String(user.id) === String(ordersAuth?.sub));
          if (hasNewOrder && (!customer || customer.status === 'suspended')) {
            return res.status(403).json({ ok: false, error: 'Order not allowed for this account' });
          }
          if (hasNewOrder && !(Number(customer.balance) > 0)) return insufficientFunds();
          if (hasNewOrder) {
            const requestedTotal = requested.reduce((total, order) => total + Math.max(0, Number(order.cost) || 0), 0);
            if (requestedTotal > Number(customer.balance)) return insufficientFunds();
          }
          let svcCatalogForCheck = null;
          if (hasNewOrder && SVC_BIN_ID) {
            try {
              const svcResult = await readBin(SVC_BIN_ID);
              if (svcResult.ok && svcResult.record.svc_gz) svcCatalogForCheck = base64ToObj(svcResult.record.svc_gz);
              else if (svcResult.ok && svcResult.record.smm_svc) svcCatalogForCheck = svcResult.record.smm_svc;
            } catch (e) { svcCatalogForCheck = null; }
          }
          const allowedOrders = sanitizeCustomerOrderWrites(body.smm_orders, ordersAtRequestStart, ordersAuth && ordersAuth.sub, svcCatalogForCheck);
          if (hasNewOrder && acceptedNewOrders.length !== requested.length) {
            return res.status(422).json({ ok: false, error: 'Order did not meet the service or wallet requirements.' });
          }
          if (allowedOrders.length) current.smm_orders = mergeById(current.smm_orders, allowedOrders);
        }
      }
      if (body.smm_orders_delete_id !== undefined) {
        const delAuth = AUTH_CONFIGURED ? (smmUsersAuth || getAuth(req)) : null;
        if (!AUTH_CONFIGURED || (delAuth && delAuth.role === 'admin')) {
          current.smm_orders = (current.smm_orders || []).filter(function (o) {
            return String(o.id) !== String(body.smm_orders_delete_id);
          });
        }
      }
      if (body.smm_tickets && Array.isArray(body.smm_tickets)) {
        // Provider feedback is server-owned. A redacted customer cache or
        // stale admin view must never erase it on an unrelated ticket push.
        const incomingTickets=body.smm_tickets.map(function(ticket){
          const clean=publicTicket(ticket);
          const existing=(current.smm_tickets||[]).find(t=>String(t.id)===String(ticket.id));
          if(existing){
            ['providerDelivery','providerNote','providerResponse','providerRefillId'].forEach(function(key){
              if(existing[key]!==undefined)clean[key]=existing[key];
            });
          }
          return clean;
        });
        current.smm_tickets = mergeById(current.smm_tickets, incomingTickets);
      }
      // Best-effort, append-only system error log — surfaced on the admin
      // panel's "System Alerts" page so a real backend failure (an order
      // that couldn't be dispatched, a PayPal credit that exhausted every
      // retry) is visible without digging through Telegram history. Capped
      // to the most recent 200 entries so it can't grow the main JSONBin
      // record without bound (see the 100KB-cap notes elsewhere in this
      // file). Diagnostic-only, not security-sensitive — any first-party
      // caller past the shared x-db-key gate above can push an entry.
      let systemAlertNotify;
      if (body.smm_error_log_push && typeof body.smm_error_log_push === 'object') {
        const alert = appendSystemAlert(current.smm_error_log, body.smm_error_log_push);
        current.smm_error_log = alert.entries;
        systemAlertNotify = alert.notify;
      }
      if (body.smm_error_log_resolve && typeof body.smm_error_log_resolve === 'object') {
        const resolveAuth = getAuth(req);
        if (resolveAuth && resolveAuth.role === 'admin') {
          const incident = body.smm_error_log_resolve;
          current.smm_error_log = (current.smm_error_log || []).map(entry => {
            const legacy = String(entry.message || '').match(/Order #([A-Za-z0-9_-]+)/i);
            const orderId = entry.details && entry.details.orderId != null ? entry.details.orderId : legacy && legacy[1];
            return entry.source === incident.source && String(orderId) === String(incident.orderId)
              ? Object.assign({}, entry, { resolvedAt: Date.now() }) : entry;
          });
        }
      }
      // Only the authentication service may append trusted admin login events.
      const auditAuth = body.smm_admin_login_push ? getAuth(req) : null;
      if (auditAuth?.role === 'admin' && auditAuth.sub === 'service' && typeof body.smm_admin_login_push === 'object') {
        const entry = { ...body.smm_admin_login_push, ts: Date.now() };
        current.smm_security_login_log = [entry].concat(current.smm_security_login_log || []).slice(0, 100);
      }
      // Clearing is admin-only — an anonymous caller shouldn't be able to
      // wipe the admin's only visibility into failures happening elsewhere.
      if (body.smm_error_log_clear === true) {
        const clearAuth = AUTH_CONFIGURED ? getAuth(req) : null;
        if (!AUTH_CONFIGURED || (clearAuth && clearAuth.role === 'admin')) {
          current.smm_error_log = [];
        }
      }
      // Payment methods: admin is the single source of truth for everything
      // EXCEPT secrets (clientSecret, secretKey, apiKey, secKey). Those are
      // stripped out of every GET response (see above), so a browser/device
      // that never had the real secret locally — a second device, or the
      // same one after a storage clear — always pushes this array back with
      // those fields blank. A blind overwrite here would let that blank
      // permanently erase the real, previously-configured secret the moment
      // that browser saved ANY unrelated setting. Instead, only replace a
      // secret field when the incoming value is genuinely non-empty;
      // otherwise keep whatever the server already has for that method id.
      if (body.smm_pm && Array.isArray(body.smm_pm)) {
        const prevPm = Array.isArray(current.smm_pm) ? current.smm_pm : [];
        const SECRET_FIELDS = ['clientSecret', 'secretKey', 'apiKey', 'secKey'];
        current.smm_pm = body.smm_pm.map(function (incoming) {
          const prev = prevPm.find(function (p) { return String(p.id) === String(incoming.id); });
          if (!prev) return incoming;
          const merged = Object.assign({}, incoming);
          SECRET_FIELDS.forEach(function (k) {
            if (!merged[k] && prev[k]) merged[k] = prev[k];
          });
          return merged;
        });
      }
      // Same reasoning as smm_pm above: .key is stripped from every GET
      // response, so a browser that never had the real provider API key
      // locally would otherwise wipe it out the moment it saved any
      // unrelated provider change (markup %, name, adding/removing a
      // different provider) — which would silently break order dispatch
      // for every customer, not just one payment method.
      if (body.smm_providers && Array.isArray(body.smm_providers)) {
        const prevProviders = Array.isArray(current.smm_providers) ? current.smm_providers : [];
        current.smm_providers = body.smm_providers.map(function (incoming) {
          const prev = prevProviders.find(function (p) { return String(p.id) === String(incoming.id); });
          if (prev && !incoming.key && prev.key) {
            return Object.assign({}, incoming, { key: prev.key });
          }
          return incoming;
        });
      }
      if (body.smm_bonuses && Array.isArray(body.smm_bonuses)) {
        current.smm_bonuses = body.smm_bonuses;
      }
      if (body.smm_coupons && Array.isArray(body.smm_coupons)) {
        current.smm_coupons = body.smm_coupons;
      }
      if (body.smm_categories && Array.isArray(body.smm_categories)) {
        current.smm_categories = body.smm_categories;
      }
      if (body.smm_panel_cat_order && Array.isArray(body.smm_panel_cat_order)) {
        current.smm_panel_cat_order = body.smm_panel_cat_order;
      }
      if (body.smm_modules && typeof body.smm_modules === 'object') {
        current.smm_modules = body.smm_modules;
      }
      if (body.smm_paypal_processed && Array.isArray(body.smm_paypal_processed)) {
        // Verified-order ledger written by api/paypal-verify.js so a
        // captured PayPal order can never be credited twice.
        current.smm_paypal_processed = body.smm_paypal_processed;
      }
      if (body.smm_admin_creds && typeof body.smm_admin_creds === 'object') {
        const writer = getAuth(req);
        if (writer?.role !== 'admin' || writer.sub !== 'service') {
          return res.status(403).json({ ok:false, error:'Use the authenticated credential-change form' });
        }
        if (body.expectedAdminHash !== undefined && body.expectedAdminHash !== current.smm_admin_creds?.password) {
          return res.status(409).json({ ok:false, error:'Credentials changed. Sign in again.' });
        }
        // Record WHEN and FROM/TO which username the admin credential last
        // changed, so a credential takeover leaves a visible trace (surfaced
        // by ?diag=admin-audit). Only stamp on a real change, not on an
        // identical re-save.
        if (body.smm_admin_creds.username === 'service') return res.status(400).json({ ok:false, error:'Reserved admin username' });
        const _prev = current.smm_admin_creds || {};
        const _prevUser = _prev.username || null;
        const _newUser = body.smm_admin_creds.username || null;
        const _pwChanged = (_prev.password || null) !== (body.smm_admin_creds.password || null);
        if (_prevUser !== _newUser || _pwChanged) {
          current.smm_admin_creds_changed_at = Date.now();
          current.smm_admin_creds_change_log = [{ ts: Date.now(), fromUser: _prevUser, toUser: _newUser, passwordChanged: _pwChanged }]
            .concat(Array.isArray(current.smm_admin_creds_change_log) ? current.smm_admin_creds_change_log : []).slice(0, 20);
        }
        const recoveryEpoch = body.smm_admin_creds.recoveryEpoch || _prev.recoveryEpoch;
        current.smm_admin_creds = {
          username: body.smm_admin_creds.username,
          password: body.smm_admin_creds.password,
          salt: body.smm_admin_creds.salt,
          recoveryEpoch
        };
      }
      if (body.smm_general && typeof body.smm_general === 'object') {
        current.smm_general = body.smm_general;
      }
      if (body.smm_resets && Array.isArray(body.smm_resets)) {
        current.smm_resets = body.smm_resets;
      }
      if (body.smm_ref_visit_queue && Array.isArray(body.smm_ref_visit_queue)) {
        // NOT a single-writer field — the track_ref_visit branch above also
        // pushes new pending entries here independently of the admin panel.
        // A plain overwrite let the admin's browser silently erase a
        // just-arrived pending entry any time it called pushToServer() with
        // a locally stale copy (e.g. right after approving/rejecting a
        // ticket, which has nothing to do with this queue) — the admin
        // panel would then never show "Needs Approval" for a reward that
        // genuinely qualified. Merge by ref instead: the admin's copy wins
        // for refs it knows about (status changes), but any ref that exists
        // only on the server (a brand new pending entry) survives.
        const existingQueue = current.smm_ref_visit_queue || [];
        const mergedQueue = {};
        existingQueue.forEach(function (q) { if (q && q.ref) mergedQueue[q.ref] = q; });
        body.smm_ref_visit_queue.forEach(function (q) { if (q && q.ref) mergedQueue[q.ref] = q; });
        current.smm_ref_visit_queue = Object.keys(mergedQueue).map(function (k) { return mergedQueue[k]; });
      }
      if (body.smm_ref_visit_overrides && typeof body.smm_ref_visit_overrides === 'object') {
        // Admin-set manual visit counts per referral code, applied on top of
        // the real (deduped) visit log below — lets the admin correct a
        // user's displayed/counted progress without touching the raw IP
        // log. Admin is the sole writer, so a plain overwrite is safe.
        current.smm_ref_visit_overrides = body.smm_ref_visit_overrides;
      }
      if (body.smm_tg_bot && typeof body.smm_tg_bot === 'object') {
        current.smm_tg_bot = body.smm_tg_bot;
      }
      if (body.smm_auth_settings && typeof body.smm_auth_settings === 'object') {
        current.smm_auth_settings = body.smm_auth_settings;
      }
      if (body.smm_announcements && Array.isArray(body.smm_announcements)) {
        current.smm_announcements = body.smm_announcements;
      }
      if (body.smm_blog && Array.isArray(body.smm_blog)) {
        current.smm_blog = body.smm_blog;
      }
      if (body.smm_orders_sync && Array.isArray(body.smm_orders_sync)) {
        const syncAuth = getAuth(req);
        if (!AUTH_CONFIGURED || (syncAuth && syncAuth.role === 'admin')) {
          // Merge status patches into stored orders; a stale sync cannot replace
          // their owner/cost or remove orders created since the sweep started.
          const syncById = new Map(body.smm_orders_sync.filter(Boolean).map(o => [String(o.id), o]));
          current.smm_orders = (current.smm_orders || []).map(o => {
            const patch = syncById.get(String(o.id));
            if (!patch) return o;
            const next = Object.assign({}, o);
            ['status', 'remain', 'startCount'].forEach(key => {
              if (patch[key] !== undefined) next[key] = patch[key];
            });
            return next;
          });
        }
      }
      if (body.smm_stuck_orders && Array.isArray(body.smm_stuck_orders)) {
        // Orders the sync-orders retry job couldn't dispatch (bad catalog
        // match, provider out of funds, etc.) — sole writer is that cron,
        // replaced wholesale each run so resolved orders drop off.
        current.smm_stuck_orders = body.smm_stuck_orders;
      }
      if (typeof body.smm_last_daily_content_date === 'string') {
        // Idempotency guard so repeat hits on /api/sync-orders (retries,
        // manual visits, uptime pings — the endpoint has no auth) don't
        // regenerate and re-broadcast blog content multiple times a day.
        current.smm_last_daily_content_date = body.smm_last_daily_content_date;
      }
      if (typeof body.smm_last_autopost_date === 'string') {
        // Same guard, for the daily Facebook/Telegram promo post.
        current.smm_last_autopost_date = body.smm_last_autopost_date;
      }
      if (typeof body.smm_last_bulk_campaign_date === 'string') {
        // Same guard, for the daily bulk-email cron (sole writer).
        current.smm_last_bulk_campaign_date = body.smm_last_bulk_campaign_date;
      }
      if (typeof body.smm_bulk_campaign_cycle_at === 'number') {
        // Marks when the bulk campaign's recipient list was first found
        // fully exhausted (every recipient already emailed) — sole writer
        // is runBulkEmailCampaignJob, which uses this to wait a full week
        // before starting the same list over from the top instead of just
        // stopping forever once everyone's been emailed once. Reset back
        // to 0 the moment that restart actually happens (see
        // smm_bulk_campaign_sent_clear below, sent in the same request),
        // so the NEXT exhaustion starts its own fresh countdown.
        current.smm_bulk_campaign_cycle_at = body.smm_bulk_campaign_cycle_at;
      }
      if (body.smm_bulk_campaign_list && typeof body.smm_bulk_campaign_list === 'object') {
        // The CSV the admin uploaded (recipients + status filter) — sole
        // writer is the admin panel, plain overwrite is fine.
        current.smm_bulk_campaign_list = body.smm_bulk_campaign_list;
      }
      if (body.smm_bulk_campaign_sent_clear === true) {
        // Explicit admin "reset the sent log" action — the one case that
        // must actually clear rather than merge, checked before the merge
        // branch below so a reset always wins even if both were somehow
        // sent together.
        current.smm_bulk_campaign_sent = {};
      } else if (body.smm_bulk_campaign_sent && typeof body.smm_bulk_campaign_sent === 'object') {
        // Two writers: the admin's manual "Send Now" and the daily cron —
        // merge instead of overwrite so neither can erase the other's
        // progress if they happen to run close together.
        current.smm_bulk_campaign_sent = Object.assign({}, current.smm_bulk_campaign_sent || {}, body.smm_bulk_campaign_sent);
      }
      if (body.smm_email_auto_cfg && typeof body.smm_email_auto_cfg === 'object') {
        // Re-engagement email settings (template, thresholds, daily limit) —
        // pushed from the admin panel's Email Automation tab so the weekly
        // server-side cron (sync-orders.js?job=email-campaign) can read them without needing
        // that admin's browser tab to stay open.
        current.smm_email_auto_cfg = body.smm_email_auto_cfg;
      }
      if (body.smm_users_email_log && Array.isArray(body.smm_users_email_log)) {
        // Used by the weekly email-campaign cron job to write back which
        // users were emailed and when, without touching other user fields.
        const logById = {};
        body.smm_users_email_log.forEach(u => { logById[u.id] = u.emailLog; });
        current.smm_users = (current.smm_users || []).map(u =>
          logById[u.id] ? Object.assign({}, u, { emailLog: logById[u.id] }) : u
        );
      }
      // JSONBin has no compare-and-swap — two concurrent requests here each
      // independently read-then-write the WHOLE record, so whichever
      // finishes last simply overwrites the other's changes outright,
      // regardless of any per-field merge logic above (that logic only
      // helps once a request's own baseline already reflects the other
      // write; it can't if both requests read before either one wrote).
      // This is exactly how a PayPal credit that lands correctly can still
      // vanish moments later: this request's own read happened before that
      // credit's write, so from this request's perspective the credit
      // never existed to merge against or reconcile. A real fix needs
      // proper optimistic concurrency (version-checked writes with retry);
      // as a narrow, practical mitigation for the highest-stakes field,
      // re-read and redo the smm_users merge one more time immediately
      // before writing — shrinking the race window from "however long
      // this whole request took" (PayPal's own API round-trip alone can
      // run several seconds) down to the handful of milliseconds between
      // this re-read and the write below.
      if (body.smm_users && Array.isArray(body.smm_users)) {
        const recheck = await readBin(BIN_ID);
        if (recheck.ok && recheck.record && recheck.record.smm_ts !== main.record.smm_ts) {
          const revisedResult = computeMergedUsers(recheck.record.smm_users || []);
          current.smm_users = revisedResult.merged;
          smmUsersRestricted = revisedResult.restricted;
        }
      }

      // ── Non-destructive write guard (anti-mass-deletion) ──────────────────
      // A normal write only ADDS users/orders (a signup, a new order) or
      // removes exactly one row via smm_users_delete_id / smm_orders_delete_id.
      // It must never drop rows in bulk. But JSONBin's documented read-after-
      // write staleness can hand this request a baseline that is already
      // missing rows, and merging additively onto that stale baseline still
      // writes the shrunken set back — permanently deleting everyone who
      // registered since the stale snapshot (exactly the incident this guards
      // against). So right before writing, re-read the freshest server state
      // and re-attach any user/order that exists there but is absent from what
      // we are about to write, except an id this request is explicitly
      // deleting. This makes every write strictly non-destructive; it only
      // ever preserves existing rows, so it cannot itself corrupt anything.
      try {
        const guardRead = await readBin(BIN_ID);
        if (guardRead.ok && guardRead.record) {
          let recoveredUsers = 0, recoveredOrders = 0;
          if (Array.isArray(current.smm_users)) {
            const haveU = {};
            current.smm_users.forEach(function (u) { if (u && u.id !== undefined) haveU[u.id] = true; });
            (guardRead.record.smm_users || []).forEach(function (u) {
              if (!u || u.id === undefined) return;
              if (body.smm_users_delete_id !== undefined && String(u.id) === String(body.smm_users_delete_id)) return;
              if (!haveU[u.id]) { current.smm_users.push(u); recoveredUsers++; }
            });
          }
          if (Array.isArray(current.smm_orders)) {
            const haveO = {};
            current.smm_orders.forEach(function (o) { if (o && o.id !== undefined) haveO[o.id] = true; });
            (guardRead.record.smm_orders || []).forEach(function (o) {
              if (!o || o.id === undefined) return;
              if (body.smm_orders_delete_id !== undefined && String(o.id) === String(body.smm_orders_delete_id)) return;
              if (!haveO[o.id]) { current.smm_orders.push(o); recoveredOrders++; }
            });
          }
          if (recoveredUsers || recoveredOrders) {
            const guardEntry = {
              id: Date.now() + '-guard-' + Math.random().toString(36).slice(2, 6), ts: Date.now(),
              source: 'write-guard',
              message: 'Blocked a shrinking write: re-attached ' + recoveredUsers + ' user(s) and ' + recoveredOrders + ' order(s) that a stale payload would have deleted'
            };
            current.smm_error_log = [guardEntry].concat(Array.isArray(current.smm_error_log) ? current.smm_error_log : []).slice(0, 200);
          }
        }
      } catch (e) { /* best-effort — the guard must never block a legitimate write */ }

      current.smm_ts = Date.now();

      if (requiredOrderDebits.some(debit => {
        const user = (current.smm_users || []).find(item => String(item.id) === String(debit.userId));
        return !user?.transactions?.some(tx => String(tx.id) === debit.id && tx.type === 'spend');
      })) return insufficientFunds();

      if (acceptedFreeClaim) {
        const owner = (current.smm_users || []).find(user => String(user.id) === String(acceptedFreeClaim.userId));
        if (!(Number(owner?.balance) > 0)) return insufficientFunds();
        owner.freeLikesClaims = (Number(owner.freeLikesClaims) || 0) + 1;
        owner.lastClaimAt = acceptedFreeClaim.date;
      }

      settleRefunds(current, ordersAtRequestStart);
      const w2 = await writeBin(BIN_ID, current);
      if (!w2.ok) return res.status(200).json({ diag: 'PUT_MAIN_FAILED', jsonbinStatus: w2.status, jsonbinBodyRaw: w2.raw });

      await flushRefundNotifications(current);
      return res.status(200).json({
        ok: true,
        users: (current.smm_users || []).length,
        systemAlertNotify,
        orders: (current.smm_orders || []).length,
        acceptedNewOrders,
        ts: current.smm_ts,
        smm_users_restricted: smmUsersRestricted,
        // Included whenever a write was restricted so a server-to-server
        // caller (paypal-verify.js) can directly compare "the secret I
        // signed this token with" against "the secret db.js verified it
        // against" in the very same round trip, instead of guessing —
        // see _auth.js's SECRET_FINGERPRINT for why this is safe to expose.
        authSecretFingerprint: smmUsersRestricted ? SECRET_FINGERPRINT : undefined,
        authDiagnostic: smmUsersAuthDiagnostic || undefined
      });
    } catch (e) {
      return res.status(200).json({ diag: 'POST_EXCEPTION', error: e.message });
    } finally {
      if (walletLock) await releaseSupportRequest(walletLock.key, walletLock.owner);
    }
  }

  return res.status(405).json({});
};


