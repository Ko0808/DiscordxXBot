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
