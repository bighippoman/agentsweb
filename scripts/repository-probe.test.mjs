import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRepository } from './repository-probe.mjs';

const throttle = { http_status: 502, code: 'rate_limited', retry_after_seconds: 300 };

test('the second attempt waits for the reset and returns the actual result', async () => {
  const events = [];
  const result = await readRepository(async () => {
    events.push('read');
    if (events.length === 1) throw throttle;
    return 'fresh';
  }, { waitForReset: true, onWait: n => events.push(n), wait: async ms => events.push(ms) });
  assert.deepEqual(events, ['read', 300, 301000, 'read']);
  assert.equal(result, 'fresh');
});

test('a second throttle fails without another wait', async () => {
  let attempts = 0;
  await assert.rejects(readRepository(async () => {
    attempts++;
    throw throttle;
  }, { waitForReset: true, onWait() {}, wait: async () => {} }), err => err === throttle);
  assert.equal(attempts, 2);
});

test('other failures, invalid delays and runs with waiting disabled fail immediately', async () => {
  for (const [waitForReset, override] of [
    [true, {code: 'access_denied'}], [true, {http_status: 500}], [false, {}],
    ...[undefined, 0, -1, 2.5, 3601].map(retry_after_seconds => [true, {retry_after_seconds}]),
  ]) {
    const error = { ...throttle, ...override };
    await assert.rejects(readRepository(async () => { throw error; },
      { waitForReset, onWait: assert.fail, wait: assert.fail }), err => err === error);
  }
});
