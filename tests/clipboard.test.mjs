import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../apps/desktop/clipboard.js';

test('copy prefers native bridge and falls back to browser clipboard', async () => {
  const calls = [];
  const clipboard = { writeText: async text => calls.push(['browser', text]) };
  await copyText('native', clipboard, { invoke: async (channel, payload) => calls.push([channel, payload.text]) });
  await copyText('fallback', clipboard, { invoke: async () => { throw new Error('unavailable'); } });
  await copyText('browser', clipboard, null);
  assert.deepEqual(calls, [['clipboard:writeText', 'native'], ['browser', 'fallback'], ['browser', 'browser']]);
  await assert.rejects(copyText('中'.repeat(350000), clipboard, null), /invalid-text/);
  await assert.rejects(copyText(1, clipboard, null), /invalid-text/);
  await assert.rejects(copyText('test', null, null), /unavailable/);
});
