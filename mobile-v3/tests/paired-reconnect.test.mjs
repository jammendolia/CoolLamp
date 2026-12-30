import assert from 'node:assert/strict';
import test from 'node:test';
import { pairedReconnect } from '../src/paired-reconnect.js';

function fixture(attempt) {
  const scheduled = new Map();
  let eligible = true;
  let id = 0;
  const reconnect = pairedReconnect({
    eligible: () => eligible,
    attempt,
    setTimer(callback, delay) {
      scheduled.set(++id, { callback, delay });
      return id;
    },
    clearTimer: timer => scheduled.delete(timer)
  });
  return {
    reconnect,
    delays: () => [...scheduled.values()].map(entry => entry.delay),
    eligible: value => { eligible = value; },
    fire() {
      const [timer, { callback }] = [...scheduled][0];
      scheduled.delete(timer);
      return callback();
    }
  };
}

test('one wake checks immediately and a temporary outage backs off until it recovers', async () => {
  let calls = 0;
  const f = fixture(() => ++calls < 3);
  f.reconnect.wake();
  f.reconnect.lost();
  assert.deepEqual(f.delays(), [0]);
  await f.fire();
  assert.deepEqual(f.delays(), [3000]);
  await f.fire();
  assert.deepEqual(f.delays(), [8000]);
  await f.fire();
  assert.equal(calls, 3);
  assert.deepEqual(f.delays(), []);
  f.reconnect.lost();
  assert.deepEqual(f.delays(), [1000]);
});

test('background suspends pending work and a new foreground wake does not overlap an active read', async () => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  f.reconnect.lost();
  f.eligible(false);
  f.reconnect.suspend();
  assert.deepEqual(f.delays(), []);
  f.eligible(true);
  f.reconnect.wake();
  const active = f.fire();
  f.reconnect.wake();
  assert.deepEqual(f.delays(), []);
  f.eligible(false);
  finish(true);
  await active;
  assert.deepEqual(f.delays(), []);
});
