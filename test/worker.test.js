import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import worker from '../worker/index.js';
import { readFile } from 'node:fs/promises';

function signedInteraction(privateKey, payload) {
  const raw = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + raw), privateKey).toString('hex');
  return new Request('https://example.com/interactions', {
    method: 'POST', body: raw,
    headers: { 'X-Signature-Timestamp': timestamp, 'X-Signature-Ed25519': signature }
  });
}

async function runInteraction(request, env) {
  const pending = [];
  const result = await worker.fetch(request, env, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
  return result.json();
}

test('未加工のリクエストでDiscord署名を検証し、PINGに応答する', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const raw = '\uFEFF' + JSON.stringify({ type: 1 });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + raw), privateKey).toString('hex');
  const request = sig => new Request('https://example.com/interactions', { method: 'POST', headers: { 'X-Signature-Timestamp': timestamp, 'X-Signature-Ed25519': sig }, body: raw });
  const ok = await worker.fetch(request(signature), { DISCORD_PUBLIC_KEY: rawKey + '\n' }, {});
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { type: 1 });
  const bad = await worker.fetch(request('00'.repeat(64)), { DISCORD_PUBLIC_KEY: rawKey }, {});
  assert.equal(bad.status, 401);
  assert.deepEqual(warning.mock.calls[0].arguments, ['Discord signature rejected', 'signature_mismatch']);
  const missing = await worker.fetch(request(signature), {}, {});
  assert.equal(missing.status, 401);
  assert.deepEqual(warning.mock.calls[1].arguments, ['Discord signature rejected', 'missing_public_key']);
});

test('/toukouは投稿申請と同じ設定と処理を使う', async () => {
  const commands = JSON.parse(await readFile(new URL('../worker/commands.json', import.meta.url), 'utf8'));
  const original = commands.find(command => command.name === '投稿申請');
  const alias = commands.find(command => command.name === 'toukou');
  assert.deepEqual({ ...alias, name: original.name }, original);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const env = { DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'), DISCORD_GUILD_ID: '123' };
  const command = name => ({ type: 2, guild_id: '123', data: { name, options: [] } });
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, command('toukou')), env),
    await runInteraction(signedInteraction(privateKey, command('投稿申請')), env));
});

test('本人の最新メッセージを承認チャンネルに送り、応答を本人だけに表示する', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const calls = [];
  const image = 'https://cdn.discordapp.com/attachments/100/200/photo.png';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/channels/100/messages?')) {
      return Response.json([
        { id: '299', type: 0, author: { id: 'another' }, content: '他の人', attachments: [] },
        { id: '298', type: 0, author: { id: '789' }, content: '本文と画像', attachments: [{ filename: 'photo.png', size: 20, content_type: 'image/png', url: image }] }
      ]);
    }
    return Response.json({});
  });
  let saved;
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_BOT_TOKEN: 'token', DISCORD_APPROVAL_CHANNEL_ID: '200', BUFFER_ORGANIZATION_ID: 'org',
    DB: { prepare: () => ({ bind: (...args) => ({ first: async () => { saved = args; return { id: args[0] }; } }) }) }
  };
  const interaction = { id: '300', type: 2, channel_id: '100', guild_id: '123', application_id: '456', token: 'test',
    member: { user: { id: '789' } }, data: { name: '投稿申請', options: [{ name: '投稿先', value: 'main' }] } };
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, interaction), env), { type: 5, data: { flags: 64 } });
  assert.deepEqual(saved, ['300', 'main', '本文と画像', 'pending', '789']);
  assert.match(calls[0].url, /before=300/);
  assert.equal(calls[1].url, 'https://discord.com/api/v10/channels/200/messages');
  const approval = JSON.parse(calls[1].options.body);
  assert.match(approval.content, /本文と画像/);
  assert.equal(approval.embeds[0].image.url, image);
  assert.match(approval.components[0].components[0].custom_id, /^approve:300:image$/);
  assert.match(JSON.parse(calls[2].options.body).content, /申請しました/);
});

test('テンプレートから文章を作成し、長すぎる場合は申請前に知らせる', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123'
  };
  for (const kind of ['announcement', 'reminder', 'report']) {
    const command = { type: 2, guild_id: '123', data: { name: 'テンプレート', options: [{ name: '種類', value: kind }] } };
    const modal = await runInteraction(signedInteraction(privateKey, command), env);
    assert.equal(modal.type, 9);
    assert.equal(modal.data.custom_id, `template:${kind}`);
    const submission = {
      type: 5, guild_id: '123',
      data: { custom_id: modal.data.custom_id, components: [
        { type: 1, components: [{ custom_id: 'name', value: '焼き菓子イベント' }] },
        { type: 1, components: [{ custom_id: 'date', value: '12月20日' }] },
        { type: 1, components: [{ custom_id: 'details', value: 'お待ちしています' }] }
      ] }
    };
    const result = await runInteraction(signedInteraction(privateKey, submission), env);
    assert.equal(result.data.flags, 64);
    assert.match(result.data.embeds[0].description, /焼き菓子イベント/);
    assert.match(result.data.embeds[0].description, /日時：12月20日/);
    assert.equal(result.data.components[0].components[0].disabled, false);
    submission.data.components[2].components[0].value = '長'.repeat(300);
    const longResult = await runInteraction(signedInteraction(privateKey, submission), env);
    assert.match(longResult.data.content, /投稿条件を満たしていません/);
    assert.equal(longResult.data.components[0].components[0].disabled, true);
  }
});

test('非公開プレビューで編集した画像付き投稿を一度だけ承認に送る', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const imageUrl = 'https://cdn.discordapp.com/ephemeral-attachments/100/200/photo.png';
  const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const queued = [];
  const saved = new Map();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === imageUrl) return new Response(imageBytes);
    if (url === 'https://discord.com/api/v10/channels/200/messages') {
      const file = options.body.get('files[0]');
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), imageBytes);
      queued.push(JSON.parse(options.body.get('payload_json')));
      return Response.json({});
    }
    assert.equal(url, 'https://discord.com/api/v10/webhooks/456/test/messages/@original');
    return Response.json({});
  });
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_BOT_TOKEN: 'token', DISCORD_APPROVAL_CHANNEL_ID: '200', BUFFER_ORGANIZATION_ID: 'org',
    DB: { prepare: () => ({ bind: (id, account, content) => ({
      first: async () => {
        if (saved.has(id)) return null;
        saved.set(id, { account, content });
        return { id };
      }
    }) }) }
  };
  const interaction = { id: '400', guild_id: '123', application_id: '456', token: 'test', member: { user: { id: '789' } } };
  const rawPreview = await runInteraction(signedInteraction(privateKey, { ...interaction, type: 5, data: {
    custom_id: 'template:announcement', components: [{ type: 18, component: { custom_id: 'name', value: '試食会' } }]
  } }), env);
  const preview = { id: '500', ...rawPreview.data };
  const edit = await runInteraction(signedInteraction(privateKey, { ...interaction, type: 3, message: preview,
    data: { custom_id: preview.components[0].components[1].custom_id } }), env);
  assert.equal(edit.type, 9);
  assert.equal(edit.data.components[1].component.type, 19);
  const edited = await runInteraction(signedInteraction(privateKey, { ...interaction, type: 5, message: preview, data: {
    custom_id: edit.data.custom_id,
    components: [
      { type: 18, component: { custom_id: 'body', value: '試食会の受付を始めました' } },
      { type: 18, component: { custom_id: 'image', values: ['200'] } }
    ],
    resolved: { attachments: { 200: { url: imageUrl, filename: 'photo.png', size: imageBytes.length, content_type: 'image/png' } } }
  } }), env);
  assert.equal(edited.type, 7);
  assert.equal(edited.data.embeds[1].image.url, imageUrl);
  const send = { ...interaction, type: 3, message: { ...preview, ...edited.data }, data: { custom_id: edited.data.components[0].components[0].custom_id } };
  await Promise.all([send, { ...send, id: '401' }].map(item => runInteraction(signedInteraction(privateKey, item), env)));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].embeds[0].image.url, 'attachment://post.png');
  assert.equal(queued[0].components[0].components[0].custom_id, 'approve:400:image');
  assert.deepEqual(saved.get('400'), { account: 'main', content: '試食会の受付を始めました' });
});

test('イベントを登録、一覧表示し、権限のある利用者が削除できる', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const events = new Map();
  let reply;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reply = JSON.parse(options.body);
    return new Response('{}');
  });
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_APPROVER_ROLE_ID: 'admin',
    DB: { prepare: sql => ({
      run: async () => {},
      bind: (...args) => ({
        run: async () => {
          if (sql.startsWith('INSERT')) events.set(args[0], { id: args[0], name: args[1], date: args[2], place: args[3], created_by: args[4] });
        },
        all: async () => ({ results: [...events.values()].slice(args[0], args[0] + 9) }),
        first: async () => {
          const event = events.get(args[0]);
          if (sql.startsWith('SELECT')) return event;
          if (!event || (event.created_by !== args[1] && args[2] !== 1)) return null;
          events.delete(args[0]);
          return { name: event.name };
        }
      })
    }) }
  };
  const command = (name, options = [], user = '789') => ({
    id: '300', type: 2, guild_id: '123', application_id: '456', token: 'test',
    member: { user: { id: user }, roles: [] }, data: { name, options }
  });
  const options = [{ name: 'イベント名', value: '試食会' }, { name: '開催日', value: '2026-02-30' }];
  const modal = await runInteraction(signedInteraction(privateKey, command('イベント登録')), env);
  assert.equal(modal.type, 9);
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, command('イベント登録', options)), env), { type: 5, data: { flags: 64 } });
  assert.match(reply.content, /開催日を確認/);
  assert.equal(events.size, 0);
  const registration = { ...command('イベント登録'), type: 5, data: { custom_id: modal.data.custom_id, components: [
    { type: 18, component: { custom_id: 'name', value: '試食会' } },
    { type: 18, component: { custom_id: 'date', value: '2026-12-20' } },
    { type: 18, component: { custom_id: 'place', value: 'ホール' } }
  ] } };
  const dateConfirmation = await runInteraction(signedInteraction(privateKey, registration), env);
  assert.equal(dateConfirmation.data.flags, 64);
  assert.equal(events.size, 0);
  await runInteraction(signedInteraction(privateKey, {
    ...registration, type: 3, data: { custom_id: 'event:save' }, message: { id: '300', ...dateConfirmation.data }
  }), env);
  assert.match(reply.embeds[0].title, /登録しました/);
  await runInteraction(signedInteraction(privateKey, command('イベント一覧')), env);
  assert.deepEqual(reply.components[0].components[0].options[0], { label: '試食会', value: '300', description: '2026-12-20 ・ ホール' });
  const select = { ...command('イベント一覧'), type: 3, data: { custom_id: 'event:select', values: ['300'] } };
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, select), env), { type: 6 });
  const pickTemplate = { ...select, message: reply, data: { custom_id: reply.components[0].components[0].custom_id } };
  const form = await runInteraction(signedInteraction(privateKey, pickTemplate), env);
  assert.equal(form.data.custom_id, 'template:announcement:300');
  assert.deepEqual(form.data.components.slice(0, 3).map(label => label.component.value), ['試食会', '2026-12-20', 'ホール']);
  await runInteraction(signedInteraction(privateKey, command('イベント削除', [{ name: 'id', value: '300' }], 'other')), env);
  assert.match(reply.content, /権限がありません/);
  const confirmation = await runInteraction(signedInteraction(privateKey, { ...select, data: { custom_id: 'event:confirm-delete:300' } }), env);
  assert.equal(confirmation.type, 7);
  assert.equal(events.size, 1);
  await runInteraction(signedInteraction(privateKey, { ...select, data: { custom_id: confirmation.data.components[0].components[0].custom_id } }), env);
  assert.match(reply.content, /削除しました/);
  assert.equal(events.size, 0);
});

test('画像申請はDiscordの一時添付とMIMEタイプの省略に対応する', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const guildId = '123';
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: guildId,
    BUFFER_ORGANIZATION_ID: 'test-org',
    DB: { prepare: () => ({ bind: () => ({ run: async () => {} }) }) }
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const warning = t.mock.method(console, 'warn', () => {});
  let id = 0;

  function submit(attachment) {
    return runInteraction(signedInteraction(privateKey, {
      id: String(++id), type: 2, guild_id: guildId, application_id: '456', token: 'test-token',
      member: { user: { id: '789' } },
      data: {
        name: '投稿申請',
        options: [
          { name: '投稿先', value: 'main' },
          { name: '本文', value: '画像のテスト' },
          { name: '画像', value: '10' }
        ],
        resolved: { attachments: { 10: attachment } }
      }
    }), env);
  }

  const pngUrl = 'https://cdn.discordapp.com/ephemeral-attachments/456/10/screenshot.png?ex=1&is=2&hm=3';
  const jpgUrl = 'https://media.discordapp.net/attachments/123/10/photo.JPG?ex=1&is=2&hm=3';
  const png = { filename: 'screenshot.png', url: pngUrl, size: 75218, content_type: 'image/png' };
  const jpg = { filename: 'photo.JPG', url: jpgUrl, size: 8612 };
  for (const attachment of [png, jpg]) {
    assert.deepEqual(await submit(attachment), { type: 5 });
    const [, options] = fetch.mock.calls.at(-1).arguments;
    const preview = JSON.parse(options.body);
    assert.equal(preview.embeds[0].image.url, attachment.url);
    assert.match(preview.components[0].components[0].custom_id, /^approve:\d+:image$/);
  }
  const rejected = await submit({ ...png, url: 'https://example.net/attachments/123/10/screenshot.png' });
  assert.equal(rejected.type, 4);
  assert.equal(rejected.data.flags, 64);
  assert.deepEqual(warning.mock.calls.at(-1).arguments, ['Discord attachment rejected', 'unsupported_url']);
  assert.equal(fetch.mock.callCount(), 2);
});

test('承認時はDiscordの画像を取得し、Bufferのアップロード結果に応じて予約する', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const original = 'https://cdn.discordapp.com/ephemeral-attachments/456/10/screenshot.png';
  const proxy = 'https://media.discordapp.net/ephemeral-attachments/456/10/screenshot.png?ex=1&hm=2';
  const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webhook = 'https://discord.com/api/v10/webhooks/456/test-token/messages/@original';
  let uploadStatus = 201;
  let queued;
  let reply;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === original || url === proxy) {
      assert.equal(options.redirect, 'manual');
      if (url === original) return new Response('Expired', { status: 404 });
      return new Response(imageBytes, { headers: { 'Content-Type': 'application/octet-stream' } });
    }
    if (url === 'https://uploads.buffer.com/uploads') {
      assert.equal(options.redirect, 'manual');
      assert.deepEqual(options.body, imageBytes);
      assert.equal(options.headers['Upload-Length'], String(imageBytes.length));
      return uploadStatus === 201
        ? Response.json({ status: 'ready', type: 'image', id: 'asset-10' }, { status: 201 })
        : new Response('Forbidden', { status: uploadStatus });
    }
    if (url === 'https://api.buffer.com') {
      queued = JSON.parse(options.body).variables.input;
      return Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'post-1' } } } });
    }
    assert.equal(url, webhook);
    reply = JSON.parse(options.body).content;
    return new Response('{}');
  });
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_APPROVER_ROLE_ID: '7',
    BUFFER_ORGANIZATION_ID: 'org', BUFFER_API_KEY: 'test-key', BUFFER_MAIN_CHANNEL_ID: 'main-channel',
    DB: {
      prepare: sql => ({
        run: async () => {},
        bind: () => ({ first: async () => sql.includes('post_schedule_rules') ? null : ({ id: '10', account: 'main', content: '画像のテスト' }), run: async () => {} })
      })
    }
  };
  const approval = {
    type: 3, guild_id: '123', application_id: '456', token: 'test-token', member: { roles: ['7'] },
    data: { custom_id: 'approve:10:image' },
    message: { embeds: [{ title: '投稿申請の添付画像', type: 'rich', image: { url: original, proxy_url: proxy } }] }
  };
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, approval), env), { type: 6 });
  assert.deepEqual(queued.assets, [{ image: { id: 'asset-10' } }]);
  assert.match(reply, /キューに登録しました/);

  uploadStatus = 403;
  queued = undefined;
  const uploadedApproval = { ...approval, message: { attachments: [{ filename: 'post.png', url: proxy }] } };
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, uploadedApproval), env), { type: 6 });
  assert.equal(queued, undefined);
  assert.match(reply, /予約していません。Bufferが画像を受け付けませんでした（HTTP 403）。.*assets:write/);
});

test('投稿先の設定が不足している場合、承認をやり直せる', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let status = 'pending';
  let reply;
  let bufferCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://api.buffer.com') {
      bufferCalls++;
      return Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'post-1' } } } });
    }
    reply = JSON.parse(options.body);
    return new Response('{}');
  });
  const env = {
    DISCORD_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    DISCORD_GUILD_ID: '123', DISCORD_APPROVER_ROLE_ID: '7', BUFFER_API_KEY: 'key',
    DB: {
      prepare: sql => ({
        run: async () => {},
        bind: () => ({
          first: async () => {
            if (sql.includes('post_schedule_rules')) return null;
            if (status !== 'pending') return null;
            status = 'processing';
            return { id: '10', account: 'sub', content: 'テスト' };
          },
          run: async () => {
            if (sql.includes("status = 'pending'")) status = 'pending';
            if (sql.includes("status = 'queued'")) status = 'queued';
          }
        })
      })
    }
  };
  const approval = {
    type: 3, guild_id: '123', application_id: '456', token: 'test-token',
    member: { roles: ['7'] }, data: { custom_id: 'approve:10' }, message: { embeds: [] }
  };
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, approval), env), { type: 6 });
  assert.equal(status, 'pending');
  assert.equal(bufferCalls, 0);
  assert.match(reply.content, /サブのBuffer設定が不足/);
  assert.equal(reply.components, undefined);

  env.BUFFER_SUB_CHANNEL_ID = 'sub-channel';
  assert.deepEqual(await runInteraction(signedInteraction(privateKey, approval), env), { type: 6 });
  assert.equal(status, 'queued');
  assert.equal(bufferCalls, 1);
  assert.match(reply.content, /キューに登録しました/);
});
