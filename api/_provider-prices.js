'use strict';

function positiveRate(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function priceUpdates(catalog, observations) {
  const rates = new Map(observations.map(([providerId, serviceId, rate, markup]) =>
    [JSON.stringify([String(providerId), String(serviceId)]), { rate: positiveRate(rate), markup }]));
  const changes = [];
  const rows = catalog.map(row => {
    if (!Array.isArray(row) || !row[5] || !row[1]) return row;
    const upstream = rates.get(JSON.stringify([String(row[5]), String(row[1])]));
    if (!upstream?.rate) return row;

    const previousRate = positiveRate(row[6]);
    if (previousRate === upstream.rate) return row;
    const previousPrice = positiveRate(row[7]);
    const multiplier = previousRate && previousPrice
      ? previousPrice / previousRate
      : 1 + upstream.markup / 100;
    const price = Number((upstream.rate * multiplier).toFixed(4));
    if (!positiveRate(price)) return row;

    const updated = row.slice();
    updated[6] = upstream.rate;
    updated[7] = price;
    changes.push({
      id: row[0], name: row[2], provider: row[4],
      previousRate, rate: upstream.rate, previousPrice, price
    });
    return updated;
  });
  return { rows, changes };
}

const RELIABLE_SMM_URL = 'https://reliablesmm.com/api/v2';

function catalogText(value, limit) {
  // Legacy catalog views interpolate text into HTML and quoted attributes.
  const substitutions = { '<': '＜', '>': '＞', '"': '＂', "'": '’', '&': '＆', '\\': '＼', '`': '｀' };
  return typeof value === 'string'
    ? value.trim().slice(0, limit).replace(/[<>"'&\\`]/g, character => substitutions[character]).replace(/[\x00-\x1f\x7f]/g, ' ')
    : '';
}

function normalizeProviderService(service) {
  const id = String(service?.service ?? service?.id ?? '');
  const rate = positiveRate(service?.rate);
  const name = catalogText(service?.name, 300);
  const min = Number(service?.min);
  const max = Number(service?.max);
  if (!/^\d{1,20}$/.test(id) || !name || !rate ||
      !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min) return null;
  const enabled = value => [true, 1, '1', 'true'].includes(value) ? 1 : 0;
  return [id, name, catalogText(service.category, 180) || 'Other', rate, min, max,
    enabled(service.cancel), enabled(service.refill), catalogText(service.type, 80)];
}

function syncReliableCatalog(catalog, feed, snapshot, startedAt) {
  const providerId = String(feed.id);
  const previous = new Map(snapshot?.providerId === providerId ? snapshot.entries : []);
  const baseline = snapshot?.providerId !== providerId;
  const services = new Map(feed.services.map(service => [service[0], service]));
  const existing = new Set(catalog.filter(row => String(row[5]) === providerId).map(row => String(row[1])));
  const localIds = new Set(catalog.map(row => String(row[0])));
  let nextId = startedAt;
  let metadataChanged = 0;
  let added = 0;
  const moved = [];
  const retained = [];
  const changedUpstream = id => !baseline && previous.get(id) !== JSON.stringify(services.get(id));
  for (const row of catalog) {
    const id = String(row[1]);
    const upstream = String(row[5]) === providerId && services.get(id);
    if (!upstream) {
      retained.push(row);
      continue;
    }
    const changed = row[8] !== upstream[4] || row[9] !== upstream[5] ||
      row[11] !== upstream[6] || row[12] !== upstream[7];
    const updated = changed
      ? [...row.slice(0, 8), upstream[4], upstream[5], row[10], upstream[6], upstream[7], ...row.slice(13)]
      : row;
    if (changed) metadataChanged++;
    (changed || changedUpstream(id) ? moved : retained).push(updated);
  }
  const imported = [];
  for (const [id, service] of services) {
    const [, name, category, rate, min, max, cancel, refill] = service;
    if (!existing.has(id) && changedUpstream(id)) {
      const price = Number((rate * (1 + feed.markup / 100)).toFixed(4));
      if (positiveRate(price)) {
        while (localIds.has(String(nextId))) nextId++;
        imported.push([nextId++, id, name, category, feed.name, feed.id, rate, price, min, max, 1, cancel, refill]);
        added++;
      }
    }
    previous.set(id, JSON.stringify(service));
  }
  return {
    rows: imported.concat(moved, retained), added, metadataChanged, reordered: moved.length > 0,
    snapshot: { providerId, observedAt: startedAt, entries: [...previous] }
  };
}

module.exports = { positiveRate, priceUpdates, RELIABLE_SMM_URL, normalizeProviderService, syncReliableCatalog };
