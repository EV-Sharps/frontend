import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class AssistantError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// A persisted request allowance for the initial single-replica beta. Reserve before
// calling the model; failures consume a request too, so retries cannot bypass it.
export function createRequestBudget({ file, monthlyLimit = 1000, dailyUserLimit = 20, now = Date.now }) {
  if (!file || ![monthlyLimit, dailyUserLimit].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid assistant allowance');
  let queue = Promise.resolve();
  return userId => {
    const operation = queue.then(async () => {
      const date = new Date(now()).toISOString(), month = date.slice(0, 7), day = date.slice(0, 10);
      let ledger;
      try {
        ledger = JSON.parse(await readFile(file, 'utf8'));
        if (ledger.version !== 1 || !/^\d{4}-\d{2}$/.test(ledger.month) || !/^\d{4}-\d{2}-\d{2}$/.test(ledger.day)
          || !Number.isSafeInteger(ledger.count) || ledger.count < 0 || !ledger.users
          || typeof ledger.users !== 'object' || Array.isArray(ledger.users)
          || Object.values(ledger.users).some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('Invalid usage ledger');
      } catch (error) {
        if (error.code !== 'ENOENT') throw new AssistantError(503, 'Assistant usage tracking is unavailable. Please try again later.');
        ledger = { version: 1, month, day, count: 0, users: {} };
      }
      if (ledger.month !== month) ledger = { version: 1, month, day, count: 0, users: {} };
      if (ledger.day !== day) { ledger.day = day; ledger.users = {}; }
      const used = Object.hasOwn(ledger.users, userId) ? ledger.users[userId] : 0;
      if (ledger.count >= monthlyLimit) throw new AssistantError(429, 'The assistant has reached its monthly allowance. Please try again next month.');
      if (used >= dailyUserLimit) throw new AssistantError(429, 'You have reached today’s assistant allowance. Please try again tomorrow.');
      ledger.count++;
      Object.defineProperty(ledger.users, userId, { value: used + 1, enumerable: true, writable: true, configurable: true });
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(ledger), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      return { remaining_today: Math.max(0, dailyUserLimit - used - 1) };
    });
    queue = operation.catch(() => {});
    return operation;
  };
}
