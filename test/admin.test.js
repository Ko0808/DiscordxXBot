import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/index.js';

test('WebでDiscordログインし、現在のロールでイベントと共通の承認処理を使う', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  const target = { prepare(sql) {
    const stmt = db.prepare(sql);
    const bind = (...args) => ({
      run: async () => stmt.run(...args),
      first: async () => stmt.get(...args) ?? null,
      all: async () => ({ results: stmt.all(...args) })
    });
    return { ...bind(), bind };
  }, async batch(statements) {
    db.exec('BEGIN');
    try {
      const results = await Promise.all(statements.map(stmt => stmt.all()));
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } };
  const origin = 'https://pr.example.org';
  const env = {
    ADMIN_ORIGIN: origin, DISCORD_APPLICATION_ID: '1111', DISCORD_CLIENT_SECRET: 'test-secret',
    DISCORD_GUILD_ID: '123', DISCORD_APPROVER_ROLE_ID: '77', DISCORD_BOT_TOKEN: 'mock-bot',
    DISCORD_APPROVAL_CHANNEL_ID: '2222', BUFFER_API_KEY: 'mock-key', BUFFER_MAIN_CHANNEL_ID: 'main-channel',
    BUFFER_ORGANIZATION_ID: 'mock-org', DB: target
  };
  const jpg = Uint8Array.from([0xff, 0xd8, 0xff]);
  const attachmentUrl = 'https://cdn.discordapp.com/attachments/2222/4500/post.jpg';
  let roles = ['77'];
  let review;
  let queued;
  let bufferCalls = 0;
  let tokenCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (String(url).endsWith('/oauth2/token')) {
      assert.match(options.body.get('code_verifier'), /^[\w-]{43}$/);
      assert.equal(options.body.get('redirect_uri'), origin + '/admin/callback');
      tokenCalls++;
      return Response.json({ access_token: 'secret-access-token', expires_in: 600 });
    }
    if (String(url).endsWith('/users/@me')) return Response.json({ id: '789', username: '<admin>' });
    if (String(url).endsWith('/users/@me/guilds/123/member')) return Response.json({ roles });
    if (url === 'https://discord.com/api/v10/channels/2222/messages') {
      const payload = JSON.parse(options.body.get('payload_json'));
      assert.equal(options.body.get('files[0]').name, 'post.jpg');
      review = { ...payload, id: '4500', attachments: [{ url: attachmentUrl, filename: 'post.jpg' }] };
      return Response.json(review);
    }
    if (url === 'https://discord.com/api/v10/channels/2222/messages/4500') {
      if (options.method === 'PATCH') review = { ...review, ...JSON.parse(options.body) };
      return Response.json(review);
    }
    if (url === attachmentUrl) return new Response(jpg);
    if (url === 'https://uploads.buffer.com/uploads') return Response.json({ type: 'image', status: 'ready', id: 'asset-1' }, { status: 201 });
    if (url === 'https://api.buffer.com') {
      const request = JSON.parse(options.body);
      if (request.variables.input) {
        bufferCalls++;
        queued = request.variables.input;
        return Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'buffer-1', dueAt: queued.dueAt } } } });
      }
      return Response.json({ data: { post: { status: 'scheduled', dueAt: queued.dueAt } } });
    }
    assert.fail(`Unexpected URL ${url}`);
  });

  let session;
  function call(path, options = {}) {
    return worker.fetch(new Request(origin + path, {
      ...options, headers: { ...(session ? { cookie: session } : {}), ...options.headers }
    }), env, {});
  }
  const form = (fields, host = origin) => ({ method: 'POST', headers: { origin: host }, body: new URLSearchParams(fields) });
  assert.equal((await call('/admin')).status, 401);
  const login = await call('/admin/login');
  const auth = new URL(login.headers.get('location'));
  assert.equal(auth.searchParams.get('scope'), 'identify guilds.members.read');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  const stateCookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call('/admin/callback?code=abc&state=invalid', { headers: { cookie: stateCookie } })).status, 400);
  assert.equal(tokenCalls, 0);
  const callback = await call(`/admin/callback?code=abc&state=${auth.searchParams.get('state')}`, { headers: { cookie: stateCookie } });
  assert.equal(callback.status, 303);
  assert.equal(tokenCalls, 1);
  const sessionHeader = callback.headers.getSetCookie().find(value => value.startsWith('__Host-pr_session='));
  assert.match(sessionHeader, /HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(sessionHeader, /secret-access-token/);
  session = sessionHeader.split(';')[0];
  assert.match(await (await call('/admin')).text(), /&lt;admin&gt;/);

  const fields = { name: '試食会', date: '2035-12-20', location: 'ホール' };
  assert.equal((await call('/admin/events/new', form(fields, 'https://another.example'))).status, 403);
  roles = [];
  assert.equal((await call('/admin/events/new', form(fields))).status, 403);
  roles = ['77'];
  const created = await call('/admin/events/new', form(fields));
  assert.equal(created.status, 303);
  const eventId = db.prepare('SELECT id FROM events').get().id;
  assert.match(await (await call(`/admin/compose?event=${eventId}&kind=announcement`)).text(), /ホール/);

  const body = new FormData();
  Object.entries({ id: '300', account: 'main', content: '試食会まであと3日！', kind: 'announcement', event: eventId })
    .forEach(([key, value]) => body.set(key, value));
  body.set('image', new Blob([jpg], { type: 'image/jpeg' }), 'source.jpg');
  const submitted = await call('/admin/compose', { method: 'POST', headers: { origin }, body });
  assert.equal(submitted.status, 303);
  assert.equal(review.id, '4500');
  assert.equal(bufferCalls, 0);

  roles = [];
  const approval = () => call('/admin/posts/300', form({ decision: 'approve', event: eventId }));
  assert.equal((await approval()).status, 403);
  assert.equal(bufferCalls, 0);
  roles = ['77'];
  assert.equal((await approval()).status, 303);
  assert.equal((await approval()).status, 303);
  assert.equal(bufferCalls, 1);
  assert.equal(queued.dueAt, '2035-12-17T09:00:00.000Z');
  assert.deepEqual(queued.assets, [{ image: { id: 'asset-1' } }]);
  assert.match(review.components[0].components[0].content, /キューに登録しました/);
  assert.match(await (await call('/admin/posts/300')).text(), /予約済み/);
});
