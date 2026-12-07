import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { intakePrompt } from '../worker/discord-ui.js';
import worker from '../worker/index.js';

test('メンションで選んだ投稿だけを承認に回し、承認後にカウントダウンの日時を予約する', async t => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  database.prepare('INSERT INTO events (id, name, event_date, created_by) VALUES (?, ?, ?, ?)').run('430', '試食会', '2035-12-20', '789');
  const db = { prepare: sql => {
    const statement = database.prepare(sql);
    const bound = (...args) => ({
      run: async () => statement.run(...args),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) })
    });
    return { ...bound(), bind: bound };
  } };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_INTAKE_CHANNEL_ID: '100', DISCORD_APPROVAL_CHANNEL_ID: '200',
    DISCORD_APPROVER_ROLE_ID: '7', DISCORD_BOT_TOKEN: 'test', BUFFER_API_KEY: 'test',
    BUFFER_MAIN_CHANNEL_ID: 'main', BUFFER_ORGANIZATION_ID: 'org', DB: db
  };
  const image = 'https://cdn.discordapp.com/attachments/100/303/photo.png';
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const calls = { review: [], buffer: [] };
  const mockedFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://discord.com/api/v10/channels/100/messages/300') return Response.json({
      id: '300', author: { id: '789' }, content: '<@456> 試食会まであと3日！',
      attachments: [{ url: image, filename: 'photo.png', size: png.length, content_type: 'image/png' }]
    });
    if (url === image) return new Response(png);
    if (url === 'https://discord.com/api/v10/channels/200/messages') {
      assert.equal(options.body.get('files[0]').name, 'post.png');
      calls.review.push(JSON.parse(options.body.get('payload_json')));
      return Response.json({ id: '450' });
    }
    if (url === 'https://uploads.buffer.com/uploads') return Response.json({ type: 'image', status: 'ready', id: 'asset-1' }, { status: 201 });
    if (url === 'https://api.buffer.com') {
      const { variables } = JSON.parse(options.body);
      calls.buffer.push(variables.input);
      return Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'buffer-1', dueAt: variables.input.dueAt } } } });
    }
    if (url.includes('/webhooks/456/test/messages/')) calls.reply = JSON.parse(options.body);
    else assert.equal(url, 'https://discord.com/api/v10/channels/100/messages/301');
    return Response.json({});
  });
  async function interact(payload) {
    const raw = JSON.stringify({ id: '400', type: 3, guild_id: '123', channel_id: '100', application_id: '456', token: 'test', ...payload });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(timestamp + raw), privateKey).toString('hex');
    const pending = [];
    const result = await worker.fetch(new Request('https://example.com/interactions', {
      method: 'POST', body: raw, headers: { 'X-Signature-Timestamp': timestamp, 'X-Signature-Ed25519': signature }
    }), env, { waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
    return result.json();
  }
  const prompt = intakePrompt('300', '789');
  const [main, sub] = prompt.components[0].components.at(-1).components;
  const picker = {
    message: { ...prompt, id: '301', author: { id: '456' }, message_reference: { message_id: '300' } },
    data: { custom_id: main.custom_id }, member: { user: { id: '789' } }
  };
  const denied = await interact({ ...picker, member: { user: { id: '999' } } });
  assert.equal(denied.data.flags, 64);
  assert.match(denied.data.content, /投稿者本人/);
  assert.equal(mockedFetch.mock.callCount(), 0);

  assert.deepEqual(await interact(picker), { type: 5, data: { flags: 64 } });
  await interact({ ...picker, id: '401', data: { custom_id: sub.custom_id } });
  assert.equal(calls.review.length, 1);
  assert.equal(calls.buffer.length, 0);
  const review = calls.review[0];
  assert.match(review.components[0].components[1].content, /2035-12-17/);
  assert.doesNotMatch(review.components[0].components[1].content, /<@456>/);
  const controls = review.components[0].components.at(-1).components;
  assert.deepEqual(await interact({
    channel_id: '200', data: { custom_id: controls[0].custom_id }, member: { roles: ['7'], user: { id: '790' } },
    message: { ...review, attachments: [{ filename: 'post.png', url: image }] }
  }), { type: 6 });
  assert.deepEqual(calls.buffer, [{
    channelId: 'main', text: '試食会まであと3日！', schedulingType: 'automatic',
    mode: 'customScheduled', dueAt: '2035-12-17T09:00:00.000Z', assets: [{ image: { id: 'asset-1' } }]
  }]);
  assert.equal(calls.reply.flags, 32768);
  assert.equal(database.prepare('SELECT status FROM posts WHERE id = ?').get('300').status, 'queued');
  const panel = await interact({ data: { custom_id: 'panel:open' }, member: { user: { id: '789' } } });
  assert.equal(panel.data.flags, 64);
  assert.deepEqual(panel.data.components[0].components.map(item => item.label), ['イベント', 'テンプレート', '投稿状況']);
});
