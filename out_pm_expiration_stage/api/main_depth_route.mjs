import { gunzipSync } from 'node:zlib';

const SPORTS = new Set(['nhl', 'nba', 'nfl', 'mlb', 'ncaaf', 'wnba']);
const BOOKS = new Set(['nv', 'kal', 'px']);
const PROPS = new Set(['ml', 'spread', 'total', 'away_total', 'home_total']);
const MAX_GZIP_BYTES = 16 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_GAMES = 500;
const MAX_LINES = 200;
const MAX_AGE = 15 * 60 * 1000;
const ORDER_FIELDS = ['probability', 'odds', 'stake_usd', 'opposite_odds',
  'opposite_stake_usd', 'payout_usd', 'contracts'];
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

function canonicalLine(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (!/^[+-]?\d+(?:\.\d{1,6})?$/.test(String(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= 10000 ? String(number) : null;
}

function validGame(value, sport) {
  if (!text(value, 160) || !/^[a-z0-9][a-z0-9 .&'()-]{0,70} @ [a-z0-9][a-z0-9 .&'()-]{0,70}$/.test(value)) return false;
  const teams = value.split(' @ ');
  if (teams.some(team => /-gm\d/.test(team))) {
    return sport === 'mlb' && teams.every(team => /^[a-z]{2,4}-gm2$/.test(team));
  }
  return teams[0] !== teams[1];
}

function readSnapshot(buffer, sport) {
  if (buffer.length > MAX_GZIP_BYTES) throw new Error('Depth snapshot too large');
  const payload = JSON.parse(gunzipSync(buffer, { maxOutputLength: MAX_JSON_BYTES }).toString('utf8'));
  if (!object(payload) || payload.schemaVersion !== 1 || payload.sport !== sport ||
      !object(payload.times) || Object.keys(payload.times).length > MAX_GAMES ||
      !object(payload.data) || Object.keys(payload.data).some(book => !BOOKS.has(book))) {
    throw new Error('Invalid main depth snapshot');
  }
  for (const games of Object.values(payload.data)) {
    if (!object(games) || Object.keys(games).length > MAX_GAMES) throw new Error('Invalid main depth games');
    for (const props of Object.values(games)) {
      if (!object(props) || Object.keys(props).some(prop => !PROPS.has(prop))) throw new Error('Invalid main depth props');
      for (const lines of Object.values(props)) {
        if (!object(lines) || Object.keys(lines).length > MAX_LINES ||
            Object.keys(lines).some(line => canonicalLine(line) !== line)) throw new Error('Invalid main depth lines');
      }
    }
  }
  return { payload, entries: new Map() };
}

function orderNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.length <= 100 &&
      /^[+-]?\d+(?:\.\d+)?$/.test(value))) return NaN;
  return Number(value);
}

function readEntry(value, book, prop, line) {
  if (!object(value) || value.schema_version !== 1 || value.prop !== prop ||
      canonicalLine(value.line) !== line || !text(value.market_id) ||
      (value.event_id != null && !text(value.event_id)) ||
      ![value.updated, value.expires_at, value.starts_at].every(v => Number.isFinite(timestamp(v))) ||
      !Array.isArray(value.sides) || value.sides.length !== 2 ||
      new Set(value.sides.map(side => side?.side)).size !== 2) throw new Error('Invalid main depth entry');
  const allowedSides = prop === 'ml' || prop === 'spread' ? ['away', 'home'] : ['over', 'under'];
  const sides = value.sides.map(side => {
    if (!object(side) || !allowedSides.includes(side.side) || !text(side.label, 100) ||
        !text(side.outcome_id) || typeof side.truncated !== 'boolean' ||
        !Array.isArray(side.orders) || side.orders.length > (book === 'nv' ? 20 : 100)) {
      throw new Error('Invalid main depth side');
    }
    const orders = side.orders.map(order => {
      if (!object(order)) throw new Error('Invalid main depth order');
      const clean = {};
      for (const field of ORDER_FIELDS) {
        if (field === 'contracts' && !Object.hasOwn(order, field)) continue;
        const number = orderNumber(order[field]);
        if (!Number.isFinite(number) || Math.abs(number) > 1e12 ||
            (field === 'probability' ? number <= 0 || number >= 1 :
              field === 'odds' || field === 'opposite_odds' ? Math.abs(number) < 100 : number < 0)) {
          throw new Error('Invalid main depth value');
        }
        clean[field] = order[field];
      }
      return clean;
    });
    return { side: side.side, label: side.label, outcome_id: side.outcome_id, orders, truncated: side.truncated };
  });
  return { schema_version: 1, market_id: value.market_id, event_id: value.event_id ?? null,
    prop, line, updated: value.updated, expires_at: value.expires_at, starts_at: value.starts_at, sides };
}

function current(entry, expected, now) {
  const observed = timestamp(entry.updated), expires = timestamp(entry.expires_at), starts = timestamp(entry.starts_at);
  return Number.isFinite(now) && observed <= now && observed < starts && expires > observed &&
    expires <= starts && now - observed <= MAX_AGE && expires > now && starts > now && expected > now &&
    DATE.format(new Date(starts)) === DATE.format(new Date(expected)) &&
    Math.abs(expected - starts) <= 20 * 60 * 1000 && entry.sides.some(side => side.orders.length > 0);
}

export { readSnapshot as readDepthSnapshot, readEntry as readDepthEntry, current as depthIsCurrent };

export function registerMainDepthRoute(app, {
  getTier, getEV, getSnapshotMetadata, dev = false, trial = false, sharpTier = 'sharp', now = Date.now,
}) {
  // Only the current buffer for each sport is retained. Decode entries on demand;
  // expiry and kickoff are always checked again after the decoded-cache lookup.
  const parsed = new Map();
  app.get('/api/main-depth', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const { sport, book, game, prop, line: rawLine, start } = req.query || {};
    const line = typeof rawLine === 'string' ? canonicalLine(rawLine) : null;
    const expected = timestamp(start);
    if (!SPORTS.has(sport) || !BOOKS.has(book) || !PROPS.has(prop) || !validGame(game, sport) ||
        line === null || !Number.isFinite(expected) || (prop === 'ml' && line !== '0.5') ||
        (prop.endsWith('total') && Number(line) < 0)) {
      return res.status(400).json({ error: 'A valid sport, book, game, prop, line, and start are required.' });
    }
    try {
      if (!dev && !trial) {
        if (!req.headers?.authorization) return res.status(401).json({ error: 'Sign in to view main line depth.' });
        if (await getTier(req.headers.authorization) !== sharpTier) {
          return res.status(403).json({ error: 'Main line depth requires a Sharp subscription.' });
        }
      }
      const dataset = `${sport}_main_depth`;
      const buffer = await getEV({ props: dataset });
      if (!Buffer.isBuffer(buffer) || getSnapshotMetadata(buffer)?.dataset !== dataset) {
        return res.status(503).json({ error: 'Main line depth has not been published yet.' });
      }
      let cached = parsed.get(dataset);
      if (!cached || cached.buffer !== buffer) {
        parsed.delete(dataset);
        cached = { buffer, ...readSnapshot(buffer, sport) };
        parsed.set(dataset, cached);
      }
      const unavailable = () => res.status(404).json({ error: 'Depth is unavailable for this selection. Refresh the table.' });
      if (timestamp(own(cached.payload.times, game)) !== expected) return unavailable();
      const games = own(cached.payload.data, book), props = games && own(games, game);
      const lines = props && own(props, prop), value = lines && own(lines, line);
      if (!value) return unavailable();
      const key = JSON.stringify([book, game, prop, line]);
      if (!cached.entries.has(key)) cached.entries.set(key, readEntry(value, book, prop, line));
      const entry = cached.entries.get(key);
      if (!current(entry, expected, now())) return unavailable();
      return res.json({ schemaVersion: 1, sport, book, game, prop, line,
        start: own(cached.payload.times, game), entry });
    } catch (_) {
      return res.status(503).json({ error: 'Main line depth is temporarily unavailable. Try again.' });
    }
  });
}
