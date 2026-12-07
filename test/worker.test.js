import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import worker from '../worker/index.js';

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

  async function submit(attachment) {
    const raw = JSON.stringify({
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
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(timestamp + raw), privateKey).toString('hex');
    const pending = [];
    const result = await worker.fetch(new Request('https://example.com/interactions', {
      method: 'POST', body: raw,
      headers: { 'X-Signature-Timestamp': timestamp, 'X-Signature-Ed25519': signature }
    }), env, { waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
    return result.json();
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
