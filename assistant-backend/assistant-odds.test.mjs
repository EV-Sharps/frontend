import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { effectivePrice, fairProbability, feedClock, feedTimestamp, searchPositiveEV, bettingBookCode,
  referenceBookCode, REFERENCE_BOOK_LABELS } from './assistant-odds.mjs';
import { createAssistantTools } from './assistant-tools.mjs';

const now = Date.parse('2026-12-06T00:54:00Z');
const options = { sport: 'nhl', prop: 'atgs', reference_book: 'circa', betting_book: 'best',
  side: 'either', method: 'mult', minimum_ev: 0, limit: 8 };
const row = { player: 'Test Player', team: 'away', game: 'away @ home', dt: '2026-12-05',
  prop: 'atgs', handicap: '0.5', under: false, bookOdds: { circa: '+200/-250', fd: '+250', dk: '+230', pn: '+1000/-1500' } };
const makeFeed = (rows = [row]) => ({ data: structuredClone(rows), times: { 'away @ home': '2026-12-05T22:10:00-05:00' },
  updated: Object.fromEntries(Object.keys(REFERENCE_BOOK_LABELS).map(book => [book, '2026-12-06T00:53:00Z'])) });

test('prediction-market references use raw two-sided quotes for every devig method and exclude self-comparisons', () => {
  for (const reference_book of ['nv', 'kal', 'poly', 'px']) {
    assert.equal(referenceBookCode(REFERENCE_BOOK_LABELS[reference_book]), reference_book);
    for (const method of ['worst', 'probit', 'power', 'mult', 'add']) for (const under of [false, true]) {
      const quote = under ? '-120/100' : '200/-250';
      const feed = makeFeed([{ ...row, under, bookOdds: { [reference_book]: quote, fd: '250/130' } }]);
      const args = { ...options, reference_book, method, side: under ? 'under' : 'over' };
      const report = searchPositiveEV(feed, args, now), result = report.rows[0];
      const p = fairProbability(quote, under, method);
      assert.ok(result, `${reference_book} ${method} ${args.side}`);
      assert.equal(result.fair_probability_percent, Math.round(p * 10000) / 100);
      assert.equal(result.ev_percent, Math.round((p * (under ? 2.3 : 3.5) - 1) * 10000) / 100);
      assert.equal(result.reference_prices_over_under, quote);
      assert.equal(result.reference_book, reference_book);
      assert.equal(result.reference_age_minutes, 1);
      assert.equal(result.betting_book, 'fd');
      assert.equal(feed.data[0].bookOdds[reference_book], quote);
      assert.equal(searchPositiveEV(feed, { ...args, betting_book: reference_book }, now).total_matches, 0);
    }
  }
  assert.throws(() => referenceBookCode('best'), /bookOdds/);
  assert.equal(referenceBookCode('new_feed_book'), 'new_feed_book');
});

test('strict prediction references require fresh paired prices; Polymarket remains a betting offer', () => {
  for (const reference_book of ['nv', 'kal', 'poly', 'px']) {
    const feed = makeFeed([{ ...row, bookOdds: { [reference_book]: '200', fd: '250' } }]);
    const args = { ...options, reference_book, one_sided: 'exclude' };
    assert.equal(searchPositiveEV(feed, args, now).skipped.missing_or_invalid_two_sided_reference, 1);
    feed.data[0].bookOdds[reference_book] = '200/-250';
    feed.updated[reference_book] = '2026-12-06T00:30:00Z';
    assert.equal(searchPositiveEV(feed, args, now).skipped.stale_or_undated_reference, 1);
    delete feed.updated[reference_book];
    assert.equal(searchPositiveEV(feed, args, now).skipped.stale_or_undated_reference, 1);
  }
  const feed = makeFeed([{ ...row, bookOdds: { circa: '200/-250', poly: '250/-300' } }]);
  for (const betting_book of ['best', 'poly', 'polymarket']) {
    const result = searchPositiveEV(feed, { ...options, betting_book }, now).rows[0];
    assert.equal(result.betting_book, 'poly');
    assert.equal(result.raw_odds, 250);
    assert.equal(result.odds, 250);
    assert.equal(result.fee_adjusted, false);
  }
});

test('MCP exposes all references, normalizes names and labels the correct source in both execution paths', async () => {
  const feed = makeFeed([{ ...row, bookOdds: { ...Object.fromEntries(Object.keys(REFERENCE_BOOK_LABELS).map(book => [book, '200/-250'])), fd: '250' } }]);
  for (const shared of [false, true]) {
    const requested = [];
    const tools = await createAssistantTools({ tier: 'sharp', site: 'http://localhost:3000', now: () => now,
      readOdds: async () => feed,
      ...(shared ? { queryPositiveEV: async args => {
        requested.push(args);
        return { ...searchPositiveEV(feed, args, now), source_updates: { [args.reference_book]: feed.updated[args.reference_book] } };
      } } : {}) });
    try {
      const definition = tools.definitions.find(tool => tool.name === 'search_positive_ev');
      for (const [code, label] of Object.entries(REFERENCE_BOOK_LABELS)) {
        assert.equal(definition.parameters.properties.reference_book.type, 'string');
        feed.data[0].bookOdds = { ...Object.fromEntries(Object.keys(REFERENCE_BOOK_LABELS).map(book => [book, '200/-250'])), [code === 'fd' ? 'dk' : 'fd']: '250' };
        for (const name of new Set([code, label.toLowerCase()])) {
          const result = await tools.call('search_positive_ev', { sport: 'nhl', prop: 'atgs', reference_book: name });
          assert.equal(result.rows[0].reference_book, code);
          assert.equal(result.filters.reference_book, code);
          assert.equal(new URL(result.source.url).searchParams.get('devig'), code);
          assert.equal(result.source.label, `NHL ATGS vs ${label}`);
          assert.equal(result.source.updated[code], feed.updated[code]);
          if (shared) assert.equal(requested.at(-1).reference_book, code);
        }
      }
      const discovery = await tools.call('get_available_markets', { sport: 'nhl' });
      assert.deepEqual(discovery.reference_books, REFERENCE_BOOK_LABELS);
      assert.equal((await tools.call('search_positive_ev', { sport: 'nhl', prop: 'atgs', reference_book: 'unpublished_book' })).total_matches, 0);
    } finally { await tools.close(); }
  }
});

test('all devig methods match the odds pages for both sides', async () => {
  const source = await readFile(new URL('../shared.js', import.meta.url), 'utf8');
  const math = source.slice(source.indexOf('function inverseNormalCDF('), source.indexOf('function getKelly2('));
  for (const method of ['worst', 'mult', 'add', 'power', 'probit']) {
    const context = vm.createContext({ METHOD: method, PAGE: 'nhl' });
    vm.runInContext(math, context);
    for (const quote of ['200/-250', '-120/100', '-110/-110', '1500/-2500', '120/-120']) {
      for (const under of [false, true]) {
        const pair = under ? quote.split('/').reverse().join('/') : quote;
        context.quote = pair;
        const expected = vm.runInContext('getFairValue(quote)', context);
        assert.ok(Math.abs(fairProbability(quote, under, method) - expected) < 1e-12, `${method} ${quote} ${under}`);
      }
    }
  }
  for (const quote of ['200', '0/-110', '120/-100', 'not-odds', '-1000/-1000']) assert.equal(fairProbability(quote), null);
});

test('exchange betting prices match the existing fee calculations without changing reference prices', async () => {
  const source = await readFile(new URL('../shared.js', import.meta.url), 'utf8');
  const math = source.slice(source.indexOf('function kalshiFeeRate('), source.indexOf('// Dispatch of book'));
  const context = vm.createContext({ PAGE: 'nhl', DATE: '2026-12-05', KALSHI_FEE_RATE: .07 });
  vm.runInContext(math, context);
  for (const date of ['2026-12-05','2026-12-09']) for (const [book, fn] of [['kal', 'addKalshiFee'], ['px', 'addPXFee'], ['nv', 'addNovigFee']]) {
    for (const odds of [350, 100, -110, -250]) {
      const expected = Number(vm.runInContext(`${fn}('${odds}', {dt:'${date}'})`, context));
      assert.equal(effectivePrice(odds, book, date), expected, `${book} ${odds}`);
    }
  }
  assert.equal(effectivePrice(200, 'nv', '2026-11-30'), 200);
});

test('UTC midnight does not make tonight’s New York slate stale; legacy timestamps use Eastern time', () => {
  assert.equal(feedClock(now).local_date, '2026-12-05');
  assert.equal(feedTimestamp('2026-12-05T19:54:00'), now);
  assert.equal(feedTimestamp('2026-07-05T19:54:00'), Date.parse('2026-07-05T23:54:00Z'));
  const result = searchPositiveEV(makeFeed(), options, now);
  assert.equal(result.total_matches, 1);
  assert.equal(result.rows[0].game_status, 'upcoming');
  assert.equal(result.rows[0].betting_book, 'fd');
  assert.equal(result.rows[0].odds, 250);
  assert.equal(result.rows[0].ev_percent, 11.36);
  assert.equal(result.rows[0].fair_odds, 214);
  assert.equal(result.rows[0].reference_age_minutes, 1);
});

test('under EV uses the offered under price and the under reference probability at the same line', () => {
  const feed = makeFeed([{ ...row, prop: 'sog', handicap: '2.5', under: true,
    bookOdds: { pn: '-120/+100', fd: '-150/+130', dk: '1000' } }]);
  const result = searchPositiveEV(feed, { ...options, prop: 'sog', reference_book: 'pn', side: 'under' }, now);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].side, 'under');
  assert.equal(result.rows[0].line, 2.5);
  assert.equal(result.rows[0].odds, 130);
  assert.equal(result.rows[0].ev_percent, 10);
  assert.equal(searchPositiveEV(feed, { ...options, prop: 'sog', side: 'over' }, now).rows.length, 0);
});

test('current EV excludes stale or missing reference timestamps, started games, restricted quotes and push lines', () => {
  const variants = [
    [feed => { feed.updated.circa = '2026-12-06T00:40:00Z'; }, 'stale_or_undated_reference'],
    [feed => { delete feed.updated.circa; }, 'stale_or_undated_reference'],
    [feed => { feed.updated.circa = '2026-12-06T01:40:00Z'; }, 'stale_or_undated_reference'],
    [feed => { feed.times[row.game] = '2026-12-05T19:30:00-05:00'; }, 'started'],
    [feed => { feed.times = {}; }, 'unknown_start'],
    [feed => { feed.data[0].dt = '2026-12-04'; }, 'mismatched_game_date'],
    [feed => { feed.data[0].handicap = '1'; }, 'unsupported_push_line'],
    [feed => { feed.data[0].circa_blurred = true; }, 'restricted_quote'],
    [feed => { feed.data[0].bookOdds.circa = '200/bad'; }, 'missing_or_invalid_reference'],
  ];
  for (const [change, reason] of variants) {
    const feed = makeFeed(); change(feed);
    const result = searchPositiveEV(feed, options, now);
    assert.equal(result.total_matches, 0, reason);
    assert.equal(result.skipped[reason], 1, reason);
  }
});

test('best price respects freshness, liquidity, betting-book filters, exchange fees and EV thresholds', () => {
  const feed = makeFeed();
  feed.updated.fd = '2026-12-06T00:30:00Z';
  assert.equal(searchPositiveEV(feed, options, now).rows[0].betting_book, 'dk');
  feed.data[0].liquidity = { dk: [0, 100] };
  assert.equal(searchPositiveEV(feed, options, now).rows.length, 0);
  feed.data[0].bookOdds.kal = '300/-400';
  const result = searchPositiveEV(feed, options, now);
  assert.equal(result.rows[0].raw_odds, 300);
  assert.equal(result.rows[0].odds, effectivePrice(300, 'kal', row.dt));
  assert.equal(result.rows[0].fee_adjusted, true);
  assert.equal(feed.data[0].bookOdds.kal, '300/-400');
  assert.equal(searchPositiveEV(feed, { ...options, betting_book: 'fd' }, now).rows.length, 0);
  assert.equal(searchPositiveEV(feed, { ...options, minimum_ev: 100 }, now).rows.length, 0);
  const negligible = makeFeed([{ ...row, bookOdds: { circa: '-110/-110', fd: '100.001' } }]);
  assert.equal(searchPositiveEV(negligible, options, now).rows.length, 0);
});

test('MCP discovers ATGS separately and uses it for price searches and positive EV with matching source links', async () => {
  const requests = [];
  const tools = await createAssistantTools({ tier: 'sharp', site: 'http://localhost:3000', now: () => now,
    readOdds: async args => { requests.push(args); return makeFeed(args.prop === 'atgs' ? [row] : [{ ...row, prop: 'sog' }]); },
    readPresets: async () => ({ available: false }),
  });
  try {
    const markets = await tools.call('get_available_markets', { sport: 'nhl' });
    assert.deepEqual(markets.markets, ['atgs', 'sog']);
    const prices = await tools.call('search_props', { sport: 'nhl', prop: 'ATGS' });
    assert.equal(prices.rows[0].market, 'atgs');
    assert.equal(prices.rows[0].game_status, 'upcoming');
    assert.equal(prices.source.url, 'http://localhost:3000/atgs.html');
    const ev = await tools.call('search_positive_ev', { sport: 'nhl', prop: 'anytime goalscorer', reference_book: 'circa', method: 'mult' });
    assert.equal(ev.rows[0].ev_percent, 11.36);
    assert.equal(ev.filters.side, 'over');
    assert.equal(ev.source.url, 'http://localhost:3000/atgs.html?prop=atgs&devig=circa&method=mult&ou=o');
    assert.equal(requests.length, 2); // One snapshot per dataset for the whole answer.
  } finally { await tools.close(); }
});

test('market discovery reports an unavailable ATGS feed instead of declaring ATGS unsupported', async () => {
  const tools = await createAssistantTools({ tier: 'sharp', now: () => now,
    readOdds: async ({ prop }) => { if (prop === 'atgs') throw new Error('No snapshot'); return makeFeed([{ ...row, prop: 'sog' }]); },
  });
  try {
    const result = await tools.call('get_available_markets', { sport: 'nhl' });
    assert.deepEqual(result.markets, ['sog']);
    assert.deepEqual(result.unavailable_datasets, ['atgs']);
    assert.equal((await tools.call('search_positive_ev', { sport: 'nhl', prop: 'atgs', reference_book: 'circa' })).isError, true);
  } finally { await tools.close(); }
});

test('book names normalize before price filtering and unsupported books never masquerade as missing prices', () => {
  for (const name of ['dk', 'draftkings', 'DraftKings', 'Draft Kings', 'draft_kings']) {
    assert.equal(bettingBookCode(name), 'dk');
    const result = searchPositiveEV(makeFeed(), { ...options, betting_book: name }, now);
    assert.equal(result.filters.betting_book, 'dk');
    assert.equal(result.rows[0].odds, 230);
    assert.equal(result.rows[0].betting_book, 'dk');
  }
  for (const [name, code] of [['FanDuel','fd'], ['bet365','b365'], ['BetMGM','mgm'],
    ['Novig','nv'], ['ProphetX','px'], ['Kalshi','kal'], ['Hard Rock','hr'], ['hr_az','hr_az']]) {
    assert.equal(bettingBookCode(name), code);
  }
  assert.throws(() => searchPositiveEV(makeFeed(), { ...options, betting_book: 'typo' }, now), /Unsupported betting book/);
});

test('Mayfield and Nix screenshot prices qualify identically for DraftKings and dk against Circa Probit', () => {
  const feed = makeFeed([
    { ...row, player:'baker mayfield', prop:'attd', bookOdds:{circa:'+500/-670', dk:'650'} },
    { ...row, player:'bo nix', prop:'attd', bookOdds:{circa:'+395/-500', dk:'450'} },
  ]);
  for (const name of ['dk','draftkings']) {
    const result = searchPositiveEV(feed, { ...options, sport:'nfl', prop:'attd', side:'over', method:'probit', betting_book:name }, now);
    assert.deepEqual(result.rows.map(r => [r.player,r.odds,r.ev_percent,r.fair_odds]), [
      ['baker mayfield',650,10.63,578], ['bo nix',450,1.1,444],
    ]);
    assert.deepEqual(result.skipped, {});
  }
  feed.updated.dk = '2026-12-06T00:30:00Z';
  assert.equal(searchPositiveEV(feed, { ...options, prop:'attd', betting_book:'draftkings' }, now).rows.length, 0,
    'Resolving a book name must not bypass freshness');
});

test('MCP book aliases produce canonical search filters and source links, while unsupported names fail validation', async () => {
  const requested = [];
  const tools = await createAssistantTools({ tier:'sharp', site:'http://localhost:3000', now:() => now,
    readOdds:async () => makeFeed(),
    queryPositiveEV:async args => { requested.push(args); return searchPositiveEV(makeFeed(), args, now); },
  });
  try {
    const result = await tools.call('search_positive_ev', { sport:'nhl', prop:'atgs', reference_book:'circa', betting_book:'draftkings' });
    assert.equal(requested[0].betting_book, 'dk');
    assert.equal(result.rows[0].betting_book, 'dk');
    assert.equal(new URL(result.source.url).searchParams.get('book'), 'dk');
    const invalid = await tools.call('search_positive_ev', { sport:'nhl', prop:'atgs', reference_book:'circa', betting_book:'typo' });
    assert.equal(invalid.isError, true);
    assert.equal(requested.length, 1, 'Invalid books never reach a feed search');
  } finally { await tools.close(); }
});

test('price details return the actual DK quote with freshness even when it cannot qualify for a fresh EV search', async () => {
  const feed = makeFeed();
  feed.updated.dk = '2026-12-06T00:30:00Z';
  const tools = await createAssistantTools({ tier:'sharp', now:() => now, readOdds:async () => feed });
  try {
    const result = await tools.call('get_prop_details', { sport:'nhl', prop:'atgs', player:'Test Player' });
    assert.equal(result.rows[0].prices_over_under.dk, '+230');
    assert.deepEqual(result.rows[0].quote_timing.dk, {updated_at:'2026-12-06T00:30:00.000Z',age_minutes:24,fresh:false});
    assert.equal(result.rows[0].quote_timing.circa.fresh, true);
  } finally { await tools.close(); }
});
