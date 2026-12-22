const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { resolveReport, validateReport, buildView, buildPerformers, exportCSV, reportForSource,
  checkpointFromSearch, reportPath, presetRange, historicalSeasons } = require('../devig-results.js');

const dimensions = ['date', 'book', 'prop', 'reference', 'method', 'odds_band', 'share_odds_bucket'];
const metrics = ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded', 'profit_units', 'ev_sum', 'kelly_stake_units', 'kelly_profit_units'];
const hits = ['best_hit', 'highest_odds_hit', 'lowest_odds_hit'];
const fields = [...dimensions, ...metrics, ...hits];
const cell = (changes = {}) => ({ date: '2026-11-02', book: 'fd', prop: 'pts', reference: 'pn;1', method: 'probit',
  odds_band: '+100 to +199', share_odds_bucket: 'short', selected: 5, wins: 1, losses: 1, pushes: 1,
  pending: 1, ungraded: 1, profit_units: 0.5, ev_sum: 12.12345678, kelly_stake_units: 1.5, kelly_profit_units: 0.2,
  best_hit: { player: 'Player', player_id: '42', date: '2026-11-02', game: 'bos @ ny', prop: 'pts', line: 20.5,
    under: false, odds: 150, profit_units: 1.5, book: 'fd' }, ...changes });
function sourceReport(source) {
  return { version: 1, sport: 'nba', generated_at: '2026-11-04T12:00:00Z', price_source: source,
    kelly_version: 1, best_hit_version: 1, hit_extremes_version: 1, share_odds_version: 1,
    window: { start: '2026-11-01', end: '2026-11-03', days: 3 },
    references: [{ id: 'pn;1', name: 'Pinnacle', books: ['pn'] }], methods: [{ id: 'probit', name: 'Probit' }],
    coverage: { valid_rows: 20, graded_rows: 15, unresolved_rows: 5 }, config: { min_ev: 0 }, notes: ['All results retained'],
    cells: [cell(), cell({ book: 'dk', profit_units: 3 }), cell({ date: '2026-11-03', prop: 'reb', profit_units: -1 })],
    best_cells: [cell({ book: 'best', profit_units: source === 'opening' ? 4 : 2 })] };
}
function packed(source) {
  const data = { ...source, version: 2, cell_encoding: 'indexed-v1', cell_fields: fields,
    cell_dictionaries: Object.fromEntries(dimensions.map(key => [key, []])), hit_table: [] };
  for (const section of ['cells', 'best_cells']) if (source[section] !== undefined) data[section] = source[section].map(cell => {
    return fields.map(field => {
      if (dimensions.includes(field)) {
        if (cell[field] === undefined) return null;
        const table = data.cell_dictionaries[field];
        if (!table.includes(cell[field])) table.push(cell[field]);
        return table.indexOf(cell[field]);
      }
      if (hits.includes(field)) {
        if (cell[field] === undefined) return null;
        const index = data.hit_table.length;
        data.hit_table.push(cell[field]);
        return index;
      }
      return cell[field];
    });
  });
  return data;
}
function fixture({ opening = true, standalone = false, many = false, indexed = false, checkpoint } = {}) {
  const report = sourceReport(checkpoint ? 'historical' : standalone ? 'opening' : 'archive');
  if (checkpoint) report.checkpoint = checkpoint;
  else if (opening && !standalone) report.opening_report = sourceReport('opening');
  if (many) report.cells = Array.from({ length: 9 }, (_, i) => cell({ ev_sum: i + 0.12345678 }));
  const shell = source => ({ ...structuredClone(source), cells: [], best_cells: [] });
  const manifest = { version: 3, report_encoding: 'chunked-indexed-v1', sport: 'nba', report: shell(report), parts: [] };
  if (report.opening_report) manifest.report.opening_report = shell(report.opening_report);
  const payloads = new Map();
  for (const source of [report, report.opening_report].filter(Boolean)) {
    const { opening_report, ...metadata } = source;
    const slices = source.cells.map(row => ({ ...metadata, cells: [row], best_cells: [] }));
    if (source.best_cells.length) slices.push({ ...metadata, cells: [], best_cells: source.best_cells });
    for (const slice of slices) {
      const part = packed(slice), raw = Buffer.from(JSON.stringify(part));
      const digest = createHash('sha256').update(raw).digest('hex');
      const descriptor = { dataset: `devig_results_nba_part_${digest}`, digest, source: source.price_source,
        cells: slice.cells.length, best_cells: slice.best_cells.length, raw_bytes: raw.length, gzip_bytes: gzipSync(raw).length };
      if (indexed) {
        const dates = [...slice.cells, ...slice.best_cells].map(row => row.date).sort();
        Object.assign(descriptor, { start: dates[0], end: dates.at(-1) });
      }
      manifest.parts.push(descriptor);
      payloads.set(descriptor.dataset, part);
    }
  }
  if (indexed) {
    manifest.range_index_version = 1;
    manifest.filter_options = Object.fromEntries([report, report.opening_report].filter(Boolean).map(source => {
      const rows = [...source.cells, ...source.best_cells];
      return [source.price_source, { books: [...new Set(rows.map(row => row.book))], props: [...new Set(rows.map(row => row.prop))],
        book_props: [...new Set(rows.map(row => JSON.stringify([row.book, row.prop])))].map(pair => JSON.parse(pair)) }];
    }));
  }
  return { report, manifest, payloads, fetchPart: async descriptor => payloads.get(descriptor.dataset) };
}
const filters = { start: '2026-11-01', end: '2026-11-03', book: '', prop: '', reference: 'pn;1', method: 'probit', minimum: 1, profitableOnly: false };

test('historical manifests load just the requested checkpoint and dates, including multi-book CSV and performers', async () => {
  const f = fixture({ indexed: true, checkpoint: 't30' });
  const opts = { ...filters, priceSource: 'historical', checkpoint: 't30', end: '2026-11-02', book: 'fd,dk' };
  const reads = [];
  const loaded = await resolveReport(f.manifest, { ...opts, fetchPart: part => {
    reads.push(part);
    return f.fetchPart(part);
  } });
  assert.equal(reads.length, 3);
  assert.ok(reads.every(part => part.source === 'historical' && part.end === opts.end));
  const view = buildView(loaded, opts);
  assert.equal(view.total.profit_units, 3.5);
  assert.equal(buildPerformers(loaded, opts).rows.length, 2);
  const [header, ...rows] = exportCSV(view, opts).trim().split('\r\n');
  assert.ok(header.endsWith('"checkpoint"'));
  assert.ok(rows.every(row => row.includes('"historical"') && row.endsWith('"t30"')));
  assert.throws(() => buildView(loaded, { ...opts, checkpoint: 'early' }), /checkpoint/);
  assert.throws(() => buildPerformers(loaded, { ...filters, priceSource: 'archive' }), /checkpoint/);
});

test('reject source, sport, and checkpoint mismatches before reading or combining parts', async () => {
  const opts = { priceSource: 'historical', checkpoint: 't5', expectedSport: 'nba',
    fetchPart: () => assert.fail('No reads on invalid metadata') };
  for (const checkpoint of [undefined, 't30', 'h10']) {
    const f = fixture({ indexed: true, checkpoint });
    await assert.rejects(resolveReport(f.manifest, opts), /report|checkpoint/i);
  }
  for (const mutate of [
    f => { f.manifest.parts[0].source = 'archive'; },
    f => { f.manifest.report.opening_report = sourceReport('opening'); },
    f => { delete f.manifest.range_index_version; },
    f => { delete f.manifest.filter_options.historical; },
  ]) {
    const f = fixture({ indexed: true, checkpoint: 't5' });
    mutate(f);
    await assert.rejects(resolveReport(f.manifest, opts), /report|parts/);
  }
  const f = fixture({ indexed: true, checkpoint: 't5' });
  await assert.rejects(resolveReport(f.manifest, { ...opts, fetchPart: async part =>
    ({ ...await f.fetchPart(part), checkpoint: 't60' }) }), /invalid result parts/);
  await assert.rejects(resolveReport(f.manifest, { ...opts, priceSource: 'archive' }), /checkpoint/);
});

test('date windows anchor to the latest covered day and follow the league season', () => {
  const data = { sport: 'nba', price_source: 'historical', window: { start: '2024-12-01', end: '2026-09-01' },
    coverage: { event_dates: ['2025-03-31', '2024-12-03', '2025-11-21', '2026-05-12'] } };
  assert.deepEqual(presetRange('l7', data), { start: '2026-05-06', end: '2026-05-12', available: true });
  assert.deepEqual(presetRange('l30', data), { start: '2026-04-13', end: '2026-05-12', available: true });
  assert.deepEqual(historicalSeasons(data), [['season-2025', '2025–26'], ['season-2024', '2024–25']]);
  assert.deepEqual(presetRange('season-2025', data), { start: '2025-11-21', end: '2026-05-12', available: true });
  const mlb = { ...data, sport: 'mlb' };
  assert.deepEqual(presetRange('season-2025', mlb), { start: '2025-03-31', end: '2025-11-21', available: true });
  assert.equal(presetRange('season-2022', mlb).available, false);
});

test('historical routing is explicit and carried through every part URL', () => {
  assert.equal(checkpointFromSearch('', 'nhl'), null);
  assert.equal(checkpointFromSearch('', 'mlb'), 't5');
  assert.equal(checkpointFromSearch('', 'ncaab'), 'last');
  assert.equal(checkpointFromSearch('?historical=h10', 'ncaab'), 'h10');
  assert.equal(reportPath('nba', 't5'), '/api/devig-results?sport=nba&historical=t5');
  assert.equal(reportPath('nba', 'early', 'partA'), '/api/devig-results?sport=nba&historical=early&part=partA');
  assert.equal(reportPath('nba', null, 'partA'), '/api/devig-results?sport=nba&part=partA');
});

for (const priceSource of ['archive', 'opening']) {
  test(`date-indexed ${priceSource} loads only overlapping parts and preserves every selected result`, async () => {
    const f = fixture({ indexed: true }), reads = [];
    const scope = { priceSource, start: '2026-11-03', end: '2026-11-03' };
    const loaded = await resolveReport(f.manifest, { ...scope, fetchPart: async part => {
      reads.push(part); return f.fetchPart(part);
    } });
    assert.equal(reads.length, 1);
    assert.equal(reads[0].source, priceSource);
    for (const staking of ['flat', 'quarter-kelly']) for (const book of ['', 'fd', 'fd,dk', 'best', 'none']) {
      const selected = { ...filters, ...scope, staking, book };
      const actual = buildView(loaded, selected), expected = buildView(f.report, selected);
      assert.deepEqual(actual, expected);
      assert.equal(exportCSV(actual, selected), exportCSV(expected, selected));
      assert.deepEqual(buildPerformers(loaded, selected), buildPerformers(f.report, selected));
    }
  });
  test(`older manifests still defer the unused source for ${priceSource}`, async () => {
    const f = fixture(), reads = [];
    const loaded = await resolveReport(f.manifest, { priceSource, start: filters.start, end: filters.end,
      fetchPart: async part => { reads.push(part); return f.fetchPart(part); } });
    assert.equal(reads.length, 4);
    assert.ok(reads.every(part => part.source === priceSource));
    assert.deepEqual(buildView(loaded, { ...filters, priceSource }), buildView(f.report, { ...filters, priceSource }));
  });
}

test('date index remains lossless for full-report consumers and an empty date range makes no part requests', async () => {
  const f = fixture({ indexed: true });
  assert.deepEqual(await resolveReport(f.manifest, { fetchPart: f.fetchPart }), f.report);
  const loaded = await resolveReport(f.manifest, { priceSource: 'archive', start: '2026-11-01', end: '2026-11-01',
    fetchPart: () => assert.fail('No cells on this date') });
  assert.deepEqual(loaded.cells, []);
  assert.deepEqual(loaded.best_cells, []);
});

for (const bounds of [{ start: 'invalid' }, { start: '2026-11-03', end: '2026-11-02' },
  { start: '2026-10-01' }, { end: '2026-12-01' }, { start: null }, { end: undefined }]) {
  test(`invalid date index rejects the entire manifest before fetching: ${JSON.stringify(bounds)}`, async () => {
    const f = fixture({ indexed: true }); Object.assign(f.manifest.parts[0], bounds);
    await assert.rejects(resolveReport(f.manifest, { fetchPart: () => assert.fail('Invalid manifest') }), /invalid result parts/);
  });
}

test('loaded cells cannot fall outside the advertised part dates', async () => {
  const f = fixture({ indexed: true });
  f.manifest.parts[0].start = f.manifest.parts[0].end = '2026-11-01';
  await assert.rejects(resolveReport(f.manifest, { fetchPart: f.fetchPart }), /invalid result parts/);
});

test('invalid scope and filter metadata fail before any data is fetched', async () => {
  const f = fixture({ indexed: true });
  const fetchPart = () => assert.fail('Invalid manifest or scope must not fetch');
  for (const scope of [{ priceSource: '__proto__' }, { start: 'invalid' }, { start: filters.end, end: filters.start }]) {
    await assert.rejects(resolveReport(f.manifest, { ...scope, fetchPart }), /invalid result parts/);
  }
  f.manifest.filter_options.archive.book_props = ['bad pair'];
  await assert.rejects(resolveReport(f.manifest, { fetchPart }), /invalid result parts/);
});

test('chunked reports preserve every cell, metadata, source, Kelly view, CSV, and share result', async () => {
  const { report, manifest, fetchPart } = fixture();
  const loaded = await resolveReport(manifest, { expectedSport: 'nba', fetchPart });
  assert.deepEqual(loaded, report);
  for (const priceSource of ['archive', 'opening']) for (const staking of ['flat', 'quarter-kelly']) {
    for (const scope of [{}, { book: 'best' }, { book: 'fd' }, { prop: 'reb' }, { start: '2026-11-03' }, { profitableOnly: true }]) {
      const filter = { ...filters, ...scope, priceSource, staking };
      assert.deepEqual(buildView(loaded, filter), buildView(report, filter));
      assert.equal(exportCSV(buildView(loaded, filter), filter), exportCSV(buildView(report, filter), filter));
      assert.deepEqual(buildPerformers(loaded, filter), buildPerformers(report, filter));
    }
  }
  assert.equal(reportForSource(loaded, 'opening').best_cells[0].profit_units, 4);
});

test('Python publication fixture restores identical archive/opening reports and rendered results', async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/devig-chunks-python.json'), 'utf8'));
  const loaded = await resolveReport(fixture.manifest, {
    expectedSport: fixture.original.sport, fetchPart: async descriptor => fixture.parts[descriptor.dataset],
  });
  assert.deepEqual(loaded, fixture.original);
  const filter = { ...filters, start: loaded.window.start, end: loaded.window.end,
    reference: loaded.references[0].id, method: loaded.methods[0].id };
  for (const priceSource of ['archive', 'opening']) for (const staking of ['flat', 'quarter-kelly']) {
    const options = { ...filter, priceSource, staking };
    const expected = buildView(fixture.original, options), actual = buildView(loaded, options);
    assert.deepEqual(actual, expected);
    assert.equal(exportCSV(actual, options), exportCSV(expected, options));
    assert.deepEqual(buildPerformers(loaded, options), buildPerformers(fixture.original, options));
  }
});

test('legacy object and indexed reports retain their normal validation path', async () => {
  const report = sourceReport('archive');
  assert.strictEqual(await resolveReport(report, { expectedSport: 'nba' }), report);
  assert.deepEqual(await resolveReport(packed(report), { expectedSport: 'nba' }), report);
});

test('standalone opening reports and empty manifests remain valid', async () => {
  const { report, manifest, fetchPart } = fixture({ standalone: true });
  assert.deepEqual(await resolveReport(manifest, { fetchPart }), report);
  manifest.parts = [];
  assert.deepEqual(await resolveReport(manifest, { fetchPart }), manifest.report);
});

test('at most four part requests run concurrently and completion order does not reorder rows', async () => {
  const { report, manifest, payloads } = fixture({ opening: false, many: true });
  let active = 0, peak = 0;
  const loaded = await resolveReport(manifest, { fetchPart: async descriptor => {
    active++; peak = Math.max(peak, active);
    const index = manifest.parts.indexOf(descriptor);
    await new Promise(resolve => setTimeout(resolve, index % 3 === 0 ? 12 : 1));
    active--;
    return payloads.get(descriptor.dataset);
  } });
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.deepEqual(loaded, report);
});

test('failed or cancelled part loads never replace the previously accepted report', async () => {
  const { manifest, fetchPart } = fixture();
  const previous = sourceReport('archive');
  let accepted = previous;
  await assert.rejects(async () => { accepted = await resolveReport(manifest, { fetchPart: async descriptor => {
    if (descriptor === manifest.parts[2]) throw new Error('part unavailable');
    return fetchPart(descriptor);
  } }); }, /part unavailable/);
  assert.strictEqual(accepted, previous);
  const controller = new AbortController();
  await assert.rejects(resolveReport(manifest, { signal: controller.signal, fetchPart: async descriptor => {
    controller.abort(); return fetchPart(descriptor);
  } }), { name: 'AbortError' });
  let called = false;
  await assert.rejects(resolveReport(manifest, { signal: controller.signal, fetchPart: async () => { called = true; } }), { name: 'AbortError' });
  assert.equal(called, false);
});

test('frozen manifest inputs are not mutated and part metadata key order is irrelevant', async () => {
  const { manifest, report, payloads } = fixture();
  const before = structuredClone(manifest);
  function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } }
  freeze(manifest);
  const loaded = await resolveReport(manifest, { fetchPart: async descriptor =>
    Object.fromEntries(Object.entries(payloads.get(descriptor.dataset)).reverse()) });
  assert.deepEqual(loaded, report);
  assert.deepEqual(manifest, before);
});

for (const [name, mutate] of [
  ['unsupported encoding', f => { f.manifest.report_encoding = 'unknown'; }],
  ['wrong sport', f => { f.manifest.sport = 'nhl'; }],
  ['nonempty shell', f => { f.manifest.report.cells.push(cell()); }],
  ['nonempty opening shell', f => { f.manifest.report.opening_report.cells.push(cell()); }],
  ['invalid part digest', f => { f.manifest.parts[0].digest = 'bad'; }],
  ['wrong dataset', f => { f.manifest.parts[0].dataset = f.manifest.parts[0].dataset.replace('nba', 'nhl'); }],
  ['wrong source', f => { f.manifest.parts[0].source = 'opening'; }],
  ['unknown source', f => { f.manifest.parts[0].source = '__proto__'; }],
  ['negative row count', f => { f.manifest.parts[0].cells = -1; }],
  ['wrong row count', f => { f.manifest.parts[0].cells++; }],
  ['wrong best count', f => { f.manifest.parts[0].best_cells++; }],
  ['unsafe count', f => { f.manifest.parts[0].cells = 2 ** 53; }],
  ['oversized part', f => { f.manifest.parts[0].gzip_bytes = 16 * 1024 * 1024 + 1; }],
  ['oversized decoded part', f => { f.manifest.parts[0].raw_bytes = 128 * 1024 * 1024 + 1; }],
  ['nested report in part', f => { f.payloads.get(f.manifest.parts[0].dataset).opening_report = sourceReport('opening'); }],
  ['wrong report version', f => { f.payloads.get(f.manifest.parts[0].dataset).version = 1; }],
  ['wrong timestamp', f => { f.payloads.get(f.manifest.parts[0].dataset).generated_at = '2026-11-05T12:00:00Z'; }],
  ['wrong methods', f => { f.payloads.get(f.manifest.parts[0].dataset).methods = []; }],
  ['wrong window', f => { f.payloads.get(f.manifest.parts[0].dataset).window = { start: '2026-11-01', end: '2026-11-04' }; }],
]) test(`reject malformed chunked report: ${name}`, async () => {
  const f = fixture(); mutate(f);
  await assert.rejects(resolveReport(f.manifest, { expectedSport: 'nba', fetchPart: f.fetchPart }), /report|result|sport/i);
});
