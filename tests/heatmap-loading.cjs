const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../shared.js'), 'utf8');
const loader = source.slice(source.indexOf('const heatmapLoadState ='), source.indexOf('function recordROISorter('));

function fixture(count = 3) {
  const requests = [], repaints = [], sorts = [], events = {};
  const rows = Array.from({length: count}, (_, i) => ({
    getData: () => ({prop: i % 2 ? 'ast' : 'pts'}),
    reformat: () => repaints.push(i)
  }));
  const context = vm.createContext({
    PAGE: 'nba', SPORT: 'nba', METHOD: 'probit', CURRENT_VIEW: 'table', RES: null, HEATMAP: {},
    TABLE: {
      getRows: () => rows,
      getData: () => { throw new Error('must not clone the full feed'); },
      getSorters: () => [{field: 'roiRecord', dir: 'desc'}],
      setSort: value => sorts.push(value)
    },
    AbortController, setTimeout, clearTimeout, Uint8Array, performance,
    window: {addEventListener: (name, listener) => { events[name] = listener; }},
    pako: {ungzip: bytes => new TextDecoder().decode(bytes)},
    console: {warn() {}},
    fetch: (url, options) => new Promise(resolve => requests.push({url, signal: options.signal,
      respond: value => resolve({ok: true, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(value))})}))
  });
  const data = value => ({grid: {evMin: 0, oddsStep: 100}, xy: {best: {fixture: value}}});
  vm.runInContext(loader, context);
  return {context, requests, repaints, sorts, rows, data, events, load: () => context.loadHeatmapData()};
}

test('concurrent page/profile loads download each prop once and refresh once without cloning the feed', async () => {
  const f = fixture();
  const first = f.load(), second = f.load();
  assert.equal(f.requests.length, 2);
  f.requests.forEach(request => request.respond(f.data(1)));
  await Promise.all([first, second]);
  assert.deepEqual(f.repaints, [0, 1, 2]);
  assert.equal(f.sorts.length, 1);
  assert.equal(f.context.HEATMAP.xy.ast.best.fixture, 1);
  assert.equal(f.context.HEATMAP.xy.pts.best.fixture, 1);
  // A later explicit refresh must still retrieve the latest published history.
  const later = f.load();
  assert.equal(f.requests.length, 4);
  f.requests.slice(2).forEach(request => request.respond(f.data(2)));
  await later;
  assert.equal(f.context.HEATMAP.xy.pts.best.fixture, 2);
});

test('a late previous-method response cannot overwrite the selected method or repaint its rows', async () => {
  const f = fixture();
  const old = f.load();
  f.context.METHOD = 'add';
  const next = f.load();
  assert.ok(f.requests.slice(0, 2).every(request => request.signal.aborted));
  f.requests.slice(2).forEach(request => request.respond(f.data(2)));
  await next;
  f.requests.slice(0, 2).forEach(request => request.respond(f.data(1)));
  await old;
  assert.equal(f.context.HEATMAP.xy.pts.best.fixture, 2);
  assert.equal(f.repaints.length, 3);
});

test('waiting for the initial rows uses one retry timer for simultaneous callers', async () => {
  const f = fixture();
  const timers = new Map(); let nextTimer = 0;
  f.context.setTimeout = callback => { timers.set(++nextTimer, callback); return nextTimer; };
  f.context.clearTimeout = id => timers.delete(id);
  const getRows = f.context.TABLE.getRows;
  f.context.TABLE.getRows = () => [];
  await Promise.all([f.load(), f.load(), f.load()]);
  assert.equal(timers.size, 1);
  f.context.TABLE.getRows = getRows;
  const [id, retry] = [...timers][0]; timers.delete(id);
  const loading = retry();
  assert.equal(f.requests.length, 2);
  f.requests.forEach(request => request.respond(f.data(1)));
  await loading;
  assert.equal(timers.size, 0);
});

test('large row refreshes yield to input tasks and preserve non-ROI sorting', async () => {
  const f = fixture(2400);
  f.context.TABLE.getSorters = () => [{field: 'player', dir: 'asc'}];
  const loading = f.load();
  let paintedAtInput = null;
  const input = new Promise(resolve => setTimeout(() => { paintedAtInput = f.repaints.length; resolve(); }, 0));
  f.requests.forEach(request => request.respond(f.data(1)));
  await Promise.all([loading, input]);
  assert.ok(paintedAtInput < 2400, `input waited for all ${paintedAtInput} rows`);
  assert.equal(f.repaints.length, 2400);
  assert.equal(f.sorts.length, 0);
});

test('a slow initial feed still loads history after startup retries expire', async () => {
  const f = fixture();
  const getRows = f.context.TABLE.getRows;
  f.context.TABLE.getRows = () => [];
  await f.context.loadHeatmapData(0);
  assert.equal(f.requests.length, 0);
  f.context.TABLE.getRows = getRows;
  f.events['odds-rendered']();
  const completion = f.load();
  assert.equal(f.requests.length, 2);
  f.requests.forEach(request => request.respond(f.data(1)));
  await completion;
  f.events['odds-rendered']();
  assert.equal(f.requests.length, 2, 'ordinary odds refreshes must not repeatedly fetch history');
});

test('card view gets history props from the current feed even when its hidden table is empty', async () => {
  const f = fixture(0);
  f.context.CURRENT_VIEW = 'mobile';
  f.context.RES = {data: [{prop: 'pts'}, {prop: 'pts'}, {prop: 'reb'}]};
  const loading = f.load();
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.some(request => request.url.includes('_reb.')));
  f.requests.forEach(request => request.respond(f.data(1)));
  await loading;
  assert.equal(f.context.HEATMAP.xy.reb.best.fixture, 1);
});
