const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, buildView, buildPerformers, defaultStrategy, dateRange, availableDates, chartDates, easternDate, presetRange, sportFromSearch, configDescription, validateReport, exportCSV } = require('../devig-results.js');

const cell = (overrides = {}) => ({ date: '2026-10-01', book: 'dk', prop: 'sog', reference: 'pn;1', method: 'worst',
  odds_band: '+100 to +199', selected: 15, wins: 6, losses: 4, pushes: 2, pending: 1, ungraded: 2, profit_units: 5, ev_sum: 40, ...overrides });
const report = () => ({ version: 1, sport: 'nhl', window: { start: '2026-09-28', end: '2026-10-04', days: 7 },
  references: [{ id: 'pn;1', name: 'Pinnacle' }, { id: 'fd;1', name: 'FanDuel' }], methods: [{ id: 'worst', name: 'Worst-case' }, { id: 'power', name: 'Power' }],
  cells: [cell(), cell({ book: 'fd', profit_units: -3 }), cell({ date: '2026-10-02', prop: 'atgs', profit_units: 7 }),
    cell({ reference: 'fd;1', profit_units: 100 }), cell({ method: 'power', profit_units: 50 })] });
const filters = { start: '2026-09-28', end: '2026-10-04', book: '', prop: '', reference: 'pn;1', method: 'worst', minimum: 10, profitableOnly: false };
const csvRows = csv => {
  const rows = csv.trim().split('\r\n').map(line => [...line.matchAll(/"((?:[^\"]|\"\")*)"/g)].map(match => match[1].replaceAll('""', '"')));
  return rows.slice(1).map(row => Object.fromEntries(rows[0].map((heading, i) => [heading, row[i]])));
};

test('Main lines groups only full-game moneylines, spreads and totals for results and performers', () => {
  const data = report();
  data.cells = ['ml', 'spread', 'total', '1h_spread', 'tt', 'atgs'].map(prop => cell({ prop }));
  data.best_cells = [cell({ prop: 'total', book: 'best', profit_units: 100 })];
  const f = { ...filters, prop: 'mains' };
  const view = buildView(data, f);
  assert.equal(view.total.profit_units, 15);
  assert.deepEqual(view.markets.map(row => row.prop).sort(), ['ml', 'spread', 'total']);
  assert.equal(buildView(data, { ...f, book: 'best' }).total.profit_units, 100);
  const dk = buildPerformers(data, f).rows.find(row => row.book === 'dk');
  assert.equal(dk.cells.find(col => col.reference === f.reference).row.profit_units, 15);
  assert.equal(csvRows(exportCSV(view, f))[0].market_filter, 'mains');
});

test('multiple books filter every breakdown, performers and CSV without pooling best available', () => {
  const data = report();
  data.cells.push(cell({ book: 'hr', profit_units: 1000 }));
  data.best_cells = [cell({ book: 'best', profit_units: 5000 })];
  const f = { ...filters, book: 'dk,fd,dk' }, view = buildView(data, f);
  assert.equal(view.total.profit_units, 9);
  assert.equal(view.total.settled, 36);
  assert.deepEqual(new Set(view.books.map(row => row.book)), new Set(['dk', 'fd']));
  assert.equal(view.days.reduce((sum, row) => sum + row.profit_units, 0), 9);
  assert.equal(view.markets.reduce((sum, row) => sum + row.profit_units, 0), 9);
  assert.equal(view.strategies.find(row => row.reference === 'pn;1' && row.method === 'worst').profit_units, 9);
  assert.deepEqual(buildPerformers(data, f).rows.map(row => row.book), ['dk', 'fd']);
  const rows = csvRows(exportCSV(view, f));
  assert.ok(rows.every(row => row.book_filter === 'dk,fd,dk'));
  assert.equal(rows.find(row => row.section === 'summary').net_units, '9');
});

test('best available stays exclusive and clearing books does not broaden to all books', () => {
  const data = report();
  data.best_cells = [cell({ book: 'best', profit_units: 50 })];
  assert.deepEqual(buildView(data, { ...filters, book: 'fd,best' }), buildView(data, { ...filters, book: 'best' }));
  assert.equal(buildView(data, { ...filters, book: 'none' }).total.selected, 0);
  assert.deepEqual(buildPerformers(data, { ...filters, book: 'none' }).rows, []);
  assert.equal(buildView(data, { ...filters, book: 'dk,unavailable' }).total.profit_units, 12);
  assert.equal(buildView(data, { ...filters, book: '' }).total.profit_units, 9);
});

test('multiple books apply to opening prices and Kelly stakes independently', () => {
  const data = report();
  data.kelly_version = 1;
  data.cells = data.cells.map(row => ({ ...row, kelly_stake_units: 2, kelly_profit_units: 1 }));
  data.cells.push(cell({ book: 'hr', kelly_stake_units: 100, kelly_profit_units: 200 }));
  data.opening_report = { ...data, price_source: 'opening', cells: data.cells.map(row => ({ ...row, kelly_profit_units: 3 })) };
  const f = { ...filters, book: 'fd,dk', staking: 'quarter-kelly', priceSource: 'opening' };
  const view = buildView(data, f);
  assert.equal(view.total.stake_units, 6);
  assert.equal(view.total.profit_units, 9);
  assert.equal(view.total.roi, 150);
  assert.deepEqual(buildPerformers(data, f).rows.map(row => row.book), ['fd', 'dk']);
});

test('one reference and method drive ROI; pushes count, unresolved offers do not', () => {
  const view = buildView(report(), filters);
  assert.equal(view.total.selected, 45);
  assert.equal(view.total.settled, 36);
  assert.equal(view.total.pending, 3);
  assert.equal(view.total.ungraded, 6);
  assert.equal(view.total.profit_units, 9);
  assert.equal(view.total.roi, 25);
  assert.equal(view.strategies.length, 3);
  assert.equal(view.strategies[0].reference, 'fd;1');
  assert.equal(view.days.reduce((sum, row) => sum + row.profit_units, 0), 9);
});
test('win rate excludes pushes and unresolved offers; average EV includes every qualifying offer', () => {
  const total = buildView(report(), filters).total;
  assert.equal(total.win_rate, 60);
  assert.equal(total.average_ev, 120 / 45);
  const onlyPushes = aggregate([cell({ selected: 5, wins: 0, losses: 0, pushes: 2, pending: 1, ungraded: 2, profit_units: 0, ev_sum: 25 })]);
  assert.equal(onlyPushes.win_rate, null);
  assert.equal(onlyPushes.average_ev, 5);
  assert.equal(onlyPushes.roi, 0);
  const empty = aggregate([]);
  assert.equal(empty.win_rate, null);
  assert.equal(empty.average_ev, null);
});
test('ranking method filters references independently of the selected summary and all breakdowns', () => {
  const original = buildView(report(), filters);
  for (const method of ['power', 'worst', 'missing']) {
    const filtered = buildView(report(), { ...filters, strategyMethod: method });
    assert.deepEqual(filtered.strategies, original.strategies.filter(row => row.method === method));
    assert.deepEqual({ ...filtered, strategies: [] }, { ...original, strategies: [] });
  }
  assert.deepEqual(buildView(report(), { ...filters, strategyMethod: '' }), original);
});
test('CSV retains selected-strategy metrics while exporting only the filtered reference rankings', () => {
  const f = { ...filters, strategyMethod: 'power' };
  const rows = csvRows(exportCSV(buildView(report(), f), f));
  const summary = rows.find(row => row.section === 'summary');
  assert.equal(summary.method, 'worst');
  assert.equal(summary.net_units, '9');
  assert.equal(summary.win_rate_percent, '60');
  assert.equal(Number(summary.average_ev_percent), 120 / 45);
  assert.ok(rows.every(row => row.strategy_method_filter === 'power'));
  const rankings = rows.filter(row => row.section === 'strategies');
  assert.equal(rankings.length, 1);
  assert.equal(rankings[0].method, 'power');
  assert.equal(rankings[0].net_units, '50');
  assert.ok(rows.filter(row => ['books', 'odds_ranges', 'markets'].includes(row.section)).every(row => row.method === 'worst'));
});
test('all books excludes synthetic best offers in summaries, strategies, prop ranks and CSV', () => {
  const data = report();
  const before = buildView(data, filters);
  data.cells.push(cell({ book: 'best', profit_units: 12 }), cell({ book: 'best', prop: 'atgs', profit_units: 7 }),
    cell({ book: 'best', reference: 'fd;1', profit_units: 30 }), cell({ book: 'best', method: 'power', profit_units: 40 }));
  const after = buildView(data, filters);
  assert.deepEqual(after, before);
  assert.deepEqual(csvRows(exportCSV(after, filters)), csvRows(exportCSV(before, filters)));
  assert.equal(after.books.some(row => row.book === 'best'), false);
});
test('Best available uses only synthetic selected offers and preserves independent strategies', () => {
  const data = report();
  data.cells.push(cell({ book: 'best', profit_units: 12 }), cell({ book: 'best', prop: 'atgs', profit_units: 7 }),
    cell({ book: 'best', reference: 'fd;1', profit_units: 30 }), cell({ book: 'best', method: 'power', profit_units: 40 }));
  const f = { ...filters, book: 'best' }, view = buildView(data, f);
  assert.equal(view.total.selected, 30);
  assert.equal(view.total.settled, 24);
  assert.equal(view.total.profit_units, 19);
  assert.equal(view.strategies.length, 3);
  assert.equal(view.strategies.find(row => row.reference === 'pn;1' && row.method === 'worst').profit_units, 19);
  assert.deepEqual(view.books.map(row => row.book), ['best']);
  assert.ok(view.byProp.every(prop => prop.books.every(row => row.book === 'best')));
  assert.equal(view.days.reduce((sum, row) => sum + row.profit_units, 0), 19);
  const csv = csvRows(exportCSV(view, f));
  assert.ok(csv.every(row => row.book_filter === 'best'));
  assert.ok(csv.filter(row => row.section === 'books').every(row => row.segment === 'best'));
  assert.equal(buildView(data, { ...f, prop: 'atgs' }).total.profit_units, 7);
  assert.equal(buildView(data, { ...f, end: '2026-09-30' }).total.selected, 0);
  assert.equal(buildView(data, { ...filters, book: 'dk' }).total.profit_units, 12);
});
test('uncapped EV and site one-sided assumptions are explicit; finite caps stay accurate', () => {
  const text = configDescription({ min_ev: 0, max_ev: null, one_sided: 'site' });
  assert.match(text, /EV ≥ 0%; no upper limit/);
  assert.match(text, /missing opposite prices use the site’s 7% assumed vig/);
  assert.doesNotMatch(text, /25%/);
  assert.match(configDescription({ min_ev: 2, max_ev: 15, one_sided: 'exclude' }), /EV from 2% to 15%/);
  assert.match(configDescription({ one_sided: 'exclude' }), /One-sided reference prices: excluded/);
});
test('optional best_cells publishes a separate best view without changing individual-book totals', () => {
  const data = report(), original = buildView(data, filters);
  data.best_cells = [cell({ book: 'best', profit_units: 12 }), cell({ book: 'best', prop: 'atgs', profit_units: 7 })];
  assert.equal(validateReport(data), data);
  assert.deepEqual(buildView(data, filters), original);
  const best = buildView(data, { ...filters, book: 'best' });
  assert.equal(best.total.profit_units, 19);
  assert.equal(best.total.settled, 24);
  assert.deepEqual(best.books.map(row => row.book), ['best']);
  data.cells = [];
  assert.deepEqual(defaultStrategy(data), { reference: 'pn;1', method: 'worst', fallback: false });
  assert.equal(buildView(data, filters).total.selected, 0);
  assert.equal(buildView(data, { ...filters, book: 'best' }).total.selected, 30);
});
test('best_cells schema rejects nonarrays, non-best books and malformed metrics', () => {
  const data = report();
  data.best_cells = {};
  assert.throws(() => validateReport(data), /format is not supported/);
  data.best_cells = [cell()];
  assert.throws(() => validateReport(data), /invalid best-available result rows/);
  data.best_cells = [cell({ book: 'best', profit_units: null })];
  assert.throws(() => validateReport(data), /invalid result rows/);
});
test('date, book and market filters also scope independent strategy comparisons', () => {
  const view = buildView(report(), { ...filters, start: '2026-10-01', end: '2026-10-01', book: 'dk', prop: 'sog' });
  assert.equal(view.total.settled, 12);
  assert.equal(view.total.profit_units, 5);
  assert.equal(view.books.length, 1);
  assert.equal(view.markets.length, 1);
  assert.equal(view.strategies.length, 3);
  assert.equal(view.strategies.find(row => row.reference === 'pn;1' && row.method === 'worst').profit_units, 5);
});
test('minimum sample and profitable-only limit rankings, never the headline', () => {
  const view = buildView(report(), { ...filters, minimum: 13, profitableOnly: true });
  assert.equal(view.total.profit_units, 9);
  assert.deepEqual(view.books.map(row => row.book), ['dk']);
  assert.equal(view.strategies.length, 1);
  const all = buildView(report(), { ...filters, minimum: 1, profitableOnly: true });
  assert.equal(all.books.some(row => row.book === 'fd'), false);
});

test('ATGS comes first and each prop ranks books and odds independently', () => {
  const view = buildView(report(), filters);
  assert.deepEqual(view.byProp.map(row => row.prop), ['atgs', 'sog']);
  const [atgs, sog] = view.byProp;
  assert.equal(atgs.total.profit_units, 7);
  assert.equal(atgs.total.settled, 12);
  assert.equal(atgs.books.length, 1);
  assert.equal(atgs.books[0].book, 'dk');
  assert.equal(atgs.books[0].profit_units, 7);
  assert.equal(atgs.bands[0].profit_units, 7);
  assert.equal(sog.total.profit_units, 2);
  assert.deepEqual(sog.books.map(row => [row.book, row.profit_units]), [['dk', 5], ['fd', -3]]);
  assert.equal(sog.bands[0].profit_units, 2);
  assert.equal(sog.bands[0].settled, 24);
  assert.equal(view.byProp.reduce((sum, row) => sum + row.total.selected, 0), view.total.selected);
});

test('each prop respects date, book, market, reference and method filters', () => {
  const dated = buildView(report(), { ...filters, end: '2026-10-01' });
  assert.deepEqual(dated.byProp.map(row => row.prop), ['sog']);
  const scoped = buildView(report(), { ...filters, prop: 'sog', book: 'dk' });
  assert.equal(scoped.byProp.length, 1);
  assert.equal(scoped.byProp[0].total.profit_units, 5);
  assert.deepEqual(scoped.byProp[0].books.map(row => row.book), ['dk']);
  assert.equal(buildView(report(), { ...filters, method: 'power' }).byProp.find(row => row.prop === 'sog').total.profit_units, 50);
  assert.equal(buildView(report(), { ...filters, reference: 'fd;1' }).byProp.find(row => row.prop === 'sog').total.profit_units, 100);
  assert.deepEqual(buildView(report(), { ...filters, book: 'absent' }).byProp, []);
});

test('prop summaries and raw samples survive sample and profit ranking filters', () => {
  const view = buildView(report(), { ...filters, minimum: 50, profitableOnly: true });
  assert.deepEqual(view.byProp.map(row => row.prop), ['atgs', 'sog']);
  for (const prop of view.byProp) {
    assert.equal(prop.books.length, 0);
    assert.equal(prop.bands.length, 0);
    assert.ok(prop.bookSamples.length > 0);
    assert.ok(prop.bandSamples.length > 0);
  }
  assert.equal(view.byProp[0].total.profit_units, 7);
  const losing = report();
  losing.cells = [cell({ prop: 'atgs', profit_units: -2 })];
  const atgs = buildView(losing, { ...filters, profitableOnly: true }).byProp[0];
  assert.equal(atgs.prop, 'atgs');
  assert.equal(atgs.total.profit_units, -2);
  assert.equal(atgs.books.length, 0);
  assert.equal(atgs.bands.length, 0);
  assert.equal(atgs.bookSamples[0].profit_units, -2);
});

test('small books do not borrow sample size from another prop', () => {
  const data = report();
  data.cells = [cell({ prop: 'atgs', selected: 8, wins: 3, losses: 2, pushes: 0, profit_units: 1 }),
    cell({ prop: 'sog', selected: 8, wins: 3, losses: 2, pushes: 0, profit_units: 2 })];
  const view = buildView(data, filters);
  assert.equal(view.books[0].settled, 10);
  assert.ok(view.byProp.every(prop => prop.books.length === 0 && prop.bands.length === 0));
  assert.ok(view.byProp.every(prop => prop.bookSamples[0].settled === 5));
  const small = buildView(data, { ...filters, minimum: 1 });
  assert.ok(small.byProp.every(prop => prop.books[0].settled === 5 && prop.bands[0].settled === 5));
});

test('unavailable selected strategy and pending-only props remain visible with null ROI', () => {
  const data = report();
  data.cells = [cell(), cell({ prop: 'atgs', reference: 'fd;1' }),
    cell({ prop: 'sv', selected: 3, wins: 0, losses: 0, pushes: 0, pending: 1, ungraded: 2, profit_units: 0 })];
  const view = buildView(data, filters);
  const atgs = view.byProp.find(row => row.prop === 'atgs');
  assert.equal(atgs.total.selected, 0);
  assert.equal(atgs.total.roi, null);
  assert.equal(atgs.books.length, 0);
  assert.equal(atgs.bookSamples.length, 0);
  const pending = view.byProp.find(row => row.prop === 'sv');
  assert.equal(pending.total.roi, null);
  assert.equal(pending.total.pending, 1);
  assert.equal(pending.total.ungraded, 2);
  assert.equal(pending.bookSamples.length, 1);
  assert.equal(pending.books.length, 0);
});
test('no settled sample has null ROI even if pending or ungraded exist', () => {
  const stats = aggregate([cell({ selected: 3, wins: 0, losses: 0, pushes: 0, pending: 1, ungraded: 2, profit_units: 0 })]);
  assert.equal(stats.roi, null);
  assert.equal(aggregate([]).roi, null);
  assert.equal(buildView(report(), { ...filters, book: 'absent' }).total.roi, null);
});
test('default is fixed Pinnacle/worst when present; fallback order never looks at ROI', () => {
  assert.deepEqual(defaultStrategy(report()), { reference: 'pn;1', method: 'worst', fallback: false });
  const data = report(); data.cells = data.cells.filter(row => row.method === 'power');
  assert.deepEqual(defaultStrategy(data), { reference: 'pn;1', method: 'power', fallback: true });
});
test('dates span DST safely and reports reject corrupt metrics', () => {
  assert.deepEqual(dateRange('2026-10-31', '2026-11-02'), ['2026-10-31', '2026-11-01', '2026-11-02']);
  assert.deepEqual(dateRange('2026-02-30', '2026-03-01'), []);
  assert.equal(validateReport(report()).version, 1);
  const data = report(); data.cells[0].profit_units = null;
  assert.throws(() => validateReport(data), /invalid result rows/);
});
test('CSV exports filtered scope and neutralizes spreadsheet formula dimensions', () => {
  const data = report(); data.cells[0].book = '=DANGEROUS()';
  const f = { ...filters, book: '=DANGEROUS()' }, csv = exportCSV(buildView(data, f), f);
  assert.match(csv, /"'\=DANGEROUS\(\)"/);
  assert.ok(csvRows(csv).some(row => row.section === 'summary' && row.reference === 'pn;1' && row.method === 'worst'));
  assert.equal(csv.includes('"FanDuel"'), false);
});

test('CSV identifies the prop for every odds-range and book ranking', () => {
  const rows = csvRows(exportCSV(buildView(report(), filters), filters));
  const books = rows.filter(row => row.section === 'books');
  const bands = rows.filter(row => row.section === 'odds_ranges');
  assert.equal(books.length, 3);
  assert.equal(bands.length, 2);
  assert.ok([...books, ...bands].every(row => row.prop === 'atgs' || row.prop === 'sog'));
  assert.equal(books.find(row => row.prop === 'atgs' && row.segment === 'dk').net_units, '7');
  assert.equal(books.find(row => row.prop === 'sog' && row.segment === 'dk').net_units, '5');
  assert.equal(bands.find(row => row.prop === 'atgs').net_units, '7');
  assert.equal(bands.find(row => row.prop === 'sog').net_units, '2');
  const f = { ...filters, prop: 'atgs' };
  const scoped = csvRows(exportCSV(buildView(report(), f), f));
  assert.ok(scoped.filter(row => ['books', 'odds_ranges'].includes(row.section)).every(row => row.prop === 'atgs'));
  assert.ok(scoped.every(row => row.market_filter === 'atgs'));
});
test('event coverage uses missing event dates even when an archive filename exists', () => {
  const data = report();
  data.coverage = { files: [{ date: '2026-09-28', rows: 100 }], missing_dates: ['2026-09-28'] };
  const dates = availableDates(data);
  assert.equal(dates.has('2026-09-28'), false);
  assert.equal(dates.has('2026-10-01'), true);
  assert.equal(dates.size, 6);
  data.coverage.event_dates = ['2026-10-01'];
  assert.deepEqual([...availableDates(data)], ['2026-10-01']);
});

test('NFL validation requires matching sport and keeps ATTD separate from other markets', () => {
  const data = report(); data.sport = 'nfl';
  data.cells = [cell({ prop: 'attd', profit_units: 8 }), cell({ prop: 'rush_yds', profit_units: 100 })];
  assert.equal(validateReport(data, 'nfl'), data);
  assert.throws(() => validateReport(data, 'nhl'), /different sport/);
  assert.throws(() => validateReport(report(), 'nfl'), /different sport/);
  assert.throws(() => validateReport({ ...data, sport: 'mlb' }), /format is not supported/);
  assert.match(configDescription({}, 'nfl'), /Archived NFL offers/);
  assert.deepEqual(buildView(data, filters).byProp.map(row => row.prop), ['attd', 'rush_yds']);
  assert.equal(buildView(data, { ...filters, prop: 'attd' }).total.profit_units, 8);
  assert.equal(buildView(data, { ...filters, prop: 'attd' }).strategies.length, 1);
});

test('sport query only accepts supported sport values and defaults to NHL', () => {
  assert.equal(sportFromSearch('?sport=nfl&preview=1'), 'nfl');
  for (const league of ['mlb', 'ncaab']) assert.equal(sportFromSearch('?sport=' + league), league);
  for (const search of ['', '?sport=nhl', '?sport=ncaaf', '?sport=nfl%26evil=1']) assert.equal(sportFromSearch(search), 'nhl');
});

test('presets use Eastern calendar dates, not UTC or the report end date', () => {
  const data = report(); data.window = { start: '2026-07-01', end: '2026-10-11' };
  const now = new Date('2026-10-12T03:59:59Z');
  assert.equal(easternDate(now), '2026-10-11');
  assert.deepEqual(presetRange('yesterday', data, now), { start: '2026-10-10', end: '2026-10-10', available: true });
  assert.deepEqual(presetRange('l7', data, now), { start: '2026-10-04', end: '2026-10-10', available: true });
  assert.deepEqual(presetRange('season', data, now), { start: '2026-07-01', end: '2026-10-10', available: true });
  assert.deepEqual(presetRange('yesterday', data, new Date('2026-10-12T04:00:00Z')), { start: '2026-10-11', end: '2026-10-11', available: true });
  assert.deepEqual(presetRange('published', data, now), { start: '2026-07-01', end: '2026-10-11', available: true });
  assert.equal(presetRange('custom', data, now), null);
});

test('season matches Analysis July rollover and calendar presets survive DST', () => {
  const data = report(); data.window = { start: '2026-07-01', end: '2027-06-30' };
  assert.deepEqual(presetRange('season', data, new Date('2027-01-04T16:00:00Z')), { start: '2026-07-01', end: '2027-01-03', available: true });
  assert.deepEqual(presetRange('l7', data, new Date('2026-11-02T05:01:00Z')), { start: '2026-10-26', end: '2026-11-01', available: true });
  assert.equal(presetRange('season', data, new Date('2027-07-01T16:00:00Z')).available, false);
});

test('SZN uses available current-season dates and marks partial coverage', () => {
  const data = report(), now = new Date('2026-10-12T12:00:00Z');
  assert.deepEqual(presetRange('season', data, now), { start: '2026-09-28', end: '2026-10-04', available: true, partial: true });
  const range = presetRange('season', data, now);
  assert.equal(buildView(data, { ...filters, ...range }).total.profit_units, 9);
});

test('SZN remains usable when a full-season report is missing the latest results', () => {
  for (const sport of ['nba', 'nhl', 'nfl']) {
    const data = { ...report(), sport, window: { start: '2026-07-01', end: '2026-11-28' } };
    const now = new Date('2026-11-30T17:00:00Z');
    assert.deepEqual(presetRange('season', data, now), { start: '2026-07-01', end: '2026-11-28', available: true, partial: true });
    data.window.end = '2026-11-29';
    assert.deepEqual(presetRange('season', data, now), { start: '2026-07-01', end: '2026-11-29', available: true });
  }
});

test('SZN excludes previous-season and incomplete current-day results', () => {
  const data = report(); data.window = { start: '2026-06-01', end: '2026-07-04' };
  assert.deepEqual(presetRange('season', data, new Date('2026-07-04T16:00:00Z')),
    { start: '2026-07-01', end: '2026-07-03', available: true });
  data.window.end = '2026-06-30';
  assert.equal(presetRange('season', data, new Date('2026-07-04T16:00:00Z')).available, false);
});

test('Yesterday and L7 retain their calendar dates when the report is behind', () => {
  const data = report(), now = new Date('2026-10-12T12:00:00Z');
  assert.deepEqual(presetRange('yesterday', data, now), { start: '2026-10-11', end: '2026-10-11', available: false });
  assert.deepEqual(presetRange('l7', data, now), { start: '2026-10-05', end: '2026-10-11', available: false });
});

test('long charts include every archived event date regardless of selected offers or profit', () => {
  const data = report();
  data.window = { start: '2026-07-01', end: '2026-10-11' };
  data.coverage = { event_dates: ['2026-09-10', '2026-10-01', '2026-10-11'] };
  data.cells = [cell({ profit_units: -3 })];
  assert.deepEqual(chartDates(data, '2026-07-01', '2026-10-11'), ['2026-09-10', '2026-10-01', '2026-10-11']);
  assert.deepEqual(chartDates(data, '2026-10-05', '2026-10-11'), dateRange('2026-10-05', '2026-10-11'));
  data.cells = [];
  assert.equal(chartDates(data, '2026-07-01', '2026-10-11').length, 3);
});
