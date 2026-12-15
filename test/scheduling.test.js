import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countdownDays, eventDateFromInput, publicationPlan } from '../worker/scheduling.js';

const now = Date.parse('2026-12-07T01:00:00Z');
const main = { id: '1', account: 'main', content: '焼き菓子の試食会' };
const channelEnv = { BUFFER_MAIN_CHANNEL_ID: 'main-channel', BUFFER_SUB_CHANNEL_ID: 'sub-channel' };

test('月日を日本時間の次の開催日に解釈し、存在しない日付は保存しない', () => {
  assert.equal(eventDateFromInput('12/20', now), '2026-12-20');
  assert.equal(eventDateFromInput('１月５日', now), '2027-01-05');
  assert.equal(eventDateFromInput('2028年2月29日', now), '2028-02-29');
  assert.equal(eventDateFromInput('2026-02-30', now), null);
});

test('カウントダウンは開催日から逆算し、判定できない場合は予約を保留する', async () => {
  assert.equal(countdownDays('試食会まであと３日！'), 3);
  assert.equal(countdownDays('試食会開催3日前！'), 3);
  assert.equal(countdownDays('3日前に作りました'), null);
  assert.equal(countdownDays('開催3日前！ 別の開催まであと5日！'), -1);
  const date = await publicationPlan(main, channelEnv, { days: 3, date: '2026-12-20' }, now);
  assert.equal(date.dueAt, '2026-12-17T09:00:00.000Z');
  assert.match((await publicationPlan(main, channelEnv, { days: 3 }, now)).issue, /イベント/);
  assert.match((await publicationPlan(main, channelEnv, { days: 3, date: '2026-12-08' }, now)).issue, /過ぎ/);
  assert.equal((await publicationPlan(main, channelEnv, {}, now)).dueAt, undefined);
});

test('AIはアカウント別の実績と利用できる候補だけを受け取り、データ不足では空き枠を使う', async t => {
  const env = { ...channelEnv, BUFFER_API_KEY: 'test', BUFFER_ORGANIZATION_ID: 'org', GEMINI_API_KEY: 'ai-test', GEMINI_MODEL: 'test-model' };
  const aiInput = [];
  const channels = [];
  let numPosts = 8;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = JSON.parse(options.body);
    if (String(url).includes('generativelanguage.googleapis.com')) {
      aiInput.push(JSON.parse(request.contents[0].parts[0].text));
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"slot":0}' }] } }] });
    }
    channels.push(request.variables.channel);
    if (request.query.includes('status: [sent]')) {
      const edges = Array.from({ length: numPosts }, (_, i) => ({
        node: { text: '過去の原稿', sentAt: '2026-12-01T09:00:00Z', metricsUpdatedAt: '2026-12-07T00:00:00Z', metrics: [{ type: 'impressions', value: 100 + i }] }
      }));
      return Response.json({ data: { posts: { edges } } });
    }
    return Response.json({ data: { posts: { edges: [{ node: { dueAt: '2026-12-07T03:00:00Z' } }], pageInfo: { hasNextPage: false } } } });
  });
  const sub = { ...main, account: 'sub' };
  assert.equal((await publicationPlan(sub, env, {}, now)).dueAt, '2026-12-07T06:00:00.000Z');
  assert.equal(aiInput[0].content, undefined);
  assert.equal(aiInput[0].history[0].text, undefined);
  assert.deepEqual(channels, ['sub-channel', 'sub-channel']);
  const countdown = await publicationPlan(main, env, { days: 3, date: '2026-12-20' }, now);
  assert.equal(countdown.dueAt.slice(0, 10), '2026-12-17');
  assert.equal(aiInput[1].content, main.content);
  numPosts = 2;
  assert.equal((await publicationPlan(sub, env, {}, now)).dueAt, undefined);
  assert.equal(aiInput.length, 2);
});
