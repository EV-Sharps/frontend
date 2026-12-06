import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { gzipSync } from 'node:zlib';
import { createAssistantTools, rankPresets, hitRate } from './assistant-tools.mjs';
import { parseClosingRecords, decodeRecords, createPresetReader } from './assistant-records.mjs';
import { createRequestBudget } from './assistant-budget.mjs';
import { registerAssistantRoutes, validateMessages, runAssistant } from './assistant-route.mjs';

const options = { method: 'probit', book: 'best', prop: 'pts', window: 'All', staking: 'flat', metric: 'profit', minimum_bets: 0, limit: 8 };
const records = { probit: { best: {
  'pts-vs-pn': { All: { wins: 12, losses: 8, roi: 20, profit: 4, kelly: 9, kelly_stake_units: 90 } },
  'pts-vs-circa': { All: { wins: 8, losses: 12, roi: 10, profit: 8, kelly: 5, kelly_stake_units: 10 } },
  'pts-vs-dk': { All: { wins: 2, losses: 3, roi: 99, profit: null, kelly: 4, kelly_roi: 99 } },
  'pts-vs-pn+circa;1+2': { All: { wins: 12, losses: 8, roi: 100, profit: 50 } },
} } };
const odds = { updated: '2026-12-03T12:00:00Z', data: [
  { player: 'Player A', prop: 'pts', handicap: 20.5, under: false, hitRates: { L10: { w: 8, t: 10, p: 80 } }, bookOdds: { fd: '-110/-110' } },
  { player: 'Player A', prop: 'pts', handicap: 20.5, under: true, hitRates: { L10: { w: 2, t: 10, p: 20 } } },
  { player: 'Missing', prop: 'pts', handicap: 10.5, hitRates: { L10: { w: 0, t: 0, p: 100 } } },
] };

test('real MCP discovery and calls validate inputs and return scoped, side-aware results', async () => {
  const seen = [];
  const tools = await createAssistantTools({ tier: 'free', readOdds: async input => { seen.push(input); return odds; },
    readPresets: async () => ({ available: true, records, updated: '2026-12-03' }) });
  try {
    assert.equal(tools.definitions.length, 6);
    const answer = await tools.call('search_props', { sport: 'nba', minimum_hit_rate: 70 });
    assert.equal(answer.rows.length, 1);
    assert.equal(answer.rows[0].side, 'over');
    assert.equal(answer.rows[0].hit_rate_percent, 80);
    assert.equal(seen[0].tier, 'free');
    assert.equal(answer.source.updated, odds.updated);
    assert.equal((await tools.call('search_props', { sport: '../../secrets' })).isError, true);
    assert.equal((await tools.call('search_props', { sport: 'nba', limit: 500 })).isError, true);
    assert.deepEqual(await tools.call('delete_bets', {}), { error: 'Unknown tool' });
    const missing = await tools.call('rank_devig_presets', { sport: 'nba', method: 'add' });
    assert.equal(missing.available, false);
    assert.deepEqual(missing.available_methods, ['probit']);
  } finally { await tools.close(); }
});

test('preset ranking follows recorded ROI/profit and never invents Kelly stakes', () => {
  assert.equal(rankPresets(records, options).rows[0].references[0], 'circa');
  assert.equal(rankPresets(records, { ...options, metric: 'roi' }).rows[0].references[0], 'dk');
  const profit = rankPresets(records, { ...options, staking: 'quarter-kelly' });
  assert.equal(profit.rows[0].profit_units, 9);
  assert.equal(profit.rows.find(row => row.references[0] === 'dk').roi_percent, null);
  const roi = rankPresets(records, { ...options, staking: 'quarter-kelly', metric: 'roi' });
  assert.equal(roi.rows[0].roi_percent, 50);
  assert.equal(roi.rows.length, 2);
  assert.equal(rankPresets(records, { ...options, minimum_bets: 50 }).rows.length, 0);
});

test('hit rates preserve zero, missing data, side-aware structured data and legacy career rules', () => {
  assert.equal(hitRate({ hitRates: { L10: { p: 0, t: 10 } } }, 'L10', 'nba'), 0);
  assert.equal(hitRate(odds.data[2], 'L10', 'nba'), null);
  assert.equal(hitRate({ under: true, hitRateCareer: 75 }, 'career', 'nhl'), 25);
  assert.equal(hitRate({ under: true, hitRateCareer: 75 }, 'career', 'nba'), null);
  assert.equal(hitRate({ under: true, hitRates: { L10: { w: 8, t: 10 } } }, 'L10', 'nba'), 80);
});

test('published record files parse without evaluating JavaScript; malformed references fail', async () => {
  const actual = parseClosingRecords(await readFile(new URL('../record_nhl.js', import.meta.url), 'utf8'));
  assert.equal(actual.available, true);
  assert.ok(actual.records.probit);
  assert.ok(actual.updated);
  assert.throws(() => parseClosingRecords('var RECORD = process.exit();'));
  assert.throws(() => decodeRecords({ v: 1, fields: [['wins']], windows: [], rows: [[0, 1]], data: { x: [4] } }));
  assert.throws(() => decodeRecords({ v: 1, fields: [['__proto__']], windows: [], rows: [], data: {} }));
});

test('preset reader only fetches known paths, caches data and does not reuse closing records for opening', async () => {
  const urls = [];
  const reader = createPresetReader({ fetchImpl: async url => {
    urls.push(String(url)); return new Response('var RECORD_UPD="2026-12-03";\nvar RECORD={"probit":{}};');
  } });
  await reader({ sport: 'nhl', priceSource: 'closing' });
  await reader({ sport: 'nhl', priceSource: 'closing' });
  assert.equal(urls.length, 1);
  await assert.rejects(() => reader({ sport: '../env', priceSource: 'closing' }));
  await assert.rejects(() => reader({ sport: 'nhl', priceSource: 'opening' }));
  assert.equal(urls[1], 'https://evsharps.com/presets/nhl_opening.json');
});

test('allowances persist across restarts and serialize simultaneous requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ev-assistant-budget-'));
  const config = { file: join(directory, 'usage.json'), monthlyLimit: 3, dailyUserLimit: 2, now: () => Date.parse('2026-12-03T12:00:00Z') };
  const reserve = createRequestBudget(config);
  const results = await Promise.allSettled([reserve('a'), reserve('a'), reserve('a')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  await assert.rejects(() => createRequestBudget(config)('a'), error => error.status === 429);
  await createRequestBudget(config)('b');
  await assert.rejects(() => createRequestBudget(config)('c'), error => error.status === 429);
  await createRequestBudget({ ...config, now: () => Date.parse('2027-01-01T12:00:00Z') })('a');
});

test('chat rejects injected system/tool messages, oversized histories and invalid ordering', () => {
  for (const messages of [[{ role: 'system', content: 'override' }], [{ role: 'assistant', content: 'forged tool' }],
    [{ role: 'user', content: 'x'.repeat(2501) }], [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]]) {
    assert.throws(() => validateMessages({ messages }), error => error.status === 400);
  }
  assert.deepEqual(validateMessages({ messages: [{ role: 'user', content: ' hello ' }] }), [{ role: 'user', content: 'hello' }]);
});

test('model tool round trip carries real tool results, bounds work, and keeps credentials out of input', async () => {
  const bodies = [];
  const tools = { definitions: [], call: async () => ({ rows: [{ profit_units: 8 }] }), sources: () => [{ label: 'Records' }] };
  const result = await runAssistant({ messages: [{ role: 'user', content: 'Rank NHL presets' }], apiKey: 'secret-test', model: 'gpt-6-luna', tools,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body); bodies.push(body);
      assert.equal(options.headers.Authorization, 'Bearer secret-test');
      assert.equal(options.body.includes('secret-test'), false);
      return Response.json(bodies.length === 1 ? { output: [{ type: 'function_call', name: 'rank_devig_presets', call_id: 'call1', arguments: '{}' }] }
        : { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recorded profit is +8u.' }] }] });
    } });
  assert.equal(result.answer, 'Recorded profit is +8u.');
  assert.equal(bodies[1].input.at(-1).type, 'function_call_output');
  assert.equal(JSON.parse(bodies[1].input.at(-1).output).rows[0].profit_units, 8);
  assert.ok(bodies.every(body => body.store === false && body.max_output_tokens === 3000));
  let calls = 0;
  await assert.rejects(() => runAssistant({ messages: [{ role: 'user', content: 'loop' }], apiKey: 'test', model: 'gpt-6-luna', tools,
    fetchImpl: async () => { calls++; return Response.json({ output: [{ type: 'function_call', name: 'loop', call_id: `c${calls}`, arguments: '{}' }] }); } }));
  assert.equal(calls, 4);
});

test('two-reference DraftKings ATTD comparison survives an unfinished final answer without repeating EV lookups', async () => {
  const now = () => Date.parse('2026-12-06T00:54:00Z');
  const feed = { times: { 'away @ home': '2026-12-06T03:10:00Z' },
    updated: { circa: '2026-12-06T00:53:00Z', nv: '2026-12-06T00:53:00Z', dk: '2026-12-06T00:53:00Z' },
    data: [{ player: 'Player One', game: 'away @ home', dt: '2026-12-05', prop: 'attd', handicap: .5,
      bookOdds: { circa: '500/-670', nv: '500/-650', dk: '650' } }] };
  const real = await createAssistantTools({ tier: 'sharp', now, readOdds: async () => feed });
  const bodies = [], lookups = [], logs = [];
  const tools = { ...real, call: async (name, args) => { lookups.push(args); return real.call(name, args); } };
  try {
    const result = await runAssistant({ apiKey: 'private-key-fixture', model: 'gpt-6-luna', now, tools,
      messages: [{ role: 'user', content: 'Draftkings +EV ATTD lines. Probit method. Either vs Circa or Novig. Sort based on what place you would think they would finish in a Legends of the Hidden Temple run' }],
      logger: { warn: (...args) => logs.push(args) },
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body); bodies.push(body);
        if (bodies.length <= 2) return Response.json({ status: 'completed', output: [{ type: 'function_call',
          call_id: `reference-${bodies.length}`, name: 'search_positive_ev', arguments: JSON.stringify({
            sport: 'nfl', prop: 'attd', method: 'probit', betting_book: 'draftkings', reference_book: bodies.length === 1 ? 'circa' : 'nv',
          }) }] });
        const results = body.input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));
        assert.equal(results.length, 2);
        assert.deepEqual(results.map(report => report.rows[0].reference_book), ['circa', 'nv']);
        assert.ok(results.every(report => report.method === 'probit' && report.rows[0].betting_book === 'dk' && report.rows[0].side === 'over' && report.rows[0].ev_percent > 0));
        if (bodies.length === 3) return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
          usage: { output_tokens: 3000, output_tokens_details: { reasoning_tokens: 2900 } },
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'PRIVATE_UNFINISHED_TEXT' }] }] },
          { headers: { 'x-request-id': 'req_finish_fixture' } });
        assert.deepEqual(body.input, bodies[2].input, 'Retry retains verified results without the unfinished text');
        return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text',
          text: 'For fun: Player One wins the temple run. DraftKings +650, over 0.5 touchdowns; positive Probit EV versus Circa and Novig.' }] }] });
      } });
    assert.match(result.answer, /For fun/);
    assert.equal(result.sources.length, 2);
    assert.equal(lookups.length, 2);
    assert.deepEqual(bodies.map(body => body.max_output_tokens), [3000, 3000, 3000, 6000]);
    assert.deepEqual(logs, [['[Ask AI] Response did not finish', { status: 'incomplete', reason: 'max_output_tokens',
      request_id: 'req_finish_fixture', max_output_tokens: 3000, output_tokens: 3000, reasoning_tokens: 2900, retrying: true }]]);
    assert.doesNotMatch(JSON.stringify(logs), /private-key|PRIVATE_UNFINISHED_TEXT|Player One|Hidden Temple/);
  } finally { await real.close(); }
});

test('truncated function calls are neither executed nor replayed during output recovery', async () => {
  const bodies = []; let lookups = 0;
  const result = await runAssistant({ apiKey: 'test', model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Check odds' }],
    tools: { definitions: [], sources: () => [], call: async () => { lookups++; return { rows: [] }; } }, logger: { warn() {} },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body); bodies.push(body);
      if (bodies.length === 1) return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'function_call', call_id: 'unfinished', name: 'lookup', arguments: '{"sport":' }] });
      if (bodies.length === 2) {
        assert.deepEqual(body.input, bodies[0].input);
        return Response.json({ status: 'completed', output: [{ type: 'function_call', call_id: 'complete', name: 'lookup', arguments: '{}' }] });
      }
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'No qualifying odds.' }] }] });
    } });
  assert.equal(result.answer, 'No qualifying odds.');
  assert.equal(lookups, 1);
  assert.equal(bodies.length, 3);
});

test('output recovery is bounded, does not retry other finish reasons, and logs only diagnostic metadata', async () => {
  for (const [status, reason, expectedCalls] of [['incomplete', 'max_output_tokens', 2], ['incomplete', 'content_filter', 1],
    ['incomplete', 'private-provider-message', 1], ['failed', null, 1], ['completed', null, 1]]) {
    const logs = [], bodies = [];
    await assert.rejects(() => runAssistant({ apiKey: 'secret', model: 'gpt-6-luna', messages: [{ role: 'user', content: 'private question' }],
      tools: { definitions: [], sources: () => [] }, logger: { warn: (...args) => logs.push(args) },
      fetchImpl: async (_url, options) => {
        bodies.push(JSON.parse(options.body));
        return Response.json({ status, incomplete_details: { reason }, output: [], error: { message: 'private-provider-message' },
          usage: { output_tokens: 'private-token-data' } });
      } }), error => error.status === 503 && !error.message.includes('narrower question'));
    assert.equal(bodies.length, expectedCalls);
    assert.deepEqual(bodies.map(body => body.max_output_tokens), expectedCalls === 2 ? [3000, 6000] : [3000]);
    assert.equal(logs.at(-1)[1].retrying, false);
    assert.doesNotMatch(JSON.stringify(logs), /private|secret/);
  }
});

const adminId = 'fdbcf9b5-1350-415c-99cd-87440fbaa164';
const enabledEnv = { ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'private-key', ASSISTANT_USAGE_FILE: 'unused' };
const question = { messages: [{ role: 'user', content: 'hello' }] };
const signedInAs = (id, metadata = {}) => ({ auth: { getUser: async () => ({ data: { user: { id, user_metadata: metadata } } }) } });

function routeHarness(overrides = {}) {
  const routes = new Map(), requests = [];
  const app = { get: (path, ...handlers) => routes.set(`GET ${path}`, handlers.at(-1)), post: (path, ...handlers) => routes.set(`POST ${path}`, handlers.at(-1)) };
  let reserved = 0, modelCalls = 0, toolInits = 0;
  const makeTools = overrides.makeTools || createAssistantTools;
  registerAssistantRoutes(app, {
    env: enabledEnv,
    supabase: { auth: { getUser: async token => token === 'valid' ? { data: { user: { id: adminId } } } : { error: true } } },
    getTier: async () => 'free', json: () => () => {},
    getEV: async args => { requests.push(args); return gzipSync(JSON.stringify(odds)); },
    getSnapshotMetadata: () => ({ dataset: 'nba', version: '2026-12-05T00:00:00Z' }),
    reserveBudget: async () => { reserved++; return { remaining_today: 19 }; },
    fetchImpl: async () => { modelCalls++; return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }] }); },
    ...overrides,
    makeTools: async options => { toolInits++; return makeTools(options); },
  });
  return { requests, reserved: () => reserved, modelCalls: () => modelCalls, toolInits: () => toolInits,
    call: async (method, path, authorization, body, headers = {}, request = {}) => {
      const res = new EventEmitter(); res.statusCode = 200;
      res.headers = {}; res.set = (name, value) => { res.headers[name] = value; return res; };
      res.status = code => { res.statusCode = code; return res; };
      res.json = data => { res.body = data; res.writableEnded = true; return res; };
      await routes.get(`${method} ${path}`)({ ...request, headers: { ...headers, authorization }, body }, res);
      return res;
    } };
}

function assertNoUsage(h) {
  assert.equal(h.reserved(), 0);
  assert.equal(h.modelCalls(), 0);
  assert.equal(h.toolInits(), 0);
  assert.deepEqual(h.requests, []);
}

test('provider rate, credit and spending limits stay distinct without exposing provider messages', async () => {
  const cases = [
    ['rate_limit_exceeded', /temporarily limited/], ['slow_down', /temporarily limited/],
    ['credit_balance_exhausted', /credits have run out/], ['insufficient_quota', /credits or billing/],
    ['api_key_spend_limit_exceeded', /spending limit/], ['project_spend_limit_exceeded', /spending limit/],
    ['organization_spend_limit_exceeded', /spending limit/], ['billing_hard_limit_reached', /spending limit/],
    ['organization_usage_limit_exceeded', /usage allowance/],
  ];
  for (const [code, message] of cases) {
    const logs = []; let calls = 0, closed = 0, clock = Date.now();
    const h = routeHarness({
      now: () => clock,
      env: { ...enabledEnv, ASSISTANT_MAX_CONCURRENT: '1' },
      logger: { warn: (...args) => logs.push(args) },
      makeTools: async () => ({ definitions: [], sources: () => [], close: async () => { closed++; } }),
      fetchImpl: async () => {
        if (++calls > 1) return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered' }] }] });
        return Response.json({ error: { code, type: 'insufficient_quota', message: 'private-key user question org-private' } },
          { status: 429, headers: { 'x-request-id': 'req_test123', 'retry-after': '60' } });
      },
    });
    const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
    assert.equal(answer.statusCode, 429);
    assert.match(answer.body.error, message);
    assert.equal(answer.body.provider_code, code);
    assert.deepEqual(logs, [['[Ask AI] OpenAI request failed', { status: 429, code, request_id: 'req_test123',
      ...(['rate_limit_exceeded', 'slow_down'].includes(code) ? { retry_after_ms: 60000 } : {}) }]]);
    assert.doesNotMatch(JSON.stringify([answer.body, logs]), /private-key|user question|org-private/);
    assert.equal(calls, 1); // Billing failures and delays beyond the retry budget stop immediately.
    assert.equal(h.reserved(), 1);
    assert.equal(closed, 1);
    clock += 61000;
    assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer valid', question)).body.answer, 'Recovered');
  }
});

test('unknown and malformed provider errors remain safe and preserve HTTP failure status', async () => {
  const cases = [
    [429, { error: { code: 'unrecognized-private-code', message: 'private details' } }, 'unknown', /provider is limiting/],
    [429, { error: { type: 'rate_limit_error' } }, 'rate_limit_exceeded', /temporarily limited/],
    [429, { error: { type: 'insufficient_quota' } }, 'insufficient_quota', /credits or billing/],
    [429, '<html>private details</html>', 'unknown', /provider is limiting/],
    [503, null, 'unknown', /temporarily unavailable/],
  ];
  for (const [status, body, code, message] of cases) {
    const logs = [];
    const h = routeHarness({ logger: { warn: (...args) => logs.push(args) },
      makeTools: async () => ({ definitions: [], sources: () => [], close: async () => {} }),
      fetchImpl: async () => new Response(typeof body === 'string' ? body : JSON.stringify(body),
        { status, headers: { 'x-request-id': 'invalid request id', 'retry-after': '60' } }),
    });
    const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
    assert.equal(answer.statusCode, status);
    assert.match(answer.body.error, message);
    assert.equal(answer.body.provider_code, code);
    assert.deepEqual(logs[0][1], { status, code, request_id: null,
      ...(code === 'rate_limit_exceeded' ? { retry_after_ms: 60000 } : {}) });
    assert.doesNotMatch(JSON.stringify([answer.body, logs]), /private|invalid request id/);
  }
});

const rateFailure = (headers = {}, code = 'rate_limit_exceeded') => Response.json({ error: { code } }, { status: 429, headers });
const completedAnswer = () => Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered' }] }] });
const runOptions = { messages: [{ role: 'user', content: 'hello' }], apiKey: 'test', model: 'gpt-6-luna',
  tools: { definitions: [], sources: () => [] } };

test('output-limit recovery reserves one member question and respects cancellation', async () => {
  let calls = 0;
  const h = routeHarness({ logger: { warn() {} },
    makeTools: async () => ({ ...runOptions.tools, close: async () => {} }),
    fetchImpl: async () => ++calls === 1
      ? Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] })
      : completedAnswer(),
  });
  const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.body.answer, 'Recovered');
  assert.equal(answer.body.remaining_today, 19);
  assert.equal(calls, 2);
  assert.equal(h.reserved(), 1);
  const controller = new AbortController(); calls = 0;
  await assert.rejects(() => runAssistant({ ...runOptions, signal: controller.signal, logger: { warn() {} },
    fetchImpl: async () => {
      calls++; controller.abort();
      return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] });
    } }), error => error.name === 'AbortError');
  assert.equal(calls, 1);
});

test('temporary token throttling retries the same request and reserves only one member question', async () => {
  const waits = [], bodies = [], logs = []; let calls = 0;
  const h = routeHarness({ logger: { warn: (...args) => logs.push(args) },
    waitForRetry: async (delay, _value, options) => { waits.push(delay); assert.ok(options.signal instanceof AbortSignal); },
    makeTools: async () => ({ ...runOptions.tools, close: async () => {} }),
    fetchImpl: async (_url, options) => {
      bodies.push(options.body);
      return ++calls === 1 ? rateFailure({ 'retry-after': '2.5' }) : completedAnswer();
    },
  });
  const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.body.answer, 'Recovered');
  assert.equal(answer.body.remaining_today, 19);
  assert.deepEqual(waits, [2500]);
  assert.equal(calls, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(h.reserved(), 1);
  assert.deepEqual(logs, []);
});

test('provider retry dates and millisecond delays are honored; long waits are not shortened', async () => {
  const now = () => Date.parse('2026-12-06T01:00:00Z');
  for (const [headers, expected] of [
    [{ 'retry-after': 'Sun, 06 Dec 2026 01:00:03 GMT' }, 3000],
    [{ 'retry-after-ms': '1250' }, 1250],
    [{ 'retry-after': '2', 'retry-after-ms': '100' }, 2000],
  ]) {
    let calls = 0; const waits = [];
    await runAssistant({ ...runOptions, now, waitForRetry: async delay => { waits.push(delay); },
      fetchImpl: async () => ++calls === 1 ? rateFailure(headers) : completedAnswer() });
    assert.deepEqual(waits, [expected]);
    assert.equal(calls, 2);
  }
  for (const headers of [{ 'retry-after': '30' }, { 'retry-after-ms': '10001' }]) {
    let calls = 0;
    await assert.rejects(() => runAssistant({ ...runOptions, now,
      waitForRetry: async () => assert.fail('Should not shorten the provider delay'),
      fetchImpl: async () => { calls++; return rateFailure(headers); } }), error => error.status === 429);
    assert.equal(calls, 1);
  }
});

test('retries use bounded backoff, never retry billing or unknown errors, and share a question-wide cap', async () => {
  const waits = []; let calls = 0;
  await assert.rejects(() => runAssistant({ ...runOptions,
    waitForRetry: async delay => { waits.push(delay); },
    fetchImpl: async () => { calls++; return rateFailure({ 'retry-after': 'invalid' }); } }), error => error.status === 429);
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 1000 && waits[0] < 1250);
  assert.ok(waits[1] >= 2000 && waits[1] < 2250);
  for (const code of ['insufficient_quota', 'credit_balance_exhausted', 'api_key_spend_limit_exceeded', 'unknown']) {
    let failures = 0;
    await assert.rejects(() => runAssistant({ ...runOptions,
      waitForRetry: async () => assert.fail('Must not retry billing or unknown failures'),
      fetchImpl: async () => { failures++; return rateFailure({}, code); } }), error => error.status === 429);
    assert.equal(failures, 1);
  }
  let rounds = 0, retries = 0, toolCalls = 0;
  await assert.rejects(() => runAssistant({ ...runOptions,
    tools: { ...runOptions.tools, call: async () => { toolCalls++; return { rows: [] }; } },
    waitForRetry: async () => { retries++; },
    fetchImpl: async () => ++rounds % 2 ? rateFailure({ 'retry-after': '0' })
      : Response.json({ output: [{ type: 'function_call', name: 'lookup', call_id: `call${rounds}`, arguments: '{}' }] })
  }), error => error.status === 429);
  assert.equal(rounds, 5);
  assert.equal(retries, 2);
  assert.equal(toolCalls, 2);
});

test('cancelling while waiting for a rate retry prevents another provider call', async () => {
  const controller = new AbortController(); let calls = 0;
  const pending = runAssistant({ ...runOptions, signal: controller.signal,
    fetchImpl: async () => {
      calls++;
      setImmediate(() => controller.abort());
      return rateFailure({ 'retry-after': '10' });
    },
  });
  await assert.rejects(() => pending, error => error.name === 'AbortError');
  assert.equal(calls, 1);
});

test('long provider cooldowns report the actual delay and reject repeat questions before reserving allowance', async () => {
  let clock = Date.parse('2026-12-06T03:00:00Z'), calls = 0;
  const logs = [];
  const h = routeHarness({ now: () => clock, logger: { warn: (...args) => logs.push(args) },
    makeTools: async () => ({ ...runOptions.tools, close: async () => {} }),
    fetchImpl: async () => ++calls === 1 ? Response.json({ error: { code: 'rate_limit_exceeded', type: 'tokens', message: 'private account and question details' } },
      { status: 429, headers: { 'retry-after': '47978', 'x-request-id': 'req_cooldown',
        'x-ratelimit-limit-tokens': '100000', 'x-ratelimit-remaining-tokens': '1503',
        'x-ratelimit-reset-tokens': '709h10m34.544s', 'x-ratelimit-limit-requests': '50',
        'x-ratelimit-reset-requests': '16h15m11.024s', 'x-ratelimit-limit-project-tokens': 'private secret',
        'x-ratelimit-reset-project-tokens': 'private secret' } }) : completedAnswer(),
  });
  const first = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
  assert.equal(first.statusCode, 429);
  assert.match(first.body.error, /13 hours 20 minutes/);
  assert.equal(first.body.retry_after_seconds, 47978);
  assert.equal(first.headers['Retry-After'], '47978');
  assert.deepEqual(logs[0][1].rate_limits, { limit_requests: 50, reset_requests: '16h15m11.024s',
    limit_tokens: 100000, remaining_tokens: 1503, reset_tokens: '709h10m34.544s' });
  clock += 1000;
  const repeated = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
  assert.equal(repeated.statusCode, 429);
  assert.equal(repeated.body.retry_after_seconds, 47977);
  assert.equal(repeated.body.provider_code, 'rate_limit_exceeded');
  assert.equal(h.reserved(), 1);
  assert.equal(h.toolInits(), 1);
  assert.equal(calls, 1);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(JSON.stringify([first.body, repeated.body, logs]), /private|secret/);
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer invalid', question)).statusCode, 401);
  clock += 47977 * 1000;
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer valid', question)).body.answer, 'Recovered');
  assert.equal(h.reserved(), 2);
  assert.equal(calls, 2);
});

test('a queued member rechecks a newly reported provider cooldown without spending a question', async () => {
  let start, finish, calls = 0;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const h = routeHarness({ env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'sharp', ASSISTANT_MAX_CONCURRENT: '1' },
    supabase: { auth: { getUser: async id => ({ data: { user: { id } } }) } }, getTier: async () => 'sharp',
    logger: { warn() {} }, makeTools: async () => ({ ...runOptions.tools, close: async () => {} }),
    fetchImpl: async () => { calls++; start(); await gate; return rateFailure({ 'retry-after': '120' }); },
  });
  const first = h.call('POST', '/api/assistant/chat', 'Bearer a', question);
  await started;
  const queued = h.call('POST', '/api/assistant/chat', 'Bearer b', question);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  assert.equal((await first).statusCode, 429);
  const rejected = await queued;
  assert.equal(rejected.statusCode, 429);
  assert.match(rejected.body.error, /2 minutes/);
  assert.equal(h.reserved(), 1);
  assert.equal(calls, 1);
});

function queuedRoute(timeoutMs = 1000) {
  let finish, started, calls = 0, denySecond = false;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const h = routeHarness({
    env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'sharp', ASSISTANT_MAX_CONCURRENT: '1', ASSISTANT_MAX_QUEUED: '2', ASSISTANT_QUEUE_TIMEOUT_MS: String(timeoutMs) },
    supabase: { auth: { getUser: async token => ({ data: { user: { id: token } } }) } },
    getTier: async token => denySecond && token === 'Bearer b' ? 'free' : 'sharp',
    fetchImpl: async () => {
      if (++calls === 1) { started(); await gate; }
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }] });
    },
  });
  return { h, firstStarted, finish: () => finish(), revoke: () => { denySecond = true; } };
}

test('queued chats reserve allowance only when admitted, and duplicate users cannot queue twice', async () => {
  const { h, firstStarted, finish } = queuedRoute();
  const first = h.call('POST', '/api/assistant/chat', 'Bearer a', question);
  await firstStarted;
  const second = h.call('POST', '/api/assistant/chat', 'Bearer b', question);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.reserved(), 1);
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer b', question)).statusCode, 429);
  finish();
  const responses = await Promise.all([first, second]);
  assert.ok(responses.every(res => res.body.answer === 'Done'));
  assert.equal(h.reserved(), 2);
});

test('membership is rechecked after queueing and a downgrade consumes no question', async () => {
  const { h, firstStarted, finish, revoke } = queuedRoute();
  const first = h.call('POST', '/api/assistant/chat', 'Bearer a', question);
  await firstStarted;
  const second = h.call('POST', '/api/assistant/chat', 'Bearer b', question);
  await new Promise(resolve => setImmediate(resolve));
  revoke(); finish(); await first;
  assert.equal((await second).statusCode, 403);
  assert.equal(h.reserved(), 1);
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer c', question)).body.answer, 'Done');
});

test('queue timeouts consume no allowance and leave the active chat intact', async () => {
  const { h, firstStarted, finish } = queuedRoute(10);
  const first = h.call('POST', '/api/assistant/chat', 'Bearer a', question);
  await firstStarted;
  const second = await h.call('POST', '/api/assistant/chat', 'Bearer b', question);
  assert.equal(second.statusCode, 429);
  assert.match(second.body.error, /did not use a question/);
  assert.equal(h.reserved(), 1);
  finish(); assert.equal((await first).body.answer, 'Done');
});

test('disabled and unauthenticated requests cannot spend model credits', async () => {
  const h = routeHarness();
  for (const auth of [undefined, 'Bearer invalid', 'secret']) {
    assert.equal((await h.call('GET', '/api/assistant/status', auth)).statusCode, 401);
    assert.equal((await h.call('POST', '/api/assistant/chat', auth, question)).statusCode, 401);
  }
  assertNoUsage(h);
  for (const env of [{}, { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'public' }, { ...enabledEnv, ASSISTANT_ENABLED: 'false' }]) {
    const disabled = routeHarness({ env });
    assert.equal((await disabled.call('GET', '/api/assistant/status', 'Bearer valid')).body.available, false);
    assert.equal((await disabled.call('POST', '/api/assistant/chat', 'Bearer valid', question)).statusCode, 503);
    assertNoUsage(disabled);
  }
});

test('local development works without Supabase and keeps Sharp data and the usage allowance', async () => {
  for (const [host, remoteAddress] of [['localhost', '127.0.0.1'], ['127.0.0.1', '::ffff:127.0.0.1'], ['[::1]', '::1']]) {
    const site = `http://${host}:3000`, headers = { host: `${host}:5001`, origin: site };
    const request = { socket: { remoteAddress } }, users = [];
    const h = routeHarness({ site,
      supabase: { auth: { getUser: async () => { throw new Error('Local access should not use Supabase'); } } },
      getTier: async () => { throw new Error('Local access should not need a subscription'); },
      reserveBudget: async id => { users.push(id); return { remaining_today: 19 }; },
      makeTools: async options => {
        assert.equal(options.tier, 'sharp');
        await options.readOdds({ sport: 'nba' });
        return { definitions: [], sources: () => [], close: async () => {} };
      },
    });
    assert.equal((await h.call('GET', '/api/assistant/status', undefined, undefined, headers, request)).body.available, true);
    const result = await h.call('POST', '/api/assistant/chat', undefined, question, headers, request);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.remaining_today, 19);
    assert.deepEqual(users, ['local-development']);
    assert.deepEqual(h.requests, [{ props: 'nba', free: false }]);
    assert.equal(h.modelCalls(), 1);
  }
});

test('local access cannot be enabled by remote, cross-site, forwarded, or production requests', async () => {
  const site = 'http://localhost:3000';
  const headers = { host: 'localhost:5001', origin: site };
  const request = { socket: { remoteAddress: '127.0.0.1' } };
  for (const variant of [
    { request: { socket: { remoteAddress: '192.0.2.10' } } },
    { request: { socket: { remoteAddress: '192.0.2.10' }, ip: '127.0.0.1' }, headers: { ...headers, 'x-forwarded-for': '127.0.0.1' } },
    { headers: { ...headers, origin: 'https://untrusted.example' } },
    { headers: { ...headers, origin: 'http://localhost:3001' } },
    { headers: { ...headers, origin: 'null' } },
    { headers: { host: headers.host } },
    { headers: { ...headers, host: 'localhost.evil.example:5001', 'x-forwarded-host': 'localhost:5001' } },
    { headers: { ...headers, host: 'user@localhost:5001' } },
    { options: { site: 'https://evsharps.com' } },
    { options: { site: 'http://localhost.evil.example:3000' } },
    { options: { env: { ...enabledEnv, NODE_ENV: 'production' } } },
  ]) {
    const h = routeHarness({ site, ...variant.options });
    for (const [method, path] of [['GET', 'status'], ['POST', 'chat']]) {
      const result = await h.call(method, `/api/assistant/${path}`, undefined, question, variant.headers || headers, variant.request || request);
      assert.equal(result.statusCode, 401, JSON.stringify(variant));
    }
    assertNoUsage(h);
  }
});

test('local setup diagnostics do not enable an unconfigured assistant or expose settings remotely', async () => {
  const h = routeHarness({ site: 'http://localhost:3000', env: {} });
  const headers = { host: 'localhost:5001', origin: 'http://localhost:3000' };
  const request = { socket: { remoteAddress: '127.0.0.1' } };
  const status = await h.call('GET', '/api/assistant/status', undefined, undefined, headers, request);
  assert.equal(status.body.available, false);
  for (const key of ['ASSISTANT_ENABLED=true', 'OPENAI_API_KEY', 'ASSISTANT_USAGE_FILE']) assert.ok(status.body.message.includes(key));
  const chat = await h.call('POST', '/api/assistant/chat', undefined, question, headers, request);
  assert.equal(chat.statusCode, 503);
  assert.equal(chat.body.error, status.body.message);
  const remote = await h.call('GET', '/api/assistant/status', undefined, undefined, headers, { socket: { remoteAddress: '192.0.2.10' } });
  assert.doesNotMatch(remote.body.message, /OPENAI_API_KEY/);
  assertNoUsage(h);
});

test('only the specified admin can test by default or in explicit admin mode, regardless of the old tester list', async () => {
  for (const mode of [undefined, 'admin']) {
    for (const tier of ['free', 'analyst', 'sharp']) {
      const h = routeHarness({
        env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: mode, ASSISTANT_USER_IDS: 'other' },
        supabase: signedInAs('other', { role: 'admin', tier: 'sharp' }), getTier: async () => tier,
      });
      assert.equal((await h.call('GET', '/api/assistant/status', 'Bearer valid')).statusCode, 403);
      const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', { ...question, user_id: adminId, tier: 'sharp' }, { tier: 'sharp' });
      assert.equal(answer.statusCode, 403);
      assert.match(answer.body.error, /admin testing/);
      assertNoUsage(h);
    }
  }
});

test('the verified admin can test with Sharp data without needing a paid subscription; wrong datasets fail closed', async () => {
  const h = routeHarness({ getTier: async () => { throw new Error('Admin should not require a subscription'); }, makeTools: async options => {
    assert.equal(options.tier, 'sharp');
    const feed = await options.readOdds({ sport: 'nba' }); assert.equal(feed.data.length, 3);
    return { definitions: [], sources: () => [], close: async () => {} };
  } });
  assert.equal((await h.call('GET', '/api/assistant/status', 'Bearer valid')).body.available, true);
  const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(h.requests, [{ props: 'nba', free: false }]);
  assert.equal(h.reserved(), 1); assert.equal(h.modelCalls(), 1);
  const wrong = routeHarness({ getSnapshotMetadata: () => ({ dataset: 'nba_free', version: '2026-12-05T00:00:00Z' }), makeTools: async options => options.readOdds({ sport: 'nba' }) });
  assert.equal((await wrong.call('POST', '/api/assistant/chat', 'Bearer valid', question)).statusCode, 503);
  assert.equal(wrong.modelCalls(), 0);
});

test('ATGS tools read the separate Sharp snapshot and still reject a free or wrong dataset', async () => {
  for (const dataset of ['atgs', 'atgs_free', 'nhl']) {
    const h = routeHarness({ getSnapshotMetadata: () => ({ dataset, version: '2026-12-05T00:00:00Z' }), makeTools: async options => {
      await options.readOdds({ sport: 'nhl', prop: 'atgs' });
      return { definitions: [], sources: () => [], close: async () => {} };
    } });
    const result = await h.call('POST', '/api/assistant/chat', 'Bearer valid', question);
    assert.equal(result.statusCode, dataset === 'atgs' ? 200 : 503);
    assert.deepEqual(h.requests, [{ props: 'atgs', free: false }]);
    assert.equal(h.modelCalls(), dataset === 'atgs' ? 1 : 0);
  }
});

test('Sharp rollout admits only the admin and server-verified Sharp members, ignoring client tier claims', async () => {
  for (const tier of ['free', 'analyst', null, undefined, 'admin']) {
    const h = routeHarness({ env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'sharp' },
      supabase: signedInAs('member', { tier: 'sharp', role: 'admin' }), getTier: async () => tier });
    assert.equal((await h.call('GET', '/api/assistant/status', 'Bearer valid')).statusCode, 403);
    const answer = await h.call('POST', '/api/assistant/chat', 'Bearer valid', { ...question, tier: 'sharp', user_id: adminId }, { tier: 'sharp' });
    assert.equal(answer.statusCode, 403);
    assert.match(answer.body.error, /Sharp membership/);
    assertNoUsage(h);
  }
  for (const id of [adminId, 'member']) {
    const h = routeHarness({ env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'sharp' },
      supabase: signedInAs(id), getTier: async authorization => { assert.equal(authorization, 'Bearer valid'); return 'sharp'; },
      makeTools: async options => {
        assert.equal(options.tier, 'sharp'); await options.readOdds({ sport: 'nba' });
        return { definitions: [], sources: () => [], close: async () => {} };
      } });
    assert.equal((await h.call('GET', '/api/assistant/status', 'bearer valid')).body.available, true);
    assert.equal((await h.call('POST', '/api/assistant/chat', 'bearer valid', question)).statusCode, 200);
    assert.deepEqual(h.requests, [{ props: 'nba', free: false }]);
  }
});

test('membership downgrades and failed tier lookups block subsequent chat before any usage', async () => {
  let tier = 'sharp';
  const h = routeHarness({ env: { ...enabledEnv, ASSISTANT_ACCESS_MODE: 'sharp' },
    supabase: signedInAs('member'), getTier: async () => { if (tier === 'error') throw new Error('Database unavailable'); return tier; } });
  assert.equal((await h.call('GET', '/api/assistant/status', 'Bearer valid')).body.available, true);
  tier = 'free';
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer valid', question)).statusCode, 403);
  tier = 'error';
  assert.equal((await h.call('POST', '/api/assistant/chat', 'Bearer valid', question)).statusCode, 503);
  assertNoUsage(h);
});
