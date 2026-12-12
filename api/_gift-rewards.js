const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { getAuth } = require('./_auth');
const { kvGet, kvSet, kvClaim, kvRelease, KV_ENABLED } = require('./_kv');
const { API_BASE, dbHeaders, fetchInternal } = require('./_dbkey');
const { resolveOrderProvider } = require('./_order-provider');

const KEY = 'live-gift-rewards:v1';
const WINDOW = 120000;
const MIN_COINS = 100;
const handle = /^[a-z0-9_.]{1,30}$/i;
const automatic = () => Boolean(process.env.GIFT_REWARD_SERVICE_ID);
const digest = value => createHash('sha256').update(value).digest();

function ingest(state, event, now) {
  const cutoff = now - 86400000;
  for (const [id, seenAt] of Object.entries(state.seen)) {
    if (seenAt < cutoff) delete state.seen[id];
  }
  const id = digest(event.host + ':' + event.eventId).toString('hex');
  if (state.seen[id]) return;
  state.seen[id] = now;
  const account = event.account.toLowerCase();
  const open = state.queue.find(row => row.account === account && row.status === 'collecting' && row.dueAt > now);
  if (open) open.coins += event.coins;
  else state.queue.push({ id: randomUUID(), account, coins: event.coins, createdAt: now, dueAt: now + WINDOW, status: 'collecting' });
}

function archive(state, row, status, now) {
  state.queue = state.queue.filter(item => item.id !== row.id);
  state.history.unshift({ ...row, status, finishedAt: now });
  state.history = state.history.slice(0, 1000);
}

function advance(state, now) {
  for (const row of state.queue) {
    if (row.status === 'collecting' && row.dueAt <= now && row.coins >= MIN_COINS) {
      row.quantity = row.coins;
      row.status = 'waiting';
    }
    if (row.status === 'sending' && row.attemptAt < now - 60000) row.status = 'review';
  }
  for (const row of state.queue.filter(item => item.status === 'collecting' && item.dueAt <= now)) {
    archive(state, row, 'below_minimum', now);
  }
  const busy = new Set(state.queue.filter(row => ['sending', 'in_progress', 'review'].includes(row.status)).map(row => row.account));
  const next = state.queue.find((row, index) => row.status === 'waiting' && !busy.has(row.account) &&
    !state.queue.slice(0, index).some(earlier => earlier.account === row.account && earlier.status === 'collecting'));
  const checking = state.queue.find(row => row.status === 'in_progress' && (row.nextCheckAt || 0) <= now);
  return { next, checking };
}

async function transaction(change) {
  const lockKey = KEY + ':lock';
  const owner = randomUUID();
  const lock = await kvClaim(lockKey, owner, 15);
  if (!lock.ok || !lock.claimed) throw new Error('Queue is busy');
  try {
    const stored = await kvGet(KEY);
    if (!stored.ok) throw new Error('Queue is unavailable');
    const state = stored.value ? JSON.parse(stored.value) : { queue: [], history: [], seen: {} };
    const result = change(state);
    if (!(await kvSet(KEY, JSON.stringify(state))).ok) throw new Error('Could not save queue');
    return result;
  } finally {
    await kvRelease(lockKey, owner);
  }
}

async function updateRow(id, status, fields) {
  return transaction(state => {
    const row = state.queue.find(item => item.id === id);
    if (!row || row.status !== status) return;
    Object.assign(row, fields);
    if (row.status === 'completed') archive(state, row, 'completed', Date.now());
  });
}

async function providerRequest(provider, form) {
  if (!provider?.url || !provider.key) throw new Error('Provider unavailable');
  const response = await fetch(provider.url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ key: provider.key, ...form }),
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error('Provider unavailable');
  return response.json();
}

async function tick() {
  const response = await fetchInternal(API_BASE + '/api/db', { headers: dbHeaders() });
  if (!response.ok) throw new Error('Catalog unavailable');
  const db = await response.json();
  if (db.diag || !Array.isArray(db.smm_svc)) throw new Error('Catalog unavailable');
  const service = db.smm_svc.find(row => String(row[0]) === process.env.GIFT_REWARD_SERVICE_ID
    && row[10] !== 0 && /tiktok/i.test(row[2] + ' ' + row[3]) && /followers?/i.test(row[2] + ' ' + row[3]));
  const now = Date.now();
  const { next, checking } = await transaction(state => {
    const { next, checking } = advance(state, now);
    if (checking) checking.nextCheckAt = now + 30000;
    if (next && service) {
      if (next.quantity < Number(service[8]) || next.quantity > Number(service[9])) {
        next.status = 'review';
        next.issue = 'Quantity outside the configured service limits';
      } else {
        Object.assign(next, { status: 'sending', attemptAt: now, providerId: service[5] });
      }
    }
    return { next: next?.status === 'sending' ? next : null, checking };
  });
  const providers = db.smm_providers || [];
  if (checking) {
    const provider = resolveOrderProvider(providers, checking.providerId);
    const result = await providerRequest(provider, { action: 'status', order: checking.providerOrderId }).catch(() => null);
    const status = String(result?.status || '').toLowerCase();
    if (status === 'completed') await updateRow(checking.id, 'in_progress', { status: 'completed' });
    else if (['partial', 'canceled', 'cancelled', 'failed', 'refunded'].includes(status)) {
      await updateRow(checking.id, 'in_progress', { status: 'review', issue: 'Provider reported ' + status });
    }
  }
  if (next) {
    const provider = resolveOrderProvider(providers, next.providerId);
    const result = await providerRequest(provider, {
      action: 'add', service: service[1], quantity: next.quantity,
      link: 'https://www.tiktok.com/@' + next.account
    }).catch(() => null);
    const reference = result?.order == null ? '' : String(result.order);
    if (/^[A-Za-z0-9_-]{1,80}$/.test(reference)) {
      await updateRow(next.id, 'sending', { status: 'in_progress', providerOrderId: reference });
    } else {
      await updateRow(next.id, 'sending', { status: 'review', issue: 'Provider order not confirmed' });
    }
  }
  return { ok: true, serviceReady: Boolean(service) };
}

async function giftRewards(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const key = process.env.GIFT_REWARD_BRIDGE_SECRET;
  const header = req.headers.authorization || '';
  const bridge = Boolean(key && key.length >= 32 && timingSafeEqual(digest(header), digest('Bearer ' + key)));
  const admin = getAuth(req)?.role === 'admin';
  if (!bridge && !admin) return res.status(403).json({ ok: false, error: 'Authorization required' });
  if (!KV_ENABLED) return res.status(503).json({ ok: false, error: 'Queue storage unavailable' });
  try {
    if (req.method === 'GET') {
      const current = await kvGet(KEY);
      if (!current.ok) throw new Error('Queue is unavailable');
      const data = current.value ? JSON.parse(current.value) : { queue: [], history: [] };
      return res.status(200).json({ ok: true, automatic: automatic(), queue: data.queue, history: data.history });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    if (bridge && body.action === 'gift') {
      const now = Date.now();
      if (!handle.test(body.account || '') || !handle.test(body.host || '') ||
          body.host.toLowerCase() !== (process.env.GIFT_REWARD_TIKTOK_HOST || '').toLowerCase() ||
          typeof body.eventId !== 'string' || !body.eventId || body.eventId.length > 100 ||
          !Number.isSafeInteger(body.coins) || body.coins < 1 || body.coins > 1000000) {
        return res.status(400).json({ ok: false, error: 'Invalid gift event' });
      }
      await transaction(state => ingest(state, body, now));
      return res.status(200).json({ ok: true });
    }
    if (bridge && body.action === 'tick') return res.status(200).json(await tick());
    if (admin && ['bonus', 'approve_bonus'].includes(body.action)) {
      const outcome = await transaction(state => {
        if (body.action === 'bonus') {
          const source = [...state.queue, ...state.history].find(row => row.id === body.id && row.coins >= MIN_COINS);
          if (!source || !Number.isSafeInteger(body.quantity) || body.quantity < 1 || body.quantity > 1000000) return false;
          state.queue.push({ id: randomUUID(), account: source.account, quantity: body.quantity, status: 'awaiting_approval', createdAt: Date.now(), bonusFor: source.id });
          return true;
        }
        const bonus = state.queue.find(row => row.id === body.id && row.status === 'awaiting_approval');
        if (!bonus) return false;
        bonus.status = 'waiting';
        bonus.approvedAt = Date.now();
        return true;
      });
      return res.status(outcome ? 200 : 409).json(outcome ? { ok: true } : { ok: false, error: 'Bonus could not be updated' });
    }
    return res.status(403).json({ ok: false, error: 'Action not authorized' });
  } catch (_) {
    return res.status(503).json({ ok: false, error: 'Reward queue temporarily unavailable' });
  }
}

module.exports = { giftRewards, ingest, advance, archive };
