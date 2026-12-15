import { TEMPLATES } from './event-ui.js';
import { displayTime } from './scheduling.js';

export const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

const label = () => 'メイン';
const statuses = {
  superseded: ['修正済み', 'neutral'], pending: ['承認待ち', 'waiting'], processing: ['予約処理中', 'waiting'],
  queued: ['Buffer登録済み', 'good'], scheduled: ['予約済み', 'good'], sending: ['公開処理中', 'waiting'],
  sent: ['公開済み', 'good'], rejected: ['差し戻し', 'neutral'], unknown: ['要対応', 'issue'],
  error: ['公開に失敗', 'issue'], draft: ['Bufferで下書き', 'neutral'], needs_approval: ['Bufferで承認待ち', 'waiting']
};

function statusFor(post) {
  if (post.status === 'pending' && post.error) return statuses.unknown;
  return statuses[post.live?.status ?? post.status] ?? statuses.unknown;
}

const badge = post => {
  const [name, tone] = statusFor(post);
  return `<span class="status ${tone}">${name}</span>`;
};

function time(value) {
  return value && Number.isFinite(Date.parse(value)) ? displayTime(value) + ' JST' : '—';
}

const primary = (href, name) => `<a class="button primary" href="${h(href)}">${h(name)}</a>`;
const nav = [
  ['/admin', 'イベント計画', 'events'],
  ['/admin/materials', '素材の募集・確認', 'materials'],
  ['/admin/compose', '投稿を作る', 'compose'],
  ['/admin/posts', '投稿状況', 'posts'],
  ['/admin/templates', 'テンプレート', 'templates']
];

export function page({ title, user, tab, main, status = 200, notice, issue }) {
  const signedIn = Boolean(user);
  const sidebar = signedIn ? `<aside class="sidebar">
    <a href="/admin" class="brand"><span class="brand-mark">広</span><span>広報ノート</span></a>
    <nav aria-label="メインメニュー">${nav.filter(([, , key]) => key !== "materials" || user.manager).map(([url, name, key]) => `<a href="${url}"${key === tab ? ' aria-current="page"' : ''}>${name}</a>`).join('')}</nav>
    <div class="identity"><span class="avatar">${h([...String(user.name ?? '名')][0])}</span><span><strong>${h(user.name)}</strong><small>${user.manager ? '広報管理' : user.approver ? '承認担当' : 'メンバー'}</small></span>
    <form method="post" action="/admin/logout"><button class="quiet" type="submit">ログアウト</button></form></div>
  </aside>` : '';
  return new Response(`<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)} | 広報ノート</title><link rel="stylesheet" href="/pr-admin.css"><script src="/pr-admin.js" defer></script></head>
<body class="${signedIn ? 'app' : 'signin'}">${sidebar}<main id="main">
${notice ? `<p class="notice" tabindex="-1" role="${issue ? 'alert' : 'status'}">${h(notice)}</p>` : ''}
${main}</main></body></html>`, { status, headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    // Native form POSTs need a non-null Origin for the server's same-origin check.
    'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff'
  } });
}

export function entrance(title, message, action = true) {
  return `<section class="welcome"><div class="brand"><span class="brand-mark">広</span><span>広報ノート</span></div>
  <h1>${h(title)}</h1><p>${h(message)}</p>
  ${action ? primary('/admin/login', 'Discordでログイン') : ''}</section>`;
}

const heading = (title, detail, action = '') => `<header class="heading"><div><h1>${h(title)}</h1><p>${h(detail)}</p></div>${action}</header>`;
const eventLink = event => `/admin/events/${h(event.id)}`;

export function calendar({ month, today, events, canManage, counts, recent }) {
  const [year, monthNumber] = month.split('-').map(Number);
  const start = new Date(Date.UTC(year, monthNumber - 1, 1));
  const weekday = (start.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const grid = Array.from({ length: Math.ceil((weekday + days) / 7) * 7 }, (_, i) => {
    const day = i - weekday + 1;
    if (day < 1 || day > days) return '<div class="day outside" aria-hidden="true"></div>';
    const date = `${month}-${String(day).padStart(2, '0')}`;
    return `<div class="day${date === today ? ' today' : ''}"><span aria-label="${date}">${day}</span>
      ${events.filter(event => event.event_date === date).map(event => `<a class="calendar-event" title="${h(event.name)}" href="${eventLink(event)}">${h(event.name)}</a>`).join('')}</div>`;
  }).join('');
  const previous = new Date(Date.UTC(year, monthNumber - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 7);
  return `${heading('イベント計画', '開催日と投稿の進捗を確認します。', canManage ? primary('/admin/events/new', 'イベントを登録') : '')}
  <div class="metrics">
    ${canManage ? `<a href="/admin/materials"><span>未確認の素材</span><strong>${counts.materials}</strong></a>` : ''}
    <a href="/admin/posts?status=pending"><span>承認待ち</span><strong>${counts.waiting}</strong></a>
    <a href="/admin/posts?status=queued"><span>Buffer登録済み</span><strong>${counts.queued}</strong></a>
    <a href="/admin/posts?status=issue"><span>要対応</span><strong>${counts.issue}</strong></a>
  </div>
  <div class="actions">
    ${canManage ? primary('/admin/materials?new=1', '素材を募集する') : ''}
    <a class="button" href="/admin/compose">投稿を作る</a>
  </div>
  <div class="overview">
    <section class="surface calendar"><header class="section-heading"><h2>${year}年${monthNumber}月</h2>
      <div class="actions"><a class="button" href="/admin?month=${previous}">前月</a><a class="button" href="/admin">今月</a><a class="button" href="/admin?month=${next}">翌月</a></div>
    </header><div class="week">${['月','火','水','木','金','土','日'].map(day => `<span>${day}</span>`).join('')}</div><div class="grid">${grid}</div></section>
    <aside class="secondary">
      <section class="surface inset"><h2>今月のイベント</h2>${events.length ? events.map(event => `<a class="agenda" href="${eventLink(event)}"><time>${h(event.event_date.slice(5).replace('-', '/'))}</time><span><strong>${h(event.name)}</strong>${event.location ? `<small>${h(event.location)}</small>` : ''}</span></a>`).join('') : '<p class="muted">今月のイベントはありません。</p>'}</section>
      <section class="surface inset"><h2>最近の申請</h2>${recent.length ? recent.map(post => `<a class="recent" href="/admin/posts/${h(post.id)}"><span>${label(post.account)}｜${h(post.content || '画像のみ')}</span>${badge(post)}</a>`).join('') : '<p class="muted">表示できる申請はまだありません。</p>'}<a class="text-link" href="/admin/posts">投稿状況を開く</a></section>
    </aside>
  </div>`;
}

export function eventForm(event, { channels = [], channelNotice = '' } = {}) {
  const title = event?.id ? 'イベントを編集' : 'イベントを登録';
  return `${heading(title, '開催日はカレンダーから選べます。')}
  <form class="surface form inset narrow" method="post" action="${event?.id ? eventLink(event) : '/admin/events/new'}">
    <label>イベント名<input name="name" required maxlength="100" value="${h(event?.name)}"></label>
    <label>開催日<input type="date" name="date" required value="${h(event?.event_date)}"></label>
    <label>場所 <span class="muted">任意</span><input name="location" maxlength="100" value="${h(event?.location)}"></label>
    <label>広報チャンネル<select name="publicity_channel">
      <option value="">承認チャンネル（デフォルト）</option>
      ${event?.publicity_channel && !channels.some(channel => channel.id === event.publicity_channel)
        ? `<option value="${h(event.publicity_channel)}" selected>現在の選択（${h(event.publicity_channel)}）</option>` : ''}
      ${channels.map(channel => `<option value="${h(channel.id)}"${channel.id === event?.publicity_channel ? ' selected' : ''}>#${h(channel.name)}</option>`).join('')}
    </select></label>
    <p class="muted">募集への返信が届く場所です。Botが閲覧・送信できるチャンネルを選んでください。</p>
    ${channelNotice ? `<p class="notice">${h(channelNotice)}</p>` : ''}
    <div class="actions"><button class="primary" type="submit">保存する</button><a class="button" href="${event?.id ? eventLink(event) : '/admin'}">戻る</a></div>
  </form>`;
}

export function eventDetail(event, posts, canManage, publicityUrl) {
  return `${heading(event.name, `${event.event_date}${event.location ? ' ／ ' + event.location : ''}`, canManage ? primary(eventLink(event) + '?edit=1', '編集する') : '')}
  ${publicityUrl ? `<p><a class="text-link" href="${h(publicityUrl)}">Discordの広報チャンネルを開く</a>${event.publicity_channel ? '' : '（承認チャンネル）'}</p>` : ''}
  <div class="event-plans">${Object.entries(TEMPLATES).map(([kind, template]) => {
    const matches = posts.filter(post => post.template_kind === kind);
    return `<section class="surface inset plan"><h2>${h(template.title)}</h2>
      ${matches.length ? matches.map(post => `<a class="recent" href="/admin/posts/${h(post.id)}"><span>${h(post.content)}</span>${badge(post)}</a>`).join('') : '<p class="muted">原稿待ち</p>'}
      ${primary(`/admin/compose?event=${event.id}&kind=${kind}`, '原稿を作る')}</section>`;
  }).join('')}</div><div class="actions"><a class="button" href="/admin">イベント計画に戻る</a>
    ${canManage ? `<form method="post" action="${eventLink(event)}" data-confirm="このイベントを削除しますか？">
      <button class="danger" type="submit" name="action" value="delete">イベントを削除</button></form>` : ''}</div>`;
}

function eventOptions(events, selected) {
  return '<option value="">イベントを指定しない</option>' + events.map(event =>
    `<option value="${h(event.id)}"${event.id === selected ? ' selected' : ''}>${h(event.event_date)}  ${h(event.name)}</option>`).join('');
}

export function materialsPage(materials, requests, nonce, openRequest = false, events = []) {
  return `${heading('素材の募集・確認', 'Discordの「/広報パネル」→「イベント別の広報」で、素材を確認するチャンネルを設定できます。')}
  <details class="surface inset" ${openRequest ? 'open' : ''}><summary>素材を募集する</summary>
    <form class="form" action="/admin/requests" method="post" data-confirm="Discordの素材受付チャンネルに募集を送信しますか？">
      <input type="hidden" name="nonce" value="${h(nonce)}">
      <label>対象イベント<select name="event">${eventOptions(events)}</select></label>
      <label>募集内容<textarea name="title" rows="3" maxlength="500" required placeholder="例：試食会の告知に使うポスターを1枚お願いします"></textarea></label>
      <label>提出締切（日本時間）<input type="datetime-local" name="deadline" required></label>
      <p class="muted">募集への返信にBotのメンションを入れてもらうと、素材と募集が紐づきます。</p>
      <button class="primary">Discordで募集する</button>
    </form></details>
  ${requests.length ? `<section class="surface inset"><h2>募集状況</h2>${requests.map(q => {
    const open = !q.closed && Date.parse(q.deadline) > Date.now();
    return `<div class="recent"><span>${h(q.title)}<br><small>${open ? '募集中' : '締切済み'}｜${time(q.deadline)}｜提出 ${q.total} 件</small></span>
      ${open ? `<form action="/admin/requests/${h(q.id)}/close" method="post" data-confirm="この募集を締め切りますか？"><button>締め切る</button></form>` : ''}</div>`;
  }).join('')}</section>` : ''}
  <section class="surface inset"><h2>届いた素材</h2>${materials.length ? materials.map(item => `<div class="recent"><span>${item.has_image ? '【画像あり】' : ''}${h(item.content || '画像のみ')}<br><small>${h(item.title || "自主提出")}｜提出者 ${h(item.author_id)}｜${item.status === 'new' ? '未確認' : '送信結果を要確認'}</small></span>${item.status === 'new' ? `<a class="button" href="/admin/compose?material=${h(item.id)}">投稿案を作る</a><form method="post" action="/admin/materials/${h(item.id)}/dismiss" data-confirm="素材を見送り、提出者にDiscordで通知しますか？"><button type="submit">見送る</button></form>` : ''}</div>`).join('') : '<p class="muted">確認待ちの素材はありません。メンバーが受付チャンネルで @xXbot に素材を送り、「素材を送る」を押すとここに届きます。</p>'}</section>`;
}

export function compose({ id, events, eventId, kind, account, content, material, previous, rule, removeImage }) {
  const image = previous?.images[0] || (material?.has_image ? `/admin/materials/${material.id}/image` : '');
  const local = value => value ? new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0,16) : '';
  const selected = mode => rule?.mode === mode ? ' selected' : '';
  return `${heading(previous ? '投稿案を修正' : '投稿を作る', '本文と画像を確認して、承認チャンネルに送ります。')}
  ${previous ? `<p>修正前の申請は履歴に残ります。<a href="/admin/posts/${h(previous.id)}">元の申請を確認</a></p>` : ''}
  <form id="compose" class="compose" method="post" action="/admin/compose" enctype="multipart/form-data">
    <section class="surface inset form">
      <h2>1　投稿内容</h2>
      ${previous ? `<input type="hidden" name="previous" value="${h(previous.id)}">` : ''}
      <input type="hidden" name="id" value="${h(id)}"><input type="hidden" name="kind" value="${h(kind)}">${material ? `<input type="hidden" name="material" value="${h(material.id)}">` : ''}
      <label>対象イベント<select name="event">${eventOptions(events, eventId)}</select></label>
      ${material || previous ? '' : `<details class="template-picker"><summary>テンプレートから本文を作る</summary>
        <div class="actions"><label>種類<select id="template-kind">${Object.entries(TEMPLATES).map(([key, template]) => `<option value="${key}"${key === kind ? ' selected' : ''}>${template.title}</option>`).join('')}</select></label>
        <button type="button" id="apply-template">本文に反映</button></div>
        <p role="status" id="template-result"></p></details>`}
      <label>本文<textarea id="compose-text" name="content" maxlength="1500" rows="6" placeholder="Xに公開する文章を入力">${h(content)}</textarea></label>
      <p class="muted" id="length" aria-live="polite">送信時にXの文字数を確認します。</p>
      <label>画像 <span class="muted">JPEG・PNGを1枚、5 MBまで${image ? '。選択すると画像を差し替えます' : ''}</span><input id="compose-image" name="image" type="file" accept=".jpg,.jpeg,.png,image/png,image/jpeg"></label>
      ${previous?.missing ? '<p class="notice">前の添付を確認できません。画像を再添付するか、画像なしを選択してください。</p>' : ''}
      ${image || previous?.missing ? `<label><input type="checkbox" name="remove_image" value="1"${removeImage ? ' checked' : ''}> 元の画像を使用しない</label>` : ''}
      <h2>2　公開日時 <small>日本時間</small></h2>
      <label>予約方法<select name="schedule_mode"><option value="auto"${selected('auto')}>空き時間に自動配置</option><option value="fixed"${selected('fixed')}>日時指定</option><option value="countdown"${selected('countdown')}>イベント開催日から逆算</option></select></label>
      <div class="actions" id="quick-range"><button type="button" data-range="1">今から24時間</button><button type="button" data-range="3">今から3日間</button></div>
      <label data-schedule="auto">投稿可能な開始日時<input type="datetime-local" name="start_at" value="${local(rule?.start_at)}"></label>
      <label data-schedule="auto">投稿期限<input type="datetime-local" name="end_at" value="${local(rule?.end_at)}"></label>
      <div id="slot-panel"><p class="muted">毎日12・15・18・21時から、他の予約と1時間以上離れた最初の枠を選びます。直近5分は対象外です。</p>
        <button type="button" id="check-slot">空き枠を確認</button><p aria-live="polite" id="slot-result">開始日時と期限を入力するか、上の期間を選んでください。</p></div>
      <label data-schedule="fixed">指定日時<input type="datetime-local" name="fixed_at" value="${local(rule?.fixed_at)}"></label>
      <label data-schedule="countdown">開催の何日前に投稿しますか（18時に公開）<input type="number" name="days_before" value="${h(rule?.days_before)}" min="1" max="365"></label>
    </section>
    <section class="surface inset preview" aria-labelledby="preview-title"><h2 id="preview-title">3　投稿プレビュー</h2>
      <p id="preview-account" class="preview-account">${label(account)}</p><p id="preview-text" class="post-body">${h(content || '入力した本文がここに表示されます。')}</p>
      <img id="preview-image" ${image ? `src="${h(image)}" ${removeImage ? 'hidden' : ''}` : 'hidden'} alt="添付した投稿画像">
      <p id="preview-time" class="notice" aria-live="polite"></p>
      <p class="muted">送信先はDiscordの承認チャンネルです。承認後にXへの投稿が予約されます。</p>
      <button class="primary" type="submit">${previous ? '修正して再申請' : '承認に送る'}</button>
      <a href="${previous ? '/admin/posts/' + h(previous.id) : material ? '/admin/materials' : '/admin/posts'}">${previous ? '元の申請に戻る' : material ? '素材一覧に戻る' : '投稿状況を確認'}</a>
    </section>
  </form>`;
}

export function postsPage(posts, status, offset) {
  return `${heading('投稿状況', 'DiscordとWebから送った申請を確認します。', primary('/admin/compose', '投稿を作る'))}
  <form method="get" class="surface inset template-filter"><label>状態<select name="status">
    ${[['','すべて'],['pending','承認待ち'],['queued','Buffer登録済み'],['issue','要対応'],['rejected','差し戻し']].map(([value, name]) => `<option value="${value}"${status === value ? ' selected' : ''}>${name}</option>`).join('')}
  </select></label><button type="submit">絞り込む</button></form>
  <section class="surface inset">${posts.length ? `<div class="post-list">${posts.map(post => `<a class="post-row" href="/admin/posts/${h(post.id)}">
    <span class="account">${label(post.account)}</span><span class="post-row-text">${h(post.content || '画像のみ')}</span>${badge(post)}
    <span class="muted">${post.status === 'pending' && post.error ? '原因と対処を確認 →' : post.status === 'unknown' ? 'Bufferで確認' : post.status === 'rejected' ? '差し戻し内容を確認 →' : post.status === 'pending' ? '申請内容を確認 →' : h(time(post.live?.sentAt ?? post.live?.dueAt))}</span></a>`).join('')}</div>` : '<p class="muted">該当する投稿はありません。</p>'}</section>
  <div class="actions pagination">${offset ? `<a class="button" href="/admin/posts?${h(new URLSearchParams({ status, offset: Math.max(0, offset - 12) }))}">前へ</a>` : ''}
  ${posts.length === 12 ? `<a class="button" href="/admin/posts?${h(new URLSearchParams({ status, offset: offset + 12 }))}">次へ</a>` : ''}</div>`;
}

export function postDetail({ revisions, post, review, user, events, eventId, discordUrl, scheduleRule }) {
  return `${heading(`${label(post.account)}の投稿申請`, '公開予定と承認内容を確認します。')}
  <div class="compose">
    <article class="surface inset"><div class="section-heading"><h2>投稿内容</h2>${badge(post)}</div>
    <p class="post-body">${h(post.content || '画像のみ')}</p>
    ${review?.imageUrls?.[0] ? `<img class="post-image" src="${h(review.imageUrls[0])}" alt="投稿の添付画像">` : ''}
    ${discordUrl ? `<p><a class="text-link" href="${h(discordUrl)}">Discordの承認カードを開く</a></p>` : ''}</article>
    <section class="surface inset form"><h2>確認と承認</h2>
      ${post.live ? `<dl><dt>公開予定・公開時刻</dt><dd>${h(time(post.live.sentAt ?? post.live.dueAt))}</dd></dl>` : ''}
      ${scheduleRule ? `<p>予約方法：${h(scheduleRule.mode === 'auto' ? `自動配置 ${time(scheduleRule.start_at)} 〜 ${time(scheduleRule.end_at)}` : scheduleRule.mode === 'fixed' ? `日時指定 ${time(scheduleRule.fixed_at)}` : `イベントの${scheduleRule.days_before}日前 18:00 JST`)}</p>` : ''}
      ${post.status === 'unknown' ? '<p class="notice">Bufferへの登録結果が不明です。二重投稿を防ぐため、Bufferのキューと公開済み投稿を確認してください。</p>' : ''}
      ${post.status === 'pending' && !review ? '<p class="notice">承認カードを取得できません。再読み込みして添付を確認してください。承認担当はこのまま差し戻せます。</p>' : ''}
      ${post.status === 'pending' && post.error ? `<p class="notice">${h(post.error)}</p>` : ''}
      ${post.status === 'rejected' && post.error?.startsWith('review:') ? `<p class="notice">差し戻し理由　${h(post.error.slice(7))}</p>` : ''}
      ${revisions.map(r => r.post_id === post.id ? primary('/admin/posts/' + r.previous_id, '修正前の申請') : primary('/admin/posts/' + r.post_id, '修正後の申請')).join('')}
      ${user.manager && !post.buffer_id && (post.status === 'rejected' || (post.status === 'pending' && post.error)) ? primary('/admin/compose?previous=' + post.id, '修正して再申請') : ''}
      ${user.approver && post.status === 'pending' ? `
        ${review ? `<form method="post" class="form">
          ${events.length ? `<label>関連イベント<select name="event">${eventOptions(events, eventId)}</select></label>` : ''}
          <button class="${post.error ? '' : 'primary'}" name="decision" value="approve" type="submit">${post.error ? '同じ条件で予約を再試行' : '承認して予約'}</button>
        </form>` : ''}
        <details><summary>差し戻す</summary><form method="post" class="form">
        <label>差し戻しの理由（任意）<textarea name="reason" maxlength="300" rows="3" placeholder="修正してほしい点"></textarea></label>
        <button class="danger" name="decision" value="reject" type="submit">差し戻しを確定</button></form></details>
      ` : post.status === 'pending' ? '<p class="muted">承認担当の確認を待っています。</p>' : ''}
    </section>
  </div><p><a class="text-link" href="/admin/posts">投稿状況に戻る</a></p>`;
}

export function templatesPage(templates, manager) {
  return `${heading('テンプレート', 'イベント投稿の文章を用意します。')}
  <div class="event-plans">${templates.map(template => `<section class="surface inset plan"><h2>${h(TEMPLATES[template.kind].title)}</h2>
  ${manager ? `<form class="form" method="post"><input type="hidden" name="kind" value="${h(template.kind)}">
    <label>テンプレート本文<textarea name="body" maxlength="1500" rows="8" required>${h(template.body)}</textarea></label>
    <p class="muted">差し込み項目は {{イベント名}}、{{開催日}}、{{場所}} です。</p><button type="submit">保存する</button>
  </form>` : `<p class="post-body">${h(template.body)}</p>`}
  <p><a class="text-link" href="/admin/compose?kind=${h(template.kind)}">このテンプレートを使う</a></p></section>`).join('')}</div>`;
}
