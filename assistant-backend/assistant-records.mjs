const metricNames = new Set(['wins', 'losses', 'pushes', 'pending', 'ungraded', 'profit', 'kelly', 'kelly_stake_units', 'roi', 'kelly_roi']);
const windowNames = new Set(['All', 'SZN', 'L3', 'L7', 'L14', 'L30', 'L60']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function decodeRecords(packed) {
  const bad = () => { throw new Error('Invalid preset records'); };
  if (!object(packed) || packed.v !== 1 || !['fields', 'windows', 'rows'].every(key => Array.isArray(packed[key]))) bad();
  for (const [schemas, allowed] of [[packed.fields, metricNames], [packed.windows, windowNames]]) {
    if (!schemas.every(names => Array.isArray(names) && names.length && new Set(names).size === names.length && names.every(name => allowed.has(name)))) bad();
  }
  const index = (value, list) => Number.isInteger(value) && value >= 0 && value < list.length;
  const row = id => {
    if (!index(id, packed.rows)) bad();
    const values = packed.rows[id];
    if (!Array.isArray(values) || !index(values[0], packed.fields)) bad();
    const names = packed.fields[values[0]];
    if (names.length !== values.length - 1 || values.slice(1).some(value => value !== null && !['number', 'string', 'boolean'].includes(typeof value))) bad();
    return Object.fromEntries(names.map((name, i) => [name, values[i + 1]]));
  };
  packed.rows.forEach((_, i) => row(i));
  const expand = (value, depth = 0) => {
    if (depth > 12) bad();
    if (Array.isArray(value)) {
      if (!value.length) bad();
      if (value[0] === null) return value.slice(1).map(item => expand(item, depth + 1));
      if (value.length === 1) return row(value[0]);
      const id = -1 - value[0];
      if (!Number.isInteger(value[0]) || !index(id, packed.windows) || packed.windows[id].length !== value.length - 1) bad();
      return Object.fromEntries(packed.windows[id].map((name, i) => [name, row(value[i + 1])]));
    }
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) bad();
      return [key, expand(item, depth + 1)];
    }));
    return value;
  };
  const records = expand(packed.data);
  if (!object(records)) bad();
  return records;
}

// Read only JSON assignments from our generated file. Never execute remote JavaScript.
export function parseClosingRecords(text) {
  const packed = text.match(/\bconst\s+RECORD_PACKED\s*=\s*([^\r\n]+);/);
  const literal = packed ? null : text.match(/\b(?:var|let|const)\s+RECORD\s*=\s*(\{[\s\S]*\})\s*;/);
  const stamp = text.match(/\b(?:var|let|const)\s+RECORD_UPD\s*=\s*("[^"\r\n]*")\s*;/);
  if (!packed && !literal) throw new Error('Invalid record file');
  const records = packed ? decodeRecords(JSON.parse(packed[1])) : JSON.parse(literal[1]);
  if (!object(records)) throw new Error('Invalid record mapping');
  return { available: true, records, updated: stamp ? JSON.parse(stamp[1]) : null };
}

export function createPresetReader({ site = 'https://evsharps.com', fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map();
  const base = new URL(site);
  if (!['https:', 'http:'].includes(base.protocol)) throw new Error('Invalid site origin');
  return async ({ sport, priceSource, signal }) => {
    if (!['nba', 'nhl', 'nfl'].includes(sport) || !['closing', 'opening'].includes(priceSource)) throw new Error('Unsupported preset source');
    const key = `${sport}:${priceSource}`, previous = cache.get(key);
    if (previous && now() - previous.at < 60000) return previous.value;
    const path = priceSource === 'opening' ? `/presets/${sport}_opening.json` : `/record_${sport}.js`;
    const response = await fetchImpl(new URL(path, base), {
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]), redirect: 'error',
    });
    if (!response.ok) throw new Error('Preset source unavailable');
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) throw new Error('Preset source too large');
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let value;
    if (priceSource === 'closing') value = parseClosingRecords(text);
    else {
      const report = JSON.parse(text);
      if (report.schema_version !== 1 || report.feed !== sport || report.price_source !== 'opening'
        || typeof report.available !== 'boolean' || typeof report.kelly_available !== 'boolean'
        || report.kelly_metric !== 'units_per_100_settled' || !Number.isFinite(Date.parse(report.updated))) throw new Error('Invalid opening source');
      value = { available: report.available, kellyAvailable: report.kelly_available,
        updated: report.source_updated || report.updated, records: decodeRecords(report.records) };
    }
    cache.set(key, { at: now(), value });
    return value;
  };
}
