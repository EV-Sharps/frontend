import { gunzipSync } from 'node:zlib';

const BOOKS = new Set(['nv', 'kal', 'px']);
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_GZIP_BYTES = 16 * 1024 * 1024;
const MAX_GAMES = 100;
const MAX_PLAYERS = 100;
const ORDER_FIELDS = ['probability', 'odds', 'stake_usd', 'opposite_odds',
  'opposite_stake_usd', 'contracts', 'payout_usd'];
const DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const own = (value, key) => Object.hasOwn(value, key) ? value[key] : undefined;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 200) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);

function timestamp(value) {
  if (!text(value, 64) || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  return Date.parse(value);
}

function easternDate(value) {
  return DATE.format(new Date(value));
}

function readSnapshot(buffer) {
  if (buffer.length > MAX_GZIP_BYTES) throw new Error('Depth snapshot too large');
  const payload = JSON.parse(gunzipSync(buffer, { maxOutputLength: MAX_JSON_BYTES }).toString('utf8'));
  if (!object(payload) || payload.schemaVersion !== 1 || !object(payload.times) ||
      Object.keys(payload.times).length > MAX_GAMES || !object(payload.data) ||
      Object.keys(payload.data).some(book => !BOOKS.has(book))) {
    throw new Error('Invalid depth snapshot');
  }
  for (const games of Object.values(payload.data)) {
    if (!object(games) || Object.keys(games).length > MAX_GAMES ||
        Object.values(games).some(players => !object(players) || Object.keys(players).length > MAX_PLAYERS)) {
      throw new Error('Invalid depth index');
    }
  }
  return { payload, entries: new Map() };
}

function readEntry(value, book) {
  if (!object(value) || value.schema_version !== 1 || !text(value.market_id) ||
      (value.event_id != null && !text(value.event_id)) ||
      ![value.updated, value.expires_at, value.starts_at].every(v => Number.isFinite(timestamp(v))) ||
      !Array.isArray(value.sides) || value.sides.length !== 2 ||
      new Set(value.sides.map(side => side?.side)).size !== 2) {
    throw new Error('Invalid depth entry');
  }
  const sides = value.sides.map(side => {
    if (!object(side) || !['over', 'under'].includes(side.side) || !text(side.label, 100) ||
        !text(side.outcome_id) || typeof side.truncated !== 'boolean' ||
        !Array.isArray(side.orders) || side.orders.length > (book === 'nv' ? 20 : 100)) {
      throw new Error('Invalid depth side');
    }
    const orders = side.orders.map(order => {
      if (!object(order)) throw new Error('Invalid depth order');
      const clean = {};
      for (const field of ORDER_FIELDS) {
        if (field === 'contracts' && !Object.hasOwn(order, field)) continue;
        const v = order[field];
        if (!((typeof v === 'number' && Number.isFinite(v)) ||
            (typeof v === 'string' && v.length > 0 && v.length <= 100 && /^[+-]?\d+(?:\.\d+)?$/.test(v)))) {
          throw new Error('Invalid depth value');
        }
        clean[field] = v;
      }
      return clean;
    });
    return { side: side.side, label: side.label, outcome_id: side.outcome_id, orders, truncated: side.truncated };
  });
  return { schema_version: 1, market_id: value.market_id, event_id: value.event_id ?? null,
    updated: value.updated, expires_at: value.expires_at, starts_at: value.starts_at, sides };
}

function isCurrent(entry, expected, book, now) {
  const observed = timestamp(entry.updated), expires = timestamp(entry.expires_at), starts = timestamp(entry.starts_at);
  const maxAge = 15 * 60 * 1000;
  return Number.isFinite(now) && observed <= now && observed < starts && expires > observed &&
    expires <= starts && now - observed <= maxAge && expires > now && starts > now && expected > now &&
    easternDate(starts) === easternDate(expected) && Math.abs(expected - starts) <= 20 * 60 * 1000 &&
    entry.sides.some(side => side.orders.length > 0);
}

export { readSnapshot as readDepthSnapshot, readEntry as readDepthEntry, isCurrent as depthIsCurrent };

export function registerATGSDepthRoute(app, {
  getTier, getEV, getSnapshotMetadata, dev = false, freeTier = 'free', now = Date.now,
}) {
  // Retain only the current full and free buffers per sport, with separate decoded indexes.
  // Old snapshots are never used to satisfy a newer row or another access tier.
  const parsed = new Map();
  const markets = [
    { route: '/api/atgs-depth', props: 'atgs_depth', sport: 'nhl', label: 'ATGS' },
    { route: '/api/homers-depth', props: 'homers_depth', sport: 'mlb', label: 'Home run' },
    { route: '/api/attd-depth', props: 'attd_depth', sport: 'nfl', label: 'Touchdown' },
  ];
  for (const { route, props, sport, label } of markets) app.get(route, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const { book, game, player, start } = req.query || {};
    const expected = timestamp(start);
    const gamePattern = sport === 'mlb' ? /^[a-z]{2,4}(-gm2)? @ [a-z]{2,4}\1$/ : /^[a-z]{2,4} @ [a-z]{2,4}$/;
    if (!BOOKS.has(book) || !text(game, 80) || !gamePattern.test(game) ||
        !text(player, 160) || !Number.isFinite(expected)) {
      return res.status(400).json({ error: 'A valid book, game, player, and start are required.' });
    }
    try {
      // Match /api/atgs, /api/ev and /api/tds: DEV sees full data; only FREE uses filtered data.
      const tier = await getTier(req.headers?.authorization);
      const free = !dev && tier === freeTier;
      const dataset = free ? `${props}_free` : props;
      const buffer = await getEV({ props, free });
      if (!Buffer.isBuffer(buffer) || getSnapshotMetadata(buffer)?.dataset !== dataset) {
        return res.status(503).json({ error: `${label} depth has not been published yet.` });
      }
      let cached = parsed.get(dataset);
      if (!cached || cached.buffer !== buffer) {
        parsed.delete(dataset);
        cached = { buffer, ...readSnapshot(buffer) };
        parsed.set(dataset, cached);
      }
      const unavailable = () => res.status(404).json({ error: 'Depth is unavailable for this selection. Refresh the table.' });
      if (timestamp(own(cached.payload.times, game)) !== expected) return unavailable();
      const games = own(cached.payload.data, book);
      const players = games && own(games, game);
      const entry = players && own(players, player);
      if (!entry) return unavailable();
      const key = JSON.stringify([book, game, player]);
      if (!cached.entries.has(key)) cached.entries.set(key, readEntry(entry, book));
      const clean = cached.entries.get(key);
      if (!isCurrent(clean, expected, book, now())) return unavailable();
      return res.json({ schemaVersion: 1, ...(sport === 'nhl' ? {} : { sport }), book, game, player, start: own(cached.payload.times, game), entry: clean });
    } catch (_) {
      return res.status(503).json({ error: `${label} depth is temporarily unavailable. Try again.` });
    }
  });
}
