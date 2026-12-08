import { gunzipSync } from 'node:zlib';

const SPORTS = { nhl: 'atgs', nfl: 'attd', mlb: 'hr' };
const VENUES = new Set(['nv', 'kal', 'px']);
// Match the producer's sportsbook offers. Reference books and all exchanges
// remain eligible only as supporting data, never as the betting destination.
const BETTING_BOOKS = new Set(['fd', 'dk', 'fn', 'mgm', 'espn', 'hr', 'cz', 'b365',
  'br', 'kambi', 'bol', 'bv', 're', 'fl']);
const MAX_AGE = 300_000;
const DEPTH_MAX_AGE = 15 * 60 * 1000;
const MAX_GZIP_BYTES = 16 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 160) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const number = value => typeof value === 'number' && Number.isFinite(value);
const odds = value => number(value) && Math.abs(value) >= 100;
const nonnegative = value => number(value) && value >= 0;

function timestamp(value) {
  if (!text(value, 64) || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  return Date.parse(value);
}

function current(updated, expiresAt, now, starts = Infinity, maxAge = MAX_AGE) {
  const observed = timestamp(updated), expires = timestamp(expiresAt);
  return Number.isFinite(observed) && Number.isFinite(expires) && observed <= now &&
    now - observed < maxAge && expires > now && expires > observed && expires <= observed + maxAge &&
    observed < starts && expires <= starts;
}

function safeURL(value) {
  if (!text(value, 2048)) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? value : null;
  } catch (_) { return null; }
}

function readSnapshot(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_GZIP_BYTES) throw new Error('Invalid snapshot buffer');
  const payload = JSON.parse(gunzipSync(buffer, { maxOutputLength: MAX_JSON_BYTES }).toString('utf8'));
  const generated = timestamp(payload?.generatedAt), expires = timestamp(payload?.expiresAt);
  if (!object(payload) || payload.schemaVersion !== 1 || !Number.isFinite(generated) ||
      !Number.isFinite(expires) || expires <= generated || expires > generated + MAX_AGE ||
      !Array.isArray(payload.sports) || !payload.sports.length || payload.sports.length > 3 ||
      payload.sports.some(sport => !Object.hasOwn(SPORTS, sport)) || new Set(payload.sports).size !== payload.sports.length ||
      !Array.isArray(payload.coverage) || payload.coverage.length > 3 ||
      payload.coverage.some(item => !object(item) || !payload.sports.includes(item.sport) ||
        !text(item.status, 80) || !Number.isSafeInteger(item.rows) || item.rows < 0) ||
      new Set(payload.coverage.map(item => item.sport)).size !== payload.coverage.length ||
      !Array.isArray(payload.data) || payload.data.length > 20_000) {
    throw new Error('Invalid Sharp Money snapshot');
  }
  return payload;
}

function venueValid(venue, now, starts) {
  return object(venue) && VENUES.has(venue.book) && number(venue.supportStake) && venue.supportStake > 0 &&
    nonnegative(venue.oppositeStake) && odds(venue.weightedOdds) && number(venue.priceAdvantagePct) &&
    venue.priceAdvantagePct > 0 && Number.isSafeInteger(venue.levels) && venue.levels > 0 &&
    current(venue.updated, venue.expiresAt, now, starts, DEPTH_MAX_AGE);
}

function historyValid(history, now) {
  if (!object(history) || !Number.isSafeInteger(history.observations) || history.observations < 1 ||
      !odds(history.firstOdds) || !nonnegative(history.firstSupportStake) ||
      !Array.isArray(history.points) || history.points.length > 1024) return false;
  const first = timestamp(history.firstSeen), last = timestamp(history.lastSeen);
  if (!Number.isFinite(first) || !Number.isFinite(last) || first > last || last > now) return false;
  let previous = first;
  return history.points.every(point => {
    const at = timestamp(point?.at);
    // Book prices can change after the last new exchange observation.
    const valid = object(point) && Number.isFinite(at) && at >= previous && at <= now &&
      odds(point.odds) && nonnegative(point.supportStake) && number(point.priceAdvantagePct);
    previous = at;
    return valid;
  });
}

function cleanOffer(offer, now, starts, snapshotExpiry) {
  if (!object(offer) || !text(offer.book, 30) || !/^[a-z][a-z0-9_]*$/.test(offer.book) ||
      !BETTING_BOOKS.has(offer.book) || !odds(offer.odds) || !number(offer.supportStake) || offer.supportStake <= 0 ||
      !nonnegative(offer.oppositeStake) || !odds(offer.weightedOdds) ||
      !number(offer.priceAdvantagePct) || offer.priceAdvantagePct <= 0 ||
      !current(offer.updated, offer.expiresAt, now, starts) ||
      !Array.isArray(offer.venues) || !offer.venues.length || offer.venues.length > 3 ||
      new Set(offer.venues.map(venue => venue?.book)).size !== offer.venues.length ||
      offer.venues.some(venue => !venueValid(venue, now, starts))) return null;
  // Aggregate support refers to all contributing venues. Drop a stale aggregate
  // instead of retaining its total after removing an expired venue.
  const expiry = timestamp(offer.expiresAt);
  if (offer.venues.some(venue => expiry > timestamp(venue.expiresAt))) return null;
  const clean = { ...offer, url: safeURL(offer.url),
    expiresAt: new Date(Math.min(expiry, snapshotExpiry)).toISOString() };
  if (!historyValid(clean.history, now)) delete clean.history;
  return clean;
}

export function sharpMoneyResponse(payload, now = Date.now()) {
  const generated = timestamp(payload.generatedAt), expiry = timestamp(payload.expiresAt);
  if (!Number.isFinite(now) || generated > now) throw new Error('Invalid snapshot clock');
  const stale = now >= expiry || now - generated >= MAX_AGE;
  const data = [], seen = new Set();
  if (!stale) for (const row of payload.data) {
    const starts = timestamp(row?.startsAt);
    if (!object(row) || !text(row.id, 500) || seen.has(row.id) || !payload.sports.includes(row.sport) ||
        row.prop !== SPORTS[row.sport] || !['over', 'under'].includes(row.side) || row.line !== 0.5 ||
        !text(row.game, 100) || !text(row.player) || !Number.isFinite(starts) || starts <= now ||
        !Array.isArray(row.offers) || row.offers.length > 50) continue;
    const books = new Set();
    const offers = row.offers.map(offer => cleanOffer(offer, now, starts, expiry)).filter(offer => {
      if (!offer || books.has(offer.book)) return false;
      books.add(offer.book); return true;
    });
    if (!offers.length) continue;
    seen.add(row.id);
    data.push({ ...row, offers });
  }
  const counts = Object.fromEntries(payload.sports.map(sport => [sport, 0]));
  for (const row of data) counts[row.sport]++;
  return { ...payload, status: stale ? 'stale' : data.length ? 'ok' : 'empty',
    coverage: payload.coverage.map(item => ({ ...item, rows: counts[item.sport],
      ...(stale ? { status: 'stale' } : {}) })), data };
}

export function registerSharpMoneyRoute(app, {
  getTier, getEV, getSnapshotMetadata, dev = false, sharpTier = 'sharp', now = Date.now,
}) {
  const parsed = new WeakMap();
  app.get('/api/sharp-money', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      if (!dev) {
        if (!req.headers?.authorization) return res.status(401).json({ error: 'Sign in to view Sharp Money.' });
        if (await getTier(req.headers.authorization) !== sharpTier) {
          return res.status(403).json({ error: 'Sharp Money requires a Sharp subscription.' });
        }
      }
      const snapshot = await getEV({ props: 'sharp_money' });
      if (!Buffer.isBuffer(snapshot) || getSnapshotMetadata(snapshot)?.dataset !== 'sharp_money') {
        return res.status(503).json({ error: 'Sharp Money has not been published yet.' });
      }
      let payload = parsed.get(snapshot);
      if (!payload) { payload = readSnapshot(snapshot); parsed.set(snapshot, payload); }
      // Cache parsing only: expiry and kickoff are rechecked on every request.
      return res.json(sharpMoneyResponse(payload, now()));
    } catch (_) {
      return res.status(503).json({ error: 'Sharp Money is temporarily unavailable.' });
    }
  });
}
