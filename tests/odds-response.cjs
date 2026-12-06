const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../page-performance.js'), 'utf8'), context);
const fixture = () => ({format: 'odds-v1', contentId: 'a'.repeat(64),
  feed: {data: [[{player:'test', under:false, bookOdds:{fd:100}}, {usage:0}],
    [{player:'test', under:true, bookOdds:{fd:100}}, {usage:0}]], updated:{fd:1}, times:{game:19}},
  shared: {usage:[{weeks:[1,2]}]}});

test('compact rows share context while keeping prices and computations separate', () => {
  const {data, contentId} = context.decodeOddsResponse(fixture());
  assert.equal(contentId, 'a'.repeat(64));
  assert.equal(data.data[0].usage, data.data[1].usage);
  data.data[0].bookOdds.fd = 250; data.data[0].ev = 5;
  assert.equal(data.data[1].bookOdds.fd, 100);
  assert.equal(data.data[1].ev, undefined);
  assert.deepEqual(data.times, {game:19});
});

test('plain legacy feeds and arrays pass through', () => {
  for (const payload of [{data:[]}, []]) {
    const result = context.decodeOddsResponse(payload);
    assert.equal(result.data, payload); assert.equal(result.contentId, null);
  }
});

test('malformed references fail before displaying partially restored odds', () => {
  for (const mutate of [p => p.feed.data[0][1].usage = -1, p => p.feed.data[0][1].usage = 3,
    p => p.feed.data[0][1].bookOdds = 0, p => p.feed.data[0][0].usage = {},
    p => p.shared.usage = [null], p => p.contentId = '', p => p.feed.data[0] = {}]) {
    const payload = fixture(); mutate(payload);
    assert.throws(() => context.decodeOddsResponse(payload), /Invalid compact/);
  }
});
