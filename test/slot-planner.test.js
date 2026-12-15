import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectAvailableSlot } from '../worker/slot-planner.js';

test('既存投稿との間隔と期限を守り、日本時間の空き枠を選ぶ', () => {
  const options = {
    now: Date.parse('2030-01-01T00:00:00Z'), earliest: '2030-01-01T00:00:00Z',
    latest: '2030-01-01T12:00:00Z', occupied: ['2030-01-01T03:30:00Z'], intervalMinutes: 60
  };
  assert.equal(selectAvailableSlot(options), '2030-01-01T06:00:00.000Z');
  assert.equal(selectAvailableSlot({ ...options, latest: '2030-01-01T05:00:00Z' }), null);
  assert.throws(() => selectAvailableSlot({ ...options, occupied: ['invalid'] }), /Incomplete/);
});
