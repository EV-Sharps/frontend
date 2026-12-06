import { AssistantError } from './assistant-budget.mjs';

// One bounded FIFO per API process. Waiting requests have not reserved quota.
export function createAssistantQueue({ concurrency = 3, maxQueued = 20, timeoutMs = 15000 } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || !Number.isSafeInteger(maxQueued) || maxQueued < 0
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid assistant queue settings');
  const users = new Set(), waiting = [];
  let active = 0;
  const cleanup = entry => {
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
  };
  const grant = (user, waited) => {
    active++;
    let released = false;
    return { waited, release() {
      if (released) return;
      released = true; active--; users.delete(user);
      while (active < concurrency && waiting.length) {
        const entry = waiting.shift(); cleanup(entry);
        if (entry.signal?.aborted) { users.delete(entry.user); entry.reject(entry.signal.reason); }
        else entry.resolve(grant(entry.user, true));
      }
    } };
  };
  return {
    async acquire(user, { signal } = {}) {
      signal?.throwIfAborted();
      if (users.has(user)) throw new AssistantError(429, 'You already have a question in progress. Wait for its answer or stop it first.');
      if (active >= concurrency && waiting.length >= maxQueued) throw new AssistantError(429, 'The assistant has a full waiting queue. Please try again shortly.');
      users.add(user);
      if (active < concurrency) return grant(user, false);
      return new Promise((resolve, reject) => {
        const entry = { user, signal, resolve, reject };
        const cancel = error => {
          const index = waiting.indexOf(entry);
          if (index < 0) return;
          waiting.splice(index, 1); users.delete(user); cleanup(entry); reject(error);
        };
        entry.abort = () => cancel(signal.reason);
        entry.timer = setTimeout(() => cancel(new AssistantError(429, 'The assistant is still busy. Please try again shortly; this waiting attempt did not use a question.')), timeoutMs);
        waiting.push(entry);
        signal?.addEventListener('abort', entry.abort, { once: true });
      });
    },
    stats: () => ({ active, waiting: waiting.length, users: users.size }),
  };
}
