import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { intakePrompt } from '../worker/discord-ui.js';
import worker from '../worker/index.js';

test('メンションした本人の素材だけを広報の確認待ちに保存する', async t => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  database.prepare('INSERT INTO events (id, name, event_date, created_by) VALUES (?, ?, ?, ?)').run('430', '試食会', '2035-12-20', '789');
  const db = { batch: statements => Promise.all(statements.map(statement => statement.all())), prepare: sql => {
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
  let contentType = 'image/x-png';
  let replyTo;
  let actualBytes = png;
  const mockedFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://discord.com/api/v10/channels/100/messages/300') return Response.json({
      id: '300', message_reference: replyTo ? { message_id: replyTo } : undefined, author: { id: '789' }, content: '<@456> 試食会まであと3日！',
      attachments: [{ id: '303', url: image, filename: 'photo.png', size: png.length, content_type: contentType }]
    });
    if (url === image) return new Response(actualBytes);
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
  const [send] = prompt.components[0].components.at(-1).components;
  const picker = {
    message: { ...prompt, id: '301', author: { id: '456' }, message_reference: { message_id: '300' } },
    data: { custom_id: send.custom_id }, member: { user: { id: '789' } }
  };
  const denied = await interact({ ...picker, member: { user: { id: '999' } } });
  assert.equal(denied.data.flags, 64);
  assert.match(denied.data.content, /投稿者本人/);
  assert.equal(mockedFetch.mock.callCount(), 0);

  actualBytes = new TextEncoder().encode('not an image');
  await interact(picker);
  assert.match(calls.reply.content, /JPEGまたはPNG/);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM materials').get().n, 0);
  actualBytes = png;

  replyTo = '555';
  database.exec("INSERT INTO material_requests VALUES ('555','写真募集','2036-12-01T00:00:00Z',1)");
  await interact(picker);
  assert.match(calls.reply.content, /締め切りました/);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM materials').get().n, 0);
  database.exec("UPDATE material_requests SET closed=0");
  assert.deepEqual(await interact(picker), { type: 5, data: { flags: 64 } });
  await interact({ ...picker, id: '401', data: { custom_id: 'intake:sub:300:789' } });
  await interact({ ...picker, id: '402' });
  assert.match(calls.reply.content, /受付済み/);
  assert.equal(calls.review.length, 0);
  assert.equal(calls.buffer.length, 0);
  const saved = database.prepare('SELECT * FROM materials WHERE id = ?').get('300');
  assert.equal(database.prepare("SELECT request_id FROM material_responses WHERE material_id='300'").get().request_id, '555');
  assert.equal(saved.status, 'new');
  assert.equal(saved.account, 'main');
  assert.equal(saved.attachment_id, '303');
  assert.equal(saved.content, '試食会まであと3日！');
  const panel = await interact({ data: { custom_id: 'panel:open' }, member: { user: { id: '789' } } });
  assert.equal(panel.data.flags, 64);
  assert.deepEqual(panel.data.components[0].components.map(item => item.label), ['イベント', 'テンプレート', '投稿状況']);
});
