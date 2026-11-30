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

module.exports = { positiveRate, priceUpdates };
