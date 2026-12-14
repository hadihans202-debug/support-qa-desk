import { createHash } from 'node:crypto';

function orderKey(seed, identifier) {
  return createHash('sha256').update(seed + '|' + identifier).digest('hex');
}

export function weeklySeed(timestamp) {
  const date = new Date(timestamp);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

export function coverageSample(rows, limit, seed) {
  const strata = new Map();
  for (const row of rows) {
    const group = row.channel + '/' + row.promptVersion;
    if (!strata.has(group)) strata.set(group, []);
    strata.get(group).push({ row, key: orderKey(seed, row.id) });
  }
  const buckets = [...strata.entries()].map(([key, entries]) => ({
    key: orderKey(seed, key),
    entries: entries.sort((a, b) => a.key.localeCompare(b.key)),
  })).sort((a, b) => a.key.localeCompare(b.key));
  const chosen = [];
  for (let round = 0; chosen.length < limit; round++) {
    const before = chosen.length;
    for (const bucket of buckets) {
      if (round < bucket.entries.length) chosen.push(bucket.entries[round].row);
      if (chosen.length === limit) break;
    }
    if (chosen.length === before) break;
  }
  return chosen;
}
