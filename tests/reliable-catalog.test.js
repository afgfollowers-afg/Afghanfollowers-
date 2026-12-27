'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { normalizeProviderService, priceUpdates, syncReliableCatalog } = require('../api/_provider-prices');

const service = (id, fields = {}) => normalizeProviderService({
  service: id, name: 'TikTok Followers', category: 'TikTok', rate: '1.00',
  min: '10', max: '1000', refill: true, ...fields
});
const feed = (...services) => ({ id: 8, name: 'ReliableSMM', markup: 20, services });

test('baseline refreshes linked items and later scans import only new or changed items', () => {
  const local = [100, '1', 'Custom name', 'Custom category', 'ReliableSMM', 8, 1, 1.5, 5, 1000, 0, 0, 0];
  const other = [200, '1', 'Other provider', 'TikTok', 'Other', 9, 1, 1, 5, 1000, 1, 0, 0];
  const baseline = syncReliableCatalog([local, other], feed(service(1), service(2), service(4)), null, 300);
  assert.equal(baseline.added, 0);
  assert.equal(baseline.metadataChanged, 1);

  const prices = priceUpdates(baseline.rows, [['8', '1', 2, 20]]);
  const nextFeed = feed(service(1, { rate: '2' }), service(2), service(3, { cancel: '1' }),
    service(4, { max: '2000' }));
  const next = syncReliableCatalog(prices.rows, nextFeed, baseline.snapshot, 301);
  assert.equal(next.added, 2);
  assert.deepEqual(next.rows.map(row => row[0]), [301, 302, 100, 200]);
  assert.deepEqual(next.rows[0], [301, '3', 'TikTok Followers', 'TikTok', 'ReliableSMM', 8, 1, 1.2, 10, 1000, 1, 1, 1]);
  assert.deepEqual(next.rows[2], [100, '1', 'Custom name', 'Custom category', 'ReliableSMM', 8, 2, 3, 10, 1000, 0, 0, 1]);
  assert.deepEqual(next.rows[3], other);

  const repeat = syncReliableCatalog(next.rows, nextFeed, next.snapshot, 302);
  assert.equal(repeat.added, 0);
  assert.deepEqual(repeat.rows, next.rows);

  const missing = syncReliableCatalog(next.rows, feed(service(1)), next.snapshot, 303);
  assert.equal(missing.rows.length, next.rows.length);
  assert.equal(missing.snapshot.entries.length, 4);
});

test('rejects invalid provider data and makes catalog text safe for legacy views', () => {
  assert.equal(service('unexpected'), null);
  assert.equal(service(1, { rate: 0 }), null);
  assert.equal(service(1, { max: -1 }), null);
  const normalized = service(1, { name: '<img onerror="x">', category: "TikTok's & more" });
  assert.doesNotMatch(normalized[1], /[<>"]/);
  assert.doesNotMatch(normalized[2], /['&]/);
});
