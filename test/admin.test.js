import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/index.js';

function adminDatabase(t) {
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
  return { db, target };
}

test('WebでDiscordログインし、現在のロールでイベントと共通の承認処理を使う', async t => {
  const { db, target } = adminDatabase(t);
  const origin = 'https://pr.example.org';
  const env = {
    ADMIN_ORIGIN: origin, DISCORD_APPLICATION_ID: '1111', DISCORD_INTAKE_CHANNEL_ID: '100', DISCORD_CLIENT_SECRET: 'test-secret',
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
  const notices = [];
  let busy = true;
  let refuseCard = false;
  let incompleteSchedule = false;
  let reviewReadStatus = 200;
  let rateLimited = false;
  let memberChecks = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (String(url).endsWith('/oauth2/token')) {
      assert.match(options.body.get('code_verifier'), /^[\w-]{43}$/);
      assert.equal(options.body.get('redirect_uri'), origin + '/admin/callback');
      tokenCalls++;
      return Response.json({ access_token: 'secret-access-token', expires_in: 600 });
    }
    if (String(url).endsWith('/users/@me')) return Response.json({ id: '789', username: '<admin>' });
    if (String(url).endsWith('/guilds/123/channels')) return Response.json([
      { id: '888', name: '広報', type: 0 }, { id: '889', name: '音声チャンネル', type: 2 }
    ]);
    if (String(url).endsWith('/guilds/123/members/789')) {
      assert.equal(options.headers.authorization, 'Bot mock-bot');
      memberChecks++;
      return rateLimited ? Response.json({ retry_after: 12.2 }, { status: 429 }) : Response.json({ roles, user: { id: '789' } });
    }
    if (url === 'https://discord.com/api/v10/channels/100/messages/301') return Response.json({ author: { id: '999' }, attachments: [{ id: '302', url: attachmentUrl }] });
    if (url === 'https://discord.com/api/v10/channels/100/messages') {
      notices.push(JSON.parse(options.body));
      return Response.json({ id: '899' });
    }
    if (url === 'https://discord.com/api/v10/channels/2222/messages') {
      if (refuseCard) return new Response(null, { status: 403 });
      const payload = typeof options.body === 'string' ? JSON.parse(options.body) : JSON.parse(options.body.get('payload_json'));
      if (typeof options.body !== 'string') assert.equal(options.body.get('files[0]').name, 'post.jpg');
      review = { ...payload, id: '4500', attachments: [{ url: attachmentUrl, filename: 'post.jpg' }] };
      return Response.json(review);
    }
    if (url === 'https://discord.com/api/v10/channels/2222/messages/4500') {
      if (options.method === 'PATCH') review = { ...review, ...JSON.parse(options.body) };
      else if (reviewReadStatus !== 200) return new Response(null, { status: reviewReadStatus });
      return Response.json(review);
    }
    if (url === attachmentUrl) return new Response(jpg);
    if (url === 'https://uploads.buffer.com/uploads') return Response.json({ type: 'image', status: 'ready', id: 'asset-1' }, { status: 201 });
    if (url === 'https://api.buffer.com') {
      const request = JSON.parse(options.body);
      if (request.query.includes('SchedulePosts')) return Response.json({ data: { posts: { edges: busy ? [{ node: { dueAt: '2036-01-01T03:00:00Z' } }] : [], pageInfo: { hasNextPage: incompleteSchedule } } } });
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
  assert.equal(auth.searchParams.get('scope'), 'identify');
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
  const checksAfterFirstPage = memberChecks;
  assert.equal(checksAfterFirstPage, 1);
  await call('/admin');
  assert.equal(memberChecks, checksAfterFirstPage);
  assert.equal((await call('/admin/length', form({ content: 'test' }))).status, 200);
  assert.equal(memberChecks, checksAfterFirstPage);

  const fields = { name: '試食会', date: '2035-12-20', location: 'ホール' };
  assert.equal((await call('/admin/events/new', form(fields, 'https://another.example'))).status, 403);
  roles = [];
  assert.equal((await call('/admin/events/new', form(fields))).status, 403);
  roles = ['77'];
  assert.equal((await call('/admin/events/new', form({ ...fields, publicity_channel: '889' }))).status, 400);
  const eventFormHtml = await (await call('/admin/events/new')).text();
  assert.match(eventFormHtml, /承認チャンネル（デフォルト）/);
  assert.match(eventFormHtml, /value="888">#広報/);
  assert.doesNotMatch(eventFormHtml, /音声チャンネル/);
  const created = await call('/admin/events/new', form(fields));
  assert.equal(created.status, 303);
  const eventId = db.prepare('SELECT id FROM events').get().id;
  assert.match(await (await call('/admin/events/' + eventId)).text(), /discord.com\/channels\/123\/2222/);
  assert.equal((await call('/admin/events/' + eventId, form({ ...fields, publicity_channel: '888' }))).status, 303);
  assert.match(await (await call('/admin/events/' + eventId + '?edit=1')).text(), /value="888" selected/);
  assert.match(await (await call('/admin/events/' + eventId)).text(), /discord.com\/channels\/123\/888/);
  assert.equal((await call('/admin/events/' + eventId, form({ ...fields, publicity_channel: '' }))).status, 303);
  assert.equal(db.prepare('SELECT count(*) AS count FROM publicity_channels').get().count, 0);
  assert.match(await (await call(`/admin/compose?event=${eventId}&kind=announcement`)).text(), /ホール/);
  const template = await call(`/admin/template-text?event=${eventId}&kind=announcement`);
  assert.match((await template.json()).content, /ホール/);
  assert.equal((await call('/admin/template-text?kind=missing')).status, 400);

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

  db.prepare('INSERT INTO materials (id, author_id, channel_id, account, content, has_image, attachment_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('301', '999', '100', 'main', '素材の本文', 1, '302');
  roles = [];
  assert.equal((await call('/admin/materials/301/dismiss', form({}))).status, 403);
  assert.doesNotMatch(await (await call('/admin')).text(), /未確認の素材|素材の募集・確認/);
  assert.equal((await call('/admin/materials')).status, 403);
  assert.equal((await call('/admin/materials/301/image')).status, 403);
  roles = ['77'];
  // The production schema can still contain records created before main-only mode.
  db.exec("PRAGMA ignore_check_constraints = ON; INSERT INTO posts (id,account,content,status,author_id) VALUES ('330','sub','退避前の投稿','pending','789'); PRAGMA ignore_check_constraints = OFF;");
  db.exec("INSERT INTO materials (id,author_id,channel_id,account,content) VALUES ('331','999','100','sub','退避前の素材');");
  assert.doesNotMatch(await (await call('/admin/posts')).text(), /退避前の投稿/);
  assert.doesNotMatch(await (await call('/admin/materials')).text(), /退避前の素材/);
  assert.equal((await call('/admin/posts/330', form({ decision: 'approve' }))).status, 404);
  assert.equal((await call('/admin/compose?material=331')).status, 409);
  assert.equal((await call('/admin/compose', form({ id: '332', account: 'sub', content: 'サブへの投稿案' }))).status, 400);
  assert.equal(db.prepare("SELECT status FROM posts WHERE id = '330'").get().status, 'pending');
  const request = { title: 'ポスター募集', deadline: '2036-01-03T12:00', nonce: '12345' };
  assert.equal((await call('/admin/requests', form(request))).status, 303);
  assert.match(await (await call('/admin')).text(), /未確認の素材<\/span><strong>1/);
  assert.match(await (await call('/admin/materials?new=1')).text(), /open><summary>素材を募集する/);
  assert.match(notices[0].content, /ポスター募集/);
  assert.match(await (await call('/admin/materials')).text(), /募集中/);
  assert.equal((await call('/admin/requests/899/close', form({}))).status, 303);
  assert.match(await (await call('/admin/materials')).text(), /締切済み/);
  assert.equal((await call('/admin/materials/0/dismiss', form({}))).status, 303);
  assert.match(await (await call('/admin/materials')).text(), /素材の本文/);
  assert.equal((await call('/admin/materials/301/image')).status, 200);
  const materialPage = await call('/admin/compose?material=301');
  assert.match(await materialPage.text(), /素材の本文/);
  // With no-referrer, a browser sets Origin: null on native form submissions.
  assert.equal(materialPage.headers.get('referrer-policy'), 'same-origin');
  const materialForm = new FormData();
  Object.entries({ id: '301', material: '301', account: 'main', content: '添削した本文', event: eventId,
    schedule_mode: 'auto', start_at: '2036-01-01T12:00', end_at: '2036-01-01T22:00' }).forEach(([key, value]) => materialForm.set(key, value));
  for (const blockedOrigin of ['null', 'https://another.example']) {
    const result = await call('/admin/compose', { method: 'POST', headers: { origin: blockedOrigin }, body: materialForm });
    assert.equal(result.status, 403);
    assert.equal(db.prepare('SELECT status FROM materials WHERE id = ?').get('301').status, 'new');
  }
  assert.equal((await call('/admin/compose', { method: 'POST', headers: { origin }, body: materialForm })).status, 303);
  assert.equal(db.prepare('SELECT status FROM materials WHERE id = ?').get('301').status, 'submitted');
  assert.match(JSON.stringify(review), /添削した本文/);
  assert.equal((await call('/admin/posts/301', form({ decision: 'approve', event: eventId }))).status, 303);
  assert.equal(queued.dueAt, '2036-01-01T06:00:00.000Z');
  assert.equal(queued.text, '添削した本文');
  assert.match(notices.at(-1).content, /採用/);
  assert.equal(notices.at(-1).message_reference.message_id, '301');
  assert.equal((await call('/admin/compose?previous=301')).status, 409);
  const countdownForm = new FormData();
  Object.entries({ id: '304', account: 'main', content: '開催をお知らせします', event: eventId,
    schedule_mode: 'countdown', days_before: '2' }).forEach(([key, value]) => countdownForm.set(key, value));
  assert.equal((await call('/admin/compose', { method: 'POST', headers: { origin }, body: countdownForm })).status, 303);
  assert.equal((await call('/admin/posts/304', form({ decision: 'approve', event: eventId }))).status, 303);
  assert.equal(queued.dueAt, '2035-12-18T09:00:00.000Z');
  const unsafeForm = new FormData();
  Object.entries({ id: '305', account: 'main', content: '確認できない予定', schedule_mode: 'auto',
    start_at: '2036-01-02T12:00', end_at: '2036-01-02T22:00' }).forEach(([key, value]) => unsafeForm.set(key, value));
  assert.equal((await call('/admin/compose', { method: 'POST', headers: { origin }, body: unsafeForm })).status, 303);
  incompleteSchedule = true;
  const before = bufferCalls;
  assert.equal((await call('/admin/posts/305', form({ decision: 'approve' }))).status, 303);
  assert.equal(bufferCalls, before);
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get('305').status, 'pending');

  // An interval that contains only the already occupied noon slot cannot be booked.
  incompleteSchedule = false;
  const window = { account: 'main', schedule_mode: 'auto', start_at: '2036-01-01T12:00', end_at: '2036-01-01T13:00' };
  assert.match((await (await call('/admin/slots?' + new URLSearchParams(window))).json()).issue, /空き枠/);
  const blocked = await call('/admin/compose', form({ ...window, id: '306', content: '空き枠なし' }));
  assert.equal(blocked.status, 400);
  assert.match(await blocked.text(), /空き枠がありません/);
  assert.equal(db.prepare("SELECT id FROM posts WHERE id = '306'").get(), undefined);
  busy = false;
  assert.equal((await (await call('/admin/slots?' + new URLSearchParams(window))).json()).slot, '2036-01-01T03:00:00.000Z');
  assert.equal((await call('/admin/compose', form({ id: '306', account: 'main', content: '空き枠なし',
    schedule_mode: 'auto', start_at: '2036-01-01T12:00', end_at: '2036-01-01T13:00' }))).status, 303);
  busy = true;
  assert.equal((await call('/admin/posts/306', form({ decision: 'approve' }))).status, 303);
  assert.match(await (await call('/admin/posts/306')).text(), /投稿期限までに空き枠がありません/);
  assert.equal(bufferCalls, before);
  reviewReadStatus = 404;
  const rejected = await call('/admin/posts/306', form({ decision: 'reject', event: '99999' }));
  assert.equal(rejected.status, 303);
  assert.match(await (await call(rejected.headers.get('location'))).text(), /投稿案を差し戻しました/);
  assert.deepEqual({ ...db.prepare('SELECT status, error FROM posts WHERE id = ?').get('306') }, { status: 'rejected', error: null });
  reviewReadStatus = 429;
  assert.equal((await call('/admin/posts/305', form({ decision: 'reject', reason: '予約時間を見直す' }))).status, 303);
  assert.equal(db.prepare('SELECT error FROM posts WHERE id = ?').get('305').error, 'review:予約時間を見直す');
  assert.equal((await call('/admin/posts/301', form({ decision: 'reject' }))).status, 303);
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get('301').status, 'queued');
  assert.equal(bufferCalls, before);

  reviewReadStatus = 200;
  db.exec("INSERT INTO materials (id, author_id, channel_id, account, content) VALUES ('310','999','100','main','見送り')");
  await call('/admin/materials/310/dismiss', form({}));
  assert.match(notices.at(-1).content, /見送り/);
  const count = notices.length;
  await call('/admin/materials/310/dismiss', form({}));
  assert.equal(notices.length, count);
  const draft = await (await call('/admin/compose?previous=306')).text();
  assert.match(draft, /修正して再申請/);
  assert.match(draft, /2036-01-01T13:00/);
  assert.match(draft, /post.jpg/);
  const revised = { id: '307', previous: '306', account: 'main', content: '修正した原稿', schedule_mode: 'fixed', fixed_at: '2036-01-02T17:15' };
  refuseCard = true;
  assert.equal((await call('/admin/compose', form(revised))).status, 400);
  assert.equal(db.prepare("SELECT status FROM posts WHERE id = '306'").get().status, 'rejected');
  refuseCard = false;
  assert.equal((await call('/admin/compose', form(revised))).status, 303);
  assert.equal((await call('/admin/compose', form({ ...revised, id: '308' }))).status, 409);
  assert.match(await (await call('/admin/posts/306')).text(), /修正後の申請/);
  assert.equal((await call('/admin/posts/306', form({ decision: 'approve' }))).status, 303);
  assert.equal(bufferCalls, before);
  assert.equal((await call('/admin/posts/307', form({ decision: 'approve' }))).status, 303);
  assert.equal(queued.text, '修正した原稿');
  assert.equal(queued.dueAt, '2036-01-02T08:15:00.000Z');
  assert.equal(bufferCalls, before + 1);

  db.exec("INSERT INTO materials (id, author_id, channel_id, account, content, status) VALUES ('320','999','100','main','素材','submitted')");
  db.exec("INSERT INTO posts(id,account,content,status,error,author_id) VALUES ('320','main','旧案','pending','空き枠なし','789')");
  roles = [];
  assert.equal((await call('/admin/compose', form({ ...revised, previous: '320', id: '321' }))).status, 403);
  roles = ['77'];
  reviewReadStatus = 404;
  db.exec("INSERT INTO post_discord_cards VALUES ('320','2222','4500')");
  const retry = { ...revised, previous: '320', id: '321' };
  assert.equal((await call('/admin/compose', form(retry))).status, 400);
  assert.equal((await call('/admin/compose', form({ ...retry, remove_image: '1' }))).status, 303);
  assert.equal(db.prepare("SELECT status FROM posts WHERE id='320'").get().status, 'superseded');
  await call('/admin/posts/321', form({ decision: 'reject', reason: '内部の理由' }));
  assert.equal(notices.at(-1).message_reference.message_id, '320');
  assert.match(notices.at(-1).content, /差し戻され/);
  assert.doesNotMatch(notices.at(-1).content, /内部の理由/);

  rateLimited = true;
  const limited = await call('/admin/events/new', form(fields));
  assert.equal(limited.status, 503);
  assert.match(await limited.text(), /一時的に制限/);
  assert.equal(limited.headers.get('retry-after'), '13');
  const checksAtLimit = memberChecks;
  assert.equal((await call('/admin/events/new', form(fields))).status, 503);
  assert.equal((await call('/admin/materials')).status, 200);
  assert.equal(memberChecks, checksAtLimit);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 1);
});

async function loginFixture(t) {
  const { db, target } = adminDatabase(t);
  // Simulate a deployed database before upgrading. The first login must bootstrap the schema.
  db.exec('DROP TABLE admin_sessions; DROP TABLE admin_members; DROP TABLE admin_member_limits;');
  const origin = 'https://pr.example.org';
  const env = {
    ADMIN_ORIGIN: origin, DISCORD_APPLICATION_ID: '1111', DISCORD_CLIENT_SECRET: 'test-secret',
    DISCORD_GUILD_ID: '123', DISCORD_WEB_MANAGER_ROLE_ID: '88', DISCORD_APPROVER_ROLE_ID: '77',
    DISCORD_BOT_TOKEN: 'mock-bot', DB: target
  };
  const api = { calls: 0, roles: ['88'], status: 200 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/oauth2/token')) return Response.json({ access_token: 'oauth-token', expires_in: 600 });
    if (url.endsWith('/users/@me')) {
      assert.equal(options.headers.authorization, 'Bearer oauth-token');
      return Response.json({ id: '789', username: 'editor' });
    }
    assert.equal(url, 'https://discord.com/api/v10/guilds/123/members/789');
    assert.equal(options.headers.authorization, 'Bot mock-bot');
    api.calls++;
    if (api.status !== 200) return Response.json({}, { status: api.status, headers: { 'Retry-After': '20' } });
    return Response.json({ roles: api.roles, user: { id: '789' } });
  });
  const pending = [];
  const request = (path, cookie, method = 'GET') => worker.fetch(new Request(origin + path, {
    method, headers: { origin, cookie }, body: method === 'POST' ? new URLSearchParams({ content: 'test' }) : undefined
  }), env, { waitUntil: promise => pending.push(promise) });
  async function login() {
    const start = await request('/admin/login', '');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const callback = await request('/admin/callback?code=test&state=' + state, start.headers.get('set-cookie').split(';')[0]);
    assert.equal(callback.status, 303);
    return callback.headers.getSetCookie().find(value => value.startsWith('__Host-pr_session=')).split(';')[0];
  }
  const cookie = await login();
  return { db, api, login, cookie, request, drain: () => Promise.all(pending.splice(0)) };
}

test('連続閲覧、複数タブ、期限切れ直後の同時アクセスでも所属確認は1回ずつ', async t => {
  const { db, api, request, cookie, drain } = await loginFixture(t);
  const pages = () => Promise.all(Array.from({ length: 30 }, (_, i) => i % 2
    ? request('/admin/materials', cookie) : request('/admin/length', cookie, 'POST')));
  assert.ok((await pages()).every(r => r.status === 200));
  assert.equal(api.calls, 1);
  db.exec('UPDATE admin_members SET checked_at = checked_at - 35000');
  assert.ok((await pages()).every(r => r.status === 200));
  await drain();
  assert.equal(api.calls, 2);
  db.exec('UPDATE admin_members SET checked_at = checked_at - 65000');
  assert.ok((await pages()).every(r => r.status === 200));
  assert.equal(api.calls, 3);
});

test('Discord制限中も文字数確認は継続し、権限の期限切れ後は保留、解除後は自動復帰', async t => {
  const { db, api, request, cookie, drain } = await loginFixture(t);
  api.status = 429;
  db.exec('UPDATE admin_members SET checked_at = checked_at - 35000');
  assert.equal((await request('/admin/materials', cookie)).status, 200);
  await drain();
  db.exec('UPDATE admin_members SET checked_at = checked_at - 30000');
  const res = await request('/admin/materials', cookie);
  assert.equal(res.status, 503);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.doesNotMatch(await res.text(), /Discordでログイン/);
  assert.equal((await request('/admin/length', cookie, 'POST')).status, 200);
  assert.equal(api.calls, 2);
  db.exec('UPDATE admin_member_limits SET retry_at = 0');
  api.status = 200;
  assert.equal((await request('/admin/materials', cookie)).status, 200);
  assert.equal(api.calls, 3);
});

test('ログアウト・期限切れ・別端末で検知した退会後にはセッションを再利用できない', async t => {
  const { db, api, request, cookie, login } = await loginFixture(t);
  assert.equal((await request('/admin/logout', cookie, 'POST')).status, 303);
  assert.equal((await request('/admin', cookie)).status, 401);
  const expired = await login();
  db.exec('UPDATE admin_sessions SET expires_at = 0');
  assert.equal((await request('/admin', expired)).status, 401);
  const first = await login();
  const second = await login();
  api.roles = [];
  assert.equal((await request('/admin/materials/1/dismiss', first, 'POST')).status, 403);
  assert.equal((await request('/admin/materials', second)).status, 403);
  api.status = 404;
  assert.equal((await request('/admin/materials/1/dismiss', first, 'POST')).status, 403);
  assert.equal((await request('/admin', second)).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_sessions').get().n, 0);
});
