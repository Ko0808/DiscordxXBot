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
    DISCORD_APPLICATION_ID: '456', DISCORD_GUILD_ID: '123', DISCORD_INTAKE_CHANNEL_ID: '100', DISCORD_APPROVAL_CHANNEL_ID: '200',
    DISCORD_APPROVER_ROLE_ID: '7', DISCORD_BOT_TOKEN: 'test', BUFFER_API_KEY: 'test',
    BUFFER_MAIN_CHANNEL_ID: 'main', BUFFER_ORGANIZATION_ID: 'org', DB: db
  };
  const image = 'https://cdn.discordapp.com/attachments/100/303/photo.png';
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const calls = { review: [], buffer: [], panels: [], alerts: [] };
  let contentType = 'image/x-png';
  let replyTo;
  let actualBytes = png;
  const mockedFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/channels/100/messages/310')) return Response.json({
      id: '310', author: { id: '789' }, message_reference: { message_id: '560' }, content: '<@456> 新しい素材'
    });
    if (url === 'https://discord.com/api/v10/channels/100/messages') {
      calls.request = JSON.parse(options.body);
      return Response.json({ id: '560' });
    }
    if (/channels\/(600|601)\/messages$/.test(url)) {
      const payload = JSON.parse(options.body);
      if (payload.content.includes('届きました')) calls.alerts.push(payload);
      else calls.panels.push(payload);
      return Response.json({ id: '620' });
    }
    if (url === 'https://discord.com/api/v10/channels/100/messages/300') return Response.json({
      id: '300', message_reference: replyTo ? { message_id: replyTo } : undefined, author: { id: '789' }, content: '<@456> 試食会まであと3日！',
      attachments: [{ id: '303', url: image, filename: 'photo.png', size: png.length, content_type: contentType }]
    });
    if (url === image) return new Response(actualBytes);
    if (url === 'https://discord.com/api/v10/channels/200/messages') {
      if (typeof options.body === 'string') {
        calls.defaultAlert = JSON.parse(options.body);
        return Response.json({ id: '449' });
      }
      assert.equal(options.body.get('files[0]').name, 'post.png');
      calls.review.push(JSON.parse(options.body.get('payload_json')));
      return Response.json({ id: '450' });
    }
    if (url === 'https://uploads.buffer.com/uploads') return Response.json({ type: 'image', status: 'ready', id: 'asset-1' }, { status: 201 });
    if (url === 'https://api.buffer.com') {
      if (JSON.parse(options.body).query.includes('SchedulePosts')) {
        return Response.json({ data: { posts: { edges: [], pageInfo: { hasNextPage: false } } } });
      }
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
  assert.deepEqual(panel.data.components[0].components.map(item => item.label), ['イベント別の広報', 'イベント', 'テンプレート', '投稿状況']);

  let serial = 700;
  function press(custom_id, data = {}, channel_id = '600', roles = ['7']) {
    return interact({ id: String(++serial), channel_id, member: { roles, user: { id: '777' } },
      type: data.components ? 5 : 3, data: { custom_id, ...data } });
  }
  const fields = values => ({ components: Object.entries(values).map(([custom_id,value]) => ({ component: { custom_id,value } })) });
  const configure = channel => press('pr:channel:430', { values: [channel],
    resolved: { channels: { [channel]: { id: channel, type: 0 } } } });
  assert.match((await press('pr:events', {}, '600', [])).data.content, /広報担当ロール/);
  await press('pr:events');
  assert.equal(calls.reply.components[0].components[0].options[0].value, '430');
  await press('pr:event', { values: ['430'] });
  assert.equal(calls.reply.components[0].components[0].type, 8);
  await configure('601');
  await configure('600');
  assert.equal(calls.panels.length, 2);
  await press('pr:inbox:430', {}, '601');
  assert.match(calls.reply.content, /現在の広報チャンネル/);
  const requestModal = await press('pr:request:430');
  await press(requestModal.data.custom_id, fields({ title: '試食写真', deadline: '2035-12-19 12:00' }));
  assert.match(calls.request.content, /試食写真/);
  assert.equal(database.prepare("SELECT event_id FROM request_events WHERE request_id='560'").get().event_id, '430');
  database.exec("DELETE FROM publicity_channels WHERE event_id='430'");
  const { alertTeam } = await import('../worker/publicity.js');
  database.exec("INSERT INTO material_responses VALUES ('311','560')");
  await alertTeam(env, '311');
  assert.equal(calls.defaultAlert.components[0].components[0].custom_id, 'pr:open:430:311');
  await press('pr:inbox:430', {}, '200');
  assert.match(calls.reply.content, /試食会/);
  await configure('600');
  await interact({ ...picker, id: '850', message: { ...picker.message, message_reference: { message_id: '310' } },
    data: { custom_id: 'intake:310:789' } });
  assert.equal(calls.alerts.length, 1);
  assert.equal(calls.alerts[0].components[0].components[0].custom_id, 'pr:open:430:310');
  database.exec("INSERT INTO events (id,name,event_date,created_by) VALUES ('440','他イベント','2035-12-24','777'); INSERT INTO publicity_channels VALUES ('440','601')");
  await press('pr:inbox:440', {}, '601');
  assert.doesNotMatch(JSON.stringify(calls.reply), /新しい素材/);
  await press('pr:open:430:310');
  await press(calls.reply.components[1].components[2].custom_id);
  assert.match(calls.reply.content, /2035-12-20/);
  const preset = calls.reply.components[0].components[1].custom_id;
  const count = await press(calls.reply.components[1].components[0].custom_id);
  await press(count.data.custom_id, fields({ days: '2e1' }));
  assert.match(calls.reply.content, /1〜365の数字/);
  assert.equal(calls.reply.embeds[0].description, '新しい素材');
  await press(count.data.custom_id, fields({ days: '２' }));
  assert.match(calls.reply.content, /18:00/);
  await press(preset);
  assert.match(calls.reply.content, /12\/17.*18:00/);
  await press(calls.reply.components[0].components.at(-1).custom_id);
  await press(calls.reply.components[0].components[0].custom_id);
  assert.equal(database.prepare("SELECT status FROM materials WHERE id='310'").get().status, 'dismissed');
  await press('pr:inbox:430');
  assert.equal(calls.reply.components[0].components[0].options[0].value, '300');
  await press('pr:pick:430', { values: ['300'] });
  assert.equal(calls.reply.embeds[0].image.url, image);
  const edit = await press(calls.reply.components[0].components[0].custom_id);
  assert.equal(edit.type, 9);
  await press(edit.data.custom_id, fields({ body: '試食会のお知らせ' }));
  assert.equal(calls.reply.embeds[0].description, '試食会のお知らせ');
  await press(calls.reply.components[1].components[0].custom_id);
  await press(calls.reply.components[0].components[0].custom_id);
  assert.match(calls.reply.content, /最初の候補/);
  const calendar = calls.reply.components[1].components[1].custom_id;
  await press(calendar);
  assert.equal(calls.reply.components[0].components[1].label, '明日');
  await press(calls.reply.components[0].components.at(-1).custom_id);
  assert.equal(calls.reply.components[0].components[2].label, '前の月');
  const fixed = await press(calls.reply.components.at(-1).components[0].custom_id);
  assert.deepEqual(fixed.data.components.map(item => item.component.custom_id), ['date','time']);
  await press(fixed.data.custom_id, fields({ date: '2035/2/30', time: '1830' }));
  assert.match(calls.reply.content, /公開日と公開時刻を確認/);
  assert.equal(calls.reply.embeds[0].description, '試食会のお知らせ');
  assert.doesNotMatch(JSON.stringify(calls.reply.components), /承認に送る/);
  await press(fixed.data.custom_id, fields({ date: '２０３５１２１８', time: '１８３０' }));
  assert.match(calls.reply.content, /18:30/);
  await press(calendar + ':2035-12');
  const daySelect = calls.reply.components.find(item => item.components[0].options?.some(option => option.value === '2035-12-18'));
  await press(daySelect.components[0].custom_id, { values: ['2035-12-18'] });
  assert.equal(calls.reply.components[0].components[0].options.length, 24);
  await press(calls.reply.components[0].components[0].custom_id, { values: ['18'] });
  await press(calls.reply.components[2].components[0].custom_id, { values: ['31'] });
  assert.match(calls.reply.content, /18:31/);
  const submit = calls.reply.components[2].components[0].custom_id;
  await press(submit);
  assert.match(calls.reply.content, /承認チャンネルへ送りました/);
  await press(submit);
  assert.match(calls.reply.content, /処理済み/);
  assert.equal(calls.review.length, 1);
  assert.equal(calls.buffer.length, 0);
  assert.equal(database.prepare("SELECT status FROM materials WHERE id='300'").get().status, 'submitted');
  assert.equal(database.prepare("SELECT event_id FROM post_event_links WHERE post_id='300'").get().event_id, '430');
  assert.equal(database.prepare("SELECT fixed_at FROM post_schedule_rules WHERE post_id='300'").get().fixed_at, '2035-12-18T09:31:00.000Z');
});
