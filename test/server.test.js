import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('投稿案の保存、承認、再起動後の保持', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'koho-test-'));
  const port = 31000 + Math.floor(Math.random() * 20000);
  let child;
  async function start() {
    child = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(port), DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', code => reject(new Error(`server exited ${code}`))); });
  }
  const request = (url, options) => fetch(`http://127.0.0.1:${port}${url}`, options);
  try {
    await start();
    const bad = await request('/api/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'other', content: 'test' }) });
    assert.equal(bad.status, 400);
    const response = await request('/api/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'sub', content: 'こんにちは' }) });
    assert.equal(response.status, 201); const post = await response.json(); assert.equal(post.status, 'pending');
    const updated = await request(`/api/posts/${post.id}/status`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'approved' }) }); assert.equal((await updated.json()).status, 'approved');
    child.kill(); await new Promise(resolve => child.once('exit', resolve)); await start();
    const list = await (await request('/api/posts')).json(); assert.equal(list[0].content, 'こんにちは'); assert.equal(list[0].status, 'approved');
  } finally { if (child && child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); } await rm(dir, { recursive: true, force: true }); }
});
