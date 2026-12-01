import assert from 'node:assert/strict';
import test from 'node:test';
import { checkpoint, CancelledError } from '../docs/js/task-control.js';

test('after the initial task handoff, checkpoints grant a full slice and observe cancellation', async context => {
  const hadScheduler = Object.hasOwn(globalThis, 'scheduler');
  const scheduler = globalThis.scheduler;
  let time = 0, yields = 0, aborted = false;
  const cancelled = () => aborted;
  context.mock.method(performance, 'now', () => time);
  globalThis.scheduler = {
    async postTask(callback, options) {
      assert.equal(options.priority, 'background');
      yields++;
      if (yields === 2) aborted = true;
      callback();
    },
  };
  try {
    for (time = 0; time < 48; time++) await checkpoint(cancelled);
    assert.equal(yields, 0);
    await Promise.all([checkpoint(cancelled), checkpoint(cancelled)]);
    assert.equal(yields, 1);
    time += 47;
    await checkpoint(cancelled);
    assert.equal(yields, 1);
    time++;
    await assert.rejects(checkpoint(cancelled), CancelledError);
    assert.equal(yields, 2);
    await assert.rejects(checkpoint(cancelled), CancelledError);
    assert.equal(yields, 2);
  } finally {
    if (hadScheduler) globalThis.scheduler = scheduler;
    else delete globalThis.scheduler;
  }
});
