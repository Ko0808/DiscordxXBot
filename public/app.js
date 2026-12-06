const $ = selector => document.querySelector(selector);
let posts = [];
const labels = { pending: '承認待ち', approved: '承認済み', rejected: '差し戻し' };
const templates = { event: '【イベントのお知らせ】\n\nイベント名：\n日時：\n場所：\n内容：\n\n皆さまのご参加をお待ちしています！', reminder: '【まもなく開催】\n\nイベント名：\n日時：\n場所：\n\nお会いできるのを楽しみにしています！', report: '【イベントレポート】\n\nイベント名：\n開催日：\n\nご参加いただいた皆さま、ありがとうございました！\n\n※開催後の内容を確認してから投稿してください。' };
async function request(url, options) { const response = await fetch(url, options); const data = await response.json(); if (!response.ok) throw new Error(data.error || '通信に失敗しました'); return data; }
function el(tag, className, value) { const node = document.createElement(tag); if (className) node.className = className; if (value !== undefined) node.textContent = value; return node; }
function render() {
  $('#pending-count').textContent = posts.filter(p => p.status === 'pending').length;
  $('#approved-count').textContent = posts.filter(p => p.status === 'approved').length;
  $('#total-count').textContent = posts.length;
  const list = $('#post-list'); list.replaceChildren();
  const visible = posts.filter(p => $('#filter').value === 'all' || p.status === $('#filter').value);
  if (!visible.length) { const empty = el('div', 'empty'); empty.append(el('div', 'empty-icon', '✉'), el('b', '', 'ここに投稿が並びます'), el('p', '', '投稿案を作成して、最初の一歩を始めましょう。')); list.append(empty); return; }
  for (const post of visible) {
    const card = el('article', 'post'); const top = el('div', 'post-top');
    top.append(el('span', `account ${post.account}`, post.account === 'main' ? 'メイン' : 'サブ'), el('span', `status ${post.status}`, labels[post.status]));
    const content = el('p', 'post-content', post.content);
    const date = el('div', 'post-date', post.scheduledAt ? `希望日時 ${new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(post.scheduledAt))}` : '希望日時の指定なし');
    const actions = el('div', 'actions');
    for (const [status, label] of [['approved', '承認する'], ['rejected', '差し戻す'], ['pending', '承認待ちに戻す']]) {
      if (post.status === status || (post.status === 'pending' && status === 'pending') || (post.status !== 'pending' && status !== 'pending')) continue;
      const button = el('button', 'action', label); button.addEventListener('click', async () => { try { await request(`/api/posts/${post.id}/status`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }) }); await refresh(); } catch (e) { alert(e.message); } }); actions.append(button);
    }
    card.append(top, content, date, actions); list.append(card);
  }
}
async function refresh() { posts = await request('/api/posts'); render(); }
$('#filter').addEventListener('change', render);
$('#content').addEventListener('input', () => { $('#length').textContent = `${[...$('#content').value].length} 文字（Xの正式な文字数判定は未対応）`; });
$('#template').addEventListener('change', () => { if ($('#template').value !== 'free' && (!$('#content').value || confirm('本文をテンプレートで置き換えますか？'))) { $('#content').value = templates[$('#template').value]; $('#content').dispatchEvent(new Event('input')); } });
$('#post-form').addEventListener('submit', async event => { event.preventDefault(); const message = $('#form-message'); try { await request('/api/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: $('#account').value, content: $('#content').value, scheduledAt: $('#scheduled').value ? new Date($('#scheduled').value).toISOString() : null }) }); event.target.reset(); $('#length').textContent = '0 文字'; message.textContent = '投稿案を保存しました。'; await refresh(); } catch (error) { message.textContent = error.message; } });
refresh().catch(error => { $('#post-list').textContent = `読み込みに失敗しました：${error.message}`; });
