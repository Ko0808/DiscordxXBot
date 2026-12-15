import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const file = path.join(dataDir, 'posts.json');
const port = Number(process.env.PORT || 3000);
let queue = Promise.resolve();

async function readPosts() {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
async function updatePosts(fn) {
  const task = queue.then(async () => {
    const posts = await readPosts();
    const result = fn(posts);
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, JSON.stringify(posts, null, 2));
    return result;
  });
  queue = task.catch(() => {});
  return task;
}
function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req) {
  let value = '';
  for await (const chunk of req) { value += chunk; if (value.length > 50000) throw new Error('入力が長すぎます'); }
  return JSON.parse(value);
}
function validate(input) {
  if (input.account !== undefined && input.account !== 'main') throw new Error('指定されたアカウントは利用できません');
  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 5000) throw new Error('本文を入力してください（5000文字以内）');
  if (input.scheduledAt && (!Number.isFinite(Date.parse(input.scheduledAt)) || !/(Z|[+-]\d\d:\d\d)$/.test(input.scheduledAt))) throw new Error('日時が正しくありません');
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/posts' && req.method === 'GET') return json(res, 200, (await readPosts()).filter(post => post.account === 'main'));
    if (url.pathname === '/api/posts' && req.method === 'POST') {
      const input = await body(req); validate(input);
      const post = { id: randomUUID(), account: 'main', content: input.content.trim(), scheduledAt: input.scheduledAt || null, status: 'pending', createdAt: new Date().toISOString() };
      await updatePosts(posts => posts.unshift(post));
      return json(res, 201, post);
    }
    const match = url.pathname.match(/^\/api\/posts\/([\w-]+)\/status$/);
    if (match && req.method === 'PATCH') {
      const input = await body(req);
      if (!['pending', 'approved', 'rejected'].includes(input.status)) return json(res, 400, { error: '状態が正しくありません' });
      const post = await updatePosts(posts => { const p = posts.find(p => p.id === match[1] && p.account === 'main'); if (p) p.status = input.status; return p; });
      return post ? json(res, 200, post) : json(res, 404, { error: '投稿が見つかりません' });
    }
    if (req.method !== 'GET') return json(res, 404, { error: '見つかりません' });
    const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
    const asset = assets[url.pathname];
    if (!asset) return json(res, 404, { error: '見つかりません' });
    const data = await readFile(path.join(root, 'public', asset[0]));
    res.writeHead(200, { 'content-type': `${asset[1]}; charset=utf-8` }); res.end(data);
  } catch (error) { json(res, error instanceof SyntaxError || error.message.includes('入力') || error.message.includes('日時') || error.message.includes('アカウント') || error.message.includes('本文') ? 400 : 500, { error: error.message }); }
});
server.listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}`));
