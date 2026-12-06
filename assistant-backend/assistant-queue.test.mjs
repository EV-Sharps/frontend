import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantQueue } from './assistant-queue.mjs';

test('the fourth request waits for a slot and slots release exactly once', async () => {
  const queue = createAssistantQueue();
  const active = await Promise.all(['a', 'b', 'c'].map(user => queue.acquire(user)));
  const waiting = queue.acquire('d');
  assert.deepEqual(queue.stats(), { active: 3, waiting: 1, users: 4 });
  active[0].release();
  const admitted = await waiting;
  assert.equal(admitted.waited, true);
  assert.deepEqual(queue.stats(), { active: 3, waiting: 0, users: 3 });
  active[0].release();
  assert.equal(queue.stats().active, 3);
  active.slice(1).forEach(slot => slot.release()); admitted.release();
  assert.deepEqual(queue.stats(), { active: 0, waiting: 0, users: 0 });
});

test('the queue is FIFO, bounded and prevents duplicate active or waiting users', async () => {
  const queue = createAssistantQueue({ concurrency: 1, maxQueued: 2 });
  const first = await queue.acquire('a'), order = [];
  const second = queue.acquire('b').then(slot => { order.push('b'); return slot; });
  const third = queue.acquire('c').then(slot => { order.push('c'); return slot; });
  await assert.rejects(() => queue.acquire('a'), /already have a question/);
  await assert.rejects(() => queue.acquire('b'), /already have a question/);
  await assert.rejects(() => queue.acquire('d'), /full waiting queue/);
  first.release(); const b = await second; assert.deepEqual(order, ['b']);
  b.release(); const c = await third; assert.deepEqual(order, ['b', 'c']); c.release();
});

test('cancelled waiting requests leave the queue and may try again', async () => {
  const queue = createAssistantQueue({ concurrency: 1 });
  const first = await queue.acquire('a'), abort = new AbortController();
  const waiting = queue.acquire('b', { signal: abort.signal });
  abort.abort(new Error('Disconnected'));
  await assert.rejects(waiting, /Disconnected/);
  assert.deepEqual(queue.stats(), { active: 1, waiting: 0, users: 1 });
  await assert.rejects(() => queue.acquire('c', { signal: abort.signal }), /Disconnected/);
  first.release(); const retried = await queue.acquire('b'); assert.equal(retried.waited, false); retried.release();
});

test('queue expiry removes only the waiting request and returns a useful error', async () => {
  const queue = createAssistantQueue({ concurrency: 1, timeoutMs: 10 });
  const first = await queue.acquire('a');
  await assert.rejects(() => queue.acquire('b'), error => error.status === 429 && /did not use a question/.test(error.message));
  assert.deepEqual(queue.stats(), { active: 1, waiting: 0, users: 1 });
  first.release();
});

test('invalid capacity settings fail validation; a zero-length queue still allows active work', async () => {
  for (const options of [{ concurrency: 0 }, { concurrency: NaN }, { concurrency: 1.5 }, { maxQueued: -1 }, { timeoutMs: 0 }]) {
    assert.throws(() => createAssistantQueue(options), /Invalid/);
  }
  const queue = createAssistantQueue({ concurrency: 1, maxQueued: 0 });
  const first = await queue.acquire('a');
  await assert.rejects(() => queue.acquire('b'), /full waiting queue/);
  first.release();
});
