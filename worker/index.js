const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const ephemeral = content => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
function hex(value) { if (!value || !/^(?:[\da-f]{2})+$/i.test(value)) throw Error('invalid hex'); return Uint8Array.from(value.match(/../g), v => parseInt(v, 16)); }
async function verified(request, raw, publicKey) {
  try {
    const timestamp = request.headers.get('X-Signature-Timestamp');
    const signature = request.headers.get('X-Signature-Ed25519');
    if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const key = await crypto.subtle.importKey('raw', hex(publicKey), 'Ed25519', false, ['verify']);
    return crypto.subtle.verify('Ed25519', key, hex(signature), new TextEncoder().encode(timestamp + raw));
  } catch { return false; }
}
async function bufferPost(post, env) {
  const channel = post.account === 'main' ? env.BUFFER_MAIN_CHANNEL_ID : env.BUFFER_SUB_CHANNEL_ID;
  if (!env.BUFFER_API_KEY || !channel) throw Error('Bufferの設定が不足しています');
  const result = await fetch('https://api.buffer.com', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.BUFFER_API_KEY}` }, body: JSON.stringify({ query: 'mutation Create($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }', variables: { input: { text: post.content, channelId: channel, schedulingType: 'automatic', mode: 'addToQueue' } } }) });
  const data = await result.json();
  if (!result.ok || data.errors || data.data?.createPost?.__typename !== 'PostActionSuccess') throw Error(data.errors?.[0]?.message || data.data?.createPost?.message || 'Bufferから不明な応答');
  return data.data.createPost.post.id;
}
async function editMessage(interaction, payload) {
  await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }) });
}
async function processApproval(interaction, post, env) {
  let id;
  try {
    id = await bufferPost(post, env);
    await env.DB.prepare("UPDATE posts SET status = 'queued', buffer_id = ? WHERE id = ?").bind(id, post.id).run();
  } catch (error) {
    await env.DB.prepare("UPDATE posts SET status = 'unknown', error = ? WHERE id = ?").bind(String(error.message).slice(0, 500), post.id).run();
    await editMessage(interaction, { content: `⚠️ Bufferへの登録結果を確認できません。重複投稿を防ぐため再送しません。Buffer側を確認してください。\n\n${post.content}`, components: [] });
    return;
  }
  await editMessage(interaction, { content: `✅ Bufferのキューに登録しました（${post.account === 'main' ? 'メイン' : 'サブ'}）。\n\n${post.content}`, components: [] });
}
export default { async fetch(request, env, ctx) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/interactions') return new Response('Not found', { status: 404 });
  const raw = await request.text();
  if (!await verified(request, raw, env.DISCORD_PUBLIC_KEY)) return new Response('Invalid signature', { status: 401 });
  let i; try { i = JSON.parse(raw); } catch { return response({ error: 'Invalid JSON' }, 400); }
  if (i.type === 1) return response({ type: 1 });
  if (!env.DISCORD_GUILD_ID || i.guild_id !== env.DISCORD_GUILD_ID) return response(ephemeral('このサーバーでは利用できません。'));
  if (i.type === 2 && i.data?.name === '投稿申請') {
    const opts = Object.fromEntries((i.data.options || []).map(o => [o.name, o.value]));
    if (!['main', 'sub'].includes(opts.投稿先) || typeof opts.本文 !== 'string' || !opts.本文.trim() || opts.本文.length > 1500) return response(ephemeral('投稿先と本文を確認してください。本文は1500文字以内です。'));
    const id = i.id;
    try { await env.DB.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?)').bind(id, opts.投稿先, opts.本文.trim(), 'pending', i.member.user.id).run(); }
    catch { return response(ephemeral('申請を保存できませんでした。')); }
    return response({ type: 4, data: { content: `📝 投稿申請｜${opts.投稿先 === 'main' ? 'メイン' : 'サブ'}\n申請者: <@${i.member.user.id}>\n\n${opts.本文.trim()}`, allowed_mentions: { parse: [] }, components: [{ type: 1, components: [{ type: 2, style: 3, label: '承認して予約', custom_id: `approve:${id}` }, { type: 2, style: 4, label: '差し戻し', custom_id: `reject:${id}` }] }] } });
  }
  if (i.type === 3) {
    const match = /^(approve|reject):(\d+)$/.exec(i.data?.custom_id || '');
    if (!match) return response(ephemeral('不明な操作です。'));
    if (!env.DISCORD_APPROVER_ROLE_ID || !i.member?.roles?.includes(env.DISCORD_APPROVER_ROLE_ID)) return response(ephemeral('承認担当ロールが必要です。'));
    const status = match[1] === 'approve' ? 'processing' : 'rejected';
    const changed = await env.DB.prepare("UPDATE posts SET status = ? WHERE id = ? AND status = 'pending' RETURNING id, account, content").bind(status, match[2]).first();
    if (!changed) return response(ephemeral('この申請はすでに処理されています。'));
    if (status === 'rejected') return response({ type: 7, data: { content: `↩️ 差し戻しました。\n\n${changed.content}`, components: [], allowed_mentions: { parse: [] } } });
    ctx.waitUntil(processApproval(i, changed, env));
    return response({ type: 7, data: { content: `⏳ Bufferに登録しています。\n\n${changed.content}`, components: [], allowed_mentions: { parse: [] } } });
  }
  return response(ephemeral('対応していない操作です。'));
} };
