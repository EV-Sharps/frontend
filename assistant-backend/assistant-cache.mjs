import { compactDue } from './assistant-due.mjs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const indexes = new WeakMap();
const normalize = value => String(value ?? '').trim().toLowerCase();
const oddsFields = ['player', 'prop', 'team', 'game', 'dt', 'handicap', 'under', 'ouIdx', 'bookOdds',
  'liquidity', 'blurred', 'circa_blurred', 'hitRates', 'hitRate', 'hitRateLYR', 'hitRateCareer'];

function compactOdds(feed) {
  if (!Array.isArray(feed.data)) throw new Error('Invalid odds snapshot');
  return { updated: feed.updated, times: feed.times, data: feed.data.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid odds row');
    return { ...Object.fromEntries(oddsFields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]])),
      ...compactDue(row) };
  }) };
}

function indexOdds(feed) {
  const index = Object.fromEntries(['prop', 'player', 'game', 'handicap'].map(field => [field, new Map()]));
  for (const row of feed.data) {
    if (!row || typeof row !== 'object') throw new Error('Invalid odds row');
    for (const [field, values] of Object.entries(index)) {
      const key = field === 'handicap' ? String(Number(row[field])) : normalize(row[field]);
      if (!values.has(key)) values.set(key, []);
      values.get(key).push(row);
    }
  }
  indexes.set(feed, index);
}

export function selectOddsRows(feed, { prop, player, game, line } = {}) {
  const index = indexes.get(feed), candidates = [feed.data];
  if (index) {
    if (prop) candidates.push(index.prop.get(normalize(prop)) || []);
    if (game) candidates.push(index.game.get(normalize(game)) || []);
    if (line != null) candidates.push(index.handicap.get(String(Number(line))) || []);
    if (player) candidates.push([...index.player].filter(([key]) => key.includes(normalize(player))).flatMap(([, rows]) => rows));
  }
  const smallest = candidates.reduce((a, b) => a.length <= b.length ? a : b);
  return smallest.filter(row => (!prop || normalize(row.prop) === normalize(prop))
    && (!player || normalize(row.player).includes(normalize(player)))
    && (!game || normalize(row.game) === normalize(game))
    && (line == null || Number(row.handicap) === Number(line)));
}

export function createSnapshotReader({ getEV, getSnapshotMetadata, decode = gunzipSync,
  maxBytes = 64 * 1024 * 1024, maxEntries = 16 } = {}) {
  if (![maxBytes, maxEntries].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid decoded cache limits');
  const cache = new Map(), pending = new Map();
  let retained = 0, decodes = 0, hits = 0;
  const remove = key => { retained -= cache.get(key).weight; cache.delete(key); };
  async function read({ request, expected, kind, digest, signal, prepare }) {
    signal?.throwIfAborted();
    // Do not attach one user's abort signal to work shared with other users.
    const key = expected;
    if (!pending.has(key)) pending.set(key, (async () => {
      const snapshot = await getEV(request), metadata = getSnapshotMetadata(snapshot);
      if (metadata?.dataset !== expected || !Number.isFinite(Date.parse(metadata.version))) throw new Error('Wrong or unavailable snapshot');
      const old = cache.get(key);
      if (old?.info.version === metadata.version) {
        hits++; cache.delete(key); cache.set(key, old); return old;
      }
      if (old && Date.parse(old.info.version) > Date.parse(metadata.version)) throw new Error('Snapshot version moved backwards');
      if (snapshot.byteLength > 16 * 1024 * 1024) throw new Error('Compressed snapshot exceeds limit');
      // NFL feeds exceed 32 MiB because they include logs/charts. Bound decoding,
      // then discard those fields before indexing and retaining the odds snapshot.
      const decoded = decode(snapshot, { maxOutputLength: 128 * 1024 * 1024 });
      decodes++;
      if (digest && createHash('sha256').update(decoded).digest('hex') !== digest) throw new Error('History part digest mismatch');
      let data = JSON.parse(decoded.toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid snapshot object');
      if (kind === 'odds') data = compactOdds(data);
      if (prepare) data = prepare(data);
      if (kind === 'odds') {
        if (!Array.isArray(data.data)) throw new Error('Invalid odds snapshot');
        indexOdds(data);
      }
      const info = Object.freeze({ dataset: expected, version: metadata.version, published_at: metadata.publishedAt || metadata.version });
      Object.defineProperty(data, 'snapshot', { value: info, enumerable: false });
      // Budget conservatively for parsed objects and index references, not just gzip bytes.
      const compact = kind === 'odds' || kind === 'research';
      const retainedBytes = compact ? Buffer.byteLength(JSON.stringify(data)) : decoded.byteLength;
      const weight = retainedBytes * 4 + (compact ? data.data.length * 128 : 0);
      const entry = { data, info, weight };
      if (old) remove(key);
      if (maxEntries && weight <= maxBytes) {
        while (cache.size >= maxEntries || retained + weight > maxBytes) remove(cache.keys().next().value);
        cache.set(key, entry); retained += weight;
      }
      return entry;
    })().finally(() => pending.delete(key)));
    const result = await pending.get(key);
    signal?.throwIfAborted();
    return result.data;
  }
  return { read, stats: () => ({ entries: cache.size, estimated_bytes: retained, decodes, hits }),
    clear: () => { cache.clear(); retained = 0; } };
}

export function stableKey(value) {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableKey(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function createResultCache({ maxEntries = 128, maxBytes = 2 * 1024 * 1024, now = Date.now } = {}) {
  const entries = new Map(); let bytes = 0;
  const remove = key => { bytes -= entries.get(key).bytes; entries.delete(key); };
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (now() >= entry.expires) { remove(key); return null; }
      entries.delete(key); entries.set(key, entry);
      return structuredClone(entry.value);
    },
    set(key, value, expires) {
      const size = Buffer.byteLength(JSON.stringify(value));
      if (size > maxBytes || !maxEntries || expires <= now()) return;
      if (entries.has(key)) remove(key);
      while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value);
      entries.set(key, { value: structuredClone(value), bytes: size, expires }); bytes += size;
    },
    stats: () => ({ entries: entries.size, bytes }),
  };
}
