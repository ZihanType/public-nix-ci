import assert from 'node:assert/strict';
import test from 'node:test';
import { selectVerification } from '../verification.mjs';

test('北京时间跨日、定时补做、手动要求与历史缺失', () => {
  const now = Date.parse('2026-01-01T16:01:00Z');
  const choose = (history, event='schedule', requested='auto') => selectVerification({now, history, event, requested});
  const verified = {event:'schedule',completedAt:'2026-01-01T16:00:00Z'};
  assert.equal(choose(undefined), 'history');
  assert.equal(choose([]), 'rollout');
  assert.equal(choose([verified]), 'covered');
  assert.equal(choose([{...verified,completedAt:'2026-01-01T15:59:00Z'}]), 'daily');
  assert.equal(choose([{...verified,event:'workflow_dispatch'}]), 'catchup');
  assert.equal(choose([verified], 'repository_dispatch'), 'regular');
  assert.equal(choose([verified], 'schedule', 'full'), 'manual');
});
