import twitterText from 'twitter-text';
import { AdminError, adminOrigin, beginLogin, completeLogin, redirectTo, signedInMember, signOut } from './admin-auth.js';
import { bufferQuery, countdownDays, eventDateFromInput, localDate } from './scheduling.js';
import { TEMPLATES } from './event-ui.js';
import { calendar, compose, entrance, eventDetail, eventForm, h, page, postDetail, postsPage, templatesPage, materialsPage } from './admin-view.js';
import { materialsTable, requestTables, announce, revisionTable, notifyAuthor, submitMaterial } from './materials.js';
import { defaultPublicityChannel, guildTextChannels, publicityChannelsTable, savePublicityChannel } from './publicity-channels.js';

const numeric = value => typeof value === 'string' && /^\d{1,22}$/.test(value);
const newId = () => ((BigInt(Date.now()) << 24n) | BigInt(crypto.getRandomValues(new Uint32Array(1))[0] & 0xffffff)).toString();
const string = (form, name) => String(form.get(name) ?? '').trim();
const POSTS = 'id, account, content, status, author_id, buffer_id, error';
const NOTICES = {
  requested: 'Discordに募集を送りました。募集への返信は「届いた素材」に表示されます。',
  closed: '募集を締め切りました。', dismissed: '素材を見送りました。',
  saved: '保存しました。', sent: 'Discordの承認チャンネルに申請を送りました。',
  already: 'この申請は送信済みです。', deleted: 'イベントを削除しました。', decision: '最新の状態を表示しています。',
  rejected: '投稿案を差し戻しました。'
};
const templateTable = db => db.prepare('CREATE TABLE IF NOT EXISTS web_templates (kind TEXT PRIMARY KEY, body TEXT NOT NULL)').run();
export const jstInput = value => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return null;
  const parsed = Date.parse(value + ':00+09:00');
  if (!Number.isFinite(parsed) || new Date(parsed + 9 * 3600000).toISOString().slice(0, 16) !== value) return null;
  return new Date(parsed).toISOString();
};

function roleAllowed(user) {
  return user.approver || user.manager ? 1 : 0;
}

async function readForm(request) {
  const limit = 5_050_000;
  if (Number(request.headers.get('content-length')) > limit) throw new AdminError(413, '添付画像は5 MBまでです。');
  const reader = request.body?.getReader();
  if (!reader) throw new AdminError(400, '入力内容を取得できませんでした。');
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new AdminError(413, '添付画像は5 MBまでです。');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    return await new Response(new Blob(chunks), { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData();
  } catch {
    throw new AdminError(400, '入力内容を取得できませんでした。');
  }
}

async function templates(db) {
  await templateTable(db);
  const { results } = await db.prepare('SELECT kind, body FROM web_templates').all();
  return Object.entries(TEMPLATES).map(([kind, template]) => ({
    kind,
    body: results.find(row => row.kind === kind)?.body ?? `${template.opening}\n\n{{イベント名}}\n開催日：{{開催日}}\n場所：{{場所}}`
  }));
}

function fillTemplate(body, event) {
  const values = { イベント名: event?.name ?? '', 開催日: event?.event_date ?? '', 場所: event?.location ?? '' };
  return body.replace(/\{\{(イベント名|開催日|場所)\}\}/g, (_, key) => values[key])
    .split('\n').filter(line => !/^(開催日|場所)[：:]\s*$/.test(line)).join('\n').trim();
}

async function findEvent(db, value) {
  if (!numeric(value)) return null;
  return db.prepare('SELECT id, name, event_date, location, created_by FROM events WHERE id = ?').bind(value).first();
}

async function eventOptions(db, services, selected) {
  await services.eventsTable(db);
  const { results } = await db.prepare(`SELECT id, name, event_date, location FROM events
    ORDER BY CASE WHEN event_date >= ? THEN 0 ELSE 1 END, event_date ASC, id ASC LIMIT 80`).bind(localDate(Date.now())).all();
  if (selected && !results.some(event => event.id === selected)) {
    const event = await findEvent(db, selected);
    if (event) results.unshift(event);
  }
  return results;
}

async function latestPosts(db, user, { status = '', limit = 12, offset = 0 } = {}) {
  const condition = status === 'pending' ? "status = 'pending' AND error IS NULL"
    : status === 'issue' ? "(status = 'unknown' OR (status = 'pending' AND error IS NOT NULL))"
      : status ? 'status = ?' : '1 = 1';
  const args = [roleAllowed(user), user.id];
  if (condition === 'status = ?') args.push(status);
  const { results } = await db.prepare(`SELECT ${POSTS} FROM posts
    WHERE account = 'main' AND (? = 1 OR author_id = ?) AND (${condition})
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset).all();
  return results;
}

async function withLiveStatus(env, post) {
  if (post.status !== 'queued' || !post.buffer_id || !env.BUFFER_API_KEY?.trim()) return post;
  try {
    const result = await bufferQuery(env, 'query AdminPost($id: PostId!) { post(input: { id: $id }) { status dueAt sentAt } }', { id: post.buffer_id });
    return { ...post, live: result.post };
  } catch {
    return post;
  }
}

async function loadCalendar(env, services, user, month) {
  await services.eventsTable(env.DB);
  const [events, counts, recent] = await Promise.all([
    env.DB.prepare('SELECT id, name, event_date, location FROM events WHERE substr(event_date, 1, 7) = ? ORDER BY event_date, name').bind(month).all(),
    env.DB.prepare(`SELECT count(CASE WHEN status = 'pending' AND error IS NULL THEN 1 END) AS waiting,
      count(CASE WHEN status = 'queued' THEN 1 END) AS queued,
      count(CASE WHEN status = 'unknown' OR (status = 'pending' AND error IS NOT NULL) THEN 1 END) AS issue
      FROM posts WHERE account = 'main' AND (? = 1 OR author_id = ?)`).bind(roleAllowed(user), user.id).first(),
    latestPosts(env.DB, user, { limit: 4 })
  ]);
  if (user.manager) {
    await materialsTable(env.DB);
    counts.materials = (await env.DB.prepare("SELECT COUNT(*) AS n FROM materials WHERE account = 'main' AND status = 'new'").first()).n;
  }
  return { events: events.results, counts, recent };
}

async function showCompose(env, services, user, given, notice, code) {
  const { kind = '', eventId = '', id = newId() } = given;
  const events = await eventOptions(env.DB, services, eventId);
  const initial = Object.hasOwn(TEMPLATES, kind)
    ? fillTemplate((await templates(env.DB)).find(item => item.kind === kind).body, events.find(event => event.id === eventId))
    : '';
  return page({ title: '投稿を作る', user, tab: 'compose', notice, issue: Boolean(notice), status: code,
    main: compose({ previous: given.previous, rule: given.rule, removeImage: given.removeImage, id, events, eventId, kind, material: given.material, content: given.content ?? initial }) });
}

export async function materialImageUrls(env, services, material) {
  const response = await fetch(`https://discord.com/api/v10/channels/${material.channel_id}/messages/${material.id}`, {
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` }, redirect: 'manual', signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new AdminError(409, '元の素材を取得できません。投稿者に画像の再送を依頼してください。');
  const message = await response.json();
  const attachment = message.author?.id === material.author_id && message.attachments?.find(item => item.id === material.attachment_id);
  const urls = [services.discordImageUrl(attachment?.url), services.discordImageUrl(attachment?.proxy_url)].filter(Boolean);
  if (!urls.length) throw new AdminError(409, '元の画像が削除または変更されています。画像を再送してください。');
  return urls;
}

async function materialImage(env, services, material) {
  const urls = await materialImageUrls(env, services, material);
  try { return await services.downloadDiscordImage(urls); }
  catch { throw new AdminError(409, '素材の画像を取得できません。画像を再送してください。'); }
}

async function loadPrevious(env, services, user, id) {
  if (!user.manager || !numeric(id)) throw new AdminError(403, '再申請には広報担当ロールが必要です。');
  await revisionTable(env.DB);
  await services.scheduleRulesTable(env.DB);
  await services.eventLinksTable(env.DB);
  const post = await env.DB.prepare(`SELECT p.*, COALESCE(r.root_id,p.id) AS root_id, l.event_id, l.template_kind
    FROM posts p LEFT JOIN post_revisions r ON p.id = r.post_id LEFT JOIN post_event_links l ON p.id = l.post_id
    WHERE p.id = ? AND p.account = 'main' AND p.buffer_id IS NULL AND (p.status = 'rejected' OR (p.status = 'pending' AND p.error IS NOT NULL))`).bind(id).first();
  if (!post) throw new AdminError(409, 'この申請は修正できません。最新の投稿状況を確認してください。');
  const review = await services.webReview(env, id).catch(() => null);
  post.review = review;
  post.images = review?.imageUrls ?? [];
  post.missing = !review || (review.message.attachments?.length && !post.images.length);
  post.rule = await env.DB.prepare('SELECT * FROM post_schedule_rules WHERE post_id = ?').bind(id).first();
  return post;
}

export async function checkWindow(env, services, start, end) {
  if (!start || !end || Date.parse(end) <= Date.now() ||
      Date.parse(start) > Date.parse(end) || Date.parse(end) - Date.parse(start) > 365 * 86400000)
    return { issue: '開始日時と未来の期限を365日以内の範囲で指定してください。' };
  try {
    const slot = await services.availableSlot(env, start, end);
    return slot ? { slot } : { issue: '投稿期限までに空き枠がありません。範囲を広げるか、日時指定に変更してください。' };
  } catch {
    return { issue: 'Bufferの予定を確認できません。少し待ってから再確認してください。' };
  }
}

async function submitCompose(env, services, user, form) {
  const entry = { id: string(form, 'id'), kind: string(form, 'kind'), eventId: string(form, 'event'), content: string(form, 'content') };
  const materialId = string(form, 'material');
  const previousId = string(form, 'previous');
  if (previousId && materialId) throw new AdminError(400, '申請元を確認してください。');
  const previous = previousId ? await loadPrevious(env, services, user, previousId) : null;
  entry.previous = previous;
  entry.removeImage = string(form, 'remove_image') === '1';
  let material;
  if (materialId) {
    if (!user.manager || !numeric(materialId)) throw new AdminError(403, '素材の編集には広報担当ロールが必要です。');
    await materialsTable(env.DB);
    material = await env.DB.prepare('SELECT * FROM materials WHERE id = ? AND account = \'main\'').bind(materialId).first();
    if (!material || material.status !== 'new') throw new AdminError(409, 'この素材は処理済みか、確認が必要です。');
    entry.id = material.id;
    entry.material = material;
  }
  const fail = message => showCompose(env, services, user, entry,
    form.get('image')?.size ? message + ' 選択したファイルは再添付してください。' : message, 400);
  if (!numeric(entry.id) || (form.has('account') && string(form, 'account') !== 'main')) return fail('投稿案を開き直してください。');
  if (entry.kind && !Object.hasOwn(TEMPLATES, entry.kind)) return fail('テンプレートを選び直してください。');
  if (entry.eventId && !await findEvent(env.DB, entry.eventId)) return fail('対象イベントを選び直してください。');
  const mode = string(form, 'schedule_mode');
  if (previous && !mode) return fail('予約方法を選択してください。');
  let scheduleRule;
  if (mode) {
    const startAt = jstInput(string(form, 'start_at'));
    const endAt = jstInput(string(form, 'end_at'));
    const fixedAt = jstInput(string(form, 'fixed_at'));
    const daysBefore = Number(string(form, 'days_before'));
    entry.rule = { mode, start_at: startAt, end_at: endAt, fixed_at: fixedAt, days_before: daysBefore };
    if (mode === 'auto') {
      const { issue } = await checkWindow(env, services, startAt, endAt);
      if (issue) return fail(issue);
    }
    if (!['auto', 'fixed', 'countdown'].includes(mode) ||
        (mode === 'fixed' && (!fixedAt || Date.parse(fixedAt) <= Date.now())) ||
        (mode === 'countdown' && (!entry.eventId || !Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > 365))) return fail('予約方法に必要な日時・イベント・日数を確認してください。');
    scheduleRule = { mode, startAt, endAt, fixedAt, daysBefore: mode === 'countdown' ? daysBefore : null };
  }
  const file = form.get('image');
  const hasImage = Boolean(file && typeof file !== 'string' && file.size > 0);
  if (!hasImage && previous?.missing && !entry.removeImage) return fail('前の画像を確認できません。画像を再添付するか、画像を使用しないにチェックしてください。');
  const useMaterialImage = !hasImage && (material?.has_image || previous?.images.length) && !entry.removeImage;
  const { valid, weightedLength } = twitterText.parseTweet(entry.content);
  if (entry.content.length > 1500 || (entry.content && !valid)) return fail(`本文を確認してください。Xの文字数は ${weightedLength} / 280 です。`);
  if (!entry.content && !hasImage && !useMaterialImage) return fail('本文か画像を入力してください。');
  if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return fail('Discordの承認チャンネルを設定してください。');
  let imageFile;
  if (hasImage) {
    if (file.size > 5_000_000) return fail('画像は5 MBまでです。');
    if (!env.BUFFER_ORGANIZATION_ID?.trim()) return fail('画像投稿のBuffer設定を確認してください。');
    try { imageFile = services.imageFileFromBytes(new Uint8Array(await file.arrayBuffer())); }
    catch { return fail('画像はJPEGまたはPNGで添付してください。'); }
  }
  if (useMaterialImage) {
    if (!env.BUFFER_ORGANIZATION_ID?.trim()) return fail('画像投稿のBuffer設定を確認してください。');
    try { imageFile = previous ? await services.downloadDiscordImage(previous.images) : await materialImage(env, services, material); }
    catch { return fail('画像を取得できません。再添付してください。'); }
  }
  let result;
  try {
    const submit = () => services.sendForApproval(env, {
      id: entry.id, author: user.id, content: entry.content, imageFile, preview: true, v2: true,
      eventId: entry.eventId || undefined, kind: entry.kind || null, scheduleRule, previous
    });
    result = material ? await submitMaterial(env.DB, material.id, submit) : await submit();
  } catch (error) {
    if (error instanceof AdminError) throw error;
    console.error('Web submission result unavailable', error.name);
    throw new AdminError(502, '申請結果を確認できませんでした。投稿状況とDiscordの承認チャンネルを確認してください。');
  }
  if (result.error) {
    return fail(result.error);
  }
  return redirectTo(`/admin/posts/${entry.id}?notice=${result.duplicate ? 'already' : 'sent'}`);
}

async function adminPage(request, url, env, services, user, ctx) {
  const path = url.pathname.replace(/\/$/, '');
  const postRequest = request.method === 'POST';
  const render = (title, tab, main, options = {}) => page({ title, user, tab, main, notice: NOTICES[url.searchParams.get('notice')], ...options });

  if (path === '/admin' && !postRequest) {
    const today = localDate(Date.now());
    const requested = url.searchParams.get('month');
    const month = /^20\d\d-(0[1-9]|1[0-2])$/.test(requested ?? '') ? requested : today.slice(0, 7);
    const data = await loadCalendar(env, services, user, month);
    return render('イベント計画', 'events', calendar({ ...data, month, today, canManage: user.manager }));
  }

  const eventRoute = /^\/admin\/events\/(new|\d{1,22})$/.exec(path);
  if (eventRoute) {
    await services.eventsTable(env.DB);
    await publicityChannelsTable(env.DB);
    const create = eventRoute[1] === 'new';
    const event = create ? null : await findEvent(env.DB, eventRoute[1]);
    if (!create && !event) throw new AdminError(404, 'イベントが見つかりません。');
    const channel = event && await env.DB.prepare('SELECT channel_id FROM publicity_channels WHERE event_id = ?').bind(event.id).first();
    if (event) event.publicity_channel = channel?.channel_id ?? '';
    const canEdit = user.manager || event?.created_by === user.id;
    if (postRequest || create || url.searchParams.has('edit')) {
      if (!canEdit) throw new AdminError(403, 'イベントの管理には担当ロールが必要です。');
      const loadChannels = async () => {
        try { return { channels: await guildTextChannels(env) }; }
        catch (error) {
          if (!(error instanceof AdminError)) throw error;
          return { channels: [], channelNotice: error.message };
        }
      };
      if (!postRequest) {
        return render(create ? 'イベントを登録' : 'イベントを編集', 'events', eventForm(event, await loadChannels()));
      }
      const form = await readForm(request);
      if (event && string(form, 'action') === 'delete') {
        await env.DB.batch([env.DB.prepare('DELETE FROM events WHERE id = ?').bind(event.id),
          savePublicityChannel(env.DB,event.id,'')]);
        return redirectTo('/admin?notice=deleted');
      }
      const channelId = form.has('publicity_channel') ? string(form, 'publicity_channel') : event?.publicity_channel ?? '';
      const values = { id: event?.id, name: string(form, 'name'), event_date: eventDateFromInput(string(form, 'date')),
        location: string(form, 'location'), publicity_channel: channelId };
      if (!values.name || values.name.length > 100 || !values.event_date || values.location.length > 100) {
        return render('イベントを保存', 'events', eventForm(values, await loadChannels()), { notice: 'イベント名、開催日、場所を確認してください。', issue: true, status: 400 });
      }
      if (channelId && channelId !== event?.publicity_channel) {
        const options = await loadChannels();
        if (!options.channels.some(item => item.id === channelId)) {
          return render('イベントを保存', 'events', eventForm(values, options), {
            notice: options.channelNotice || 'このサーバーのテキストチャンネルを選択してください。',
            issue: true, status: options.channelNotice ? 503 : 400
          });
        }
      }
      const id = event?.id ?? newId();
      const save = event
        ? env.DB.prepare('UPDATE events SET name = ?, event_date = ?, location = ? WHERE id = ?').bind(values.name, values.event_date, values.location, id)
        : env.DB.prepare('INSERT INTO events (id, name, event_date, location, created_by) VALUES (?, ?, ?, ?, ?)').bind(id, values.name, values.event_date, values.location, user.id);
      await env.DB.batch([save,savePublicityChannel(env.DB,id,channelId)]);
      return redirectTo(`/admin/events/${id}?notice=saved`);
    }
    await services.eventLinksTable(env.DB);
    const posts = await env.DB.prepare(`SELECT p.id, p.content, p.status, p.error, l.template_kind FROM posts p JOIN post_event_links l ON l.post_id = p.id
      WHERE l.event_id = ? AND p.account = 'main' AND (? = 1 OR p.author_id = ?) ORDER BY p.created_at DESC, p.id DESC LIMIT 24`).bind(event.id, roleAllowed(user), user.id).all();
    const channelId = event.publicity_channel || defaultPublicityChannel(env);
    const publicityUrl = channelId ? `https://discord.com/channels/${env.DISCORD_GUILD_ID.trim()}/${channelId}` : '';
    return render(event.name, 'events', eventDetail(event, posts.results, canEdit, publicityUrl));
  }
  if (path === '/admin/templates') {
    if (postRequest) {
      if (!user.manager) throw new AdminError(403, 'テンプレートの編集には担当ロールが必要です。');
      const form = await readForm(request);
      const kind = string(form, 'kind');
      const body = string(form, 'body');
      if (!Object.hasOwn(TEMPLATES, kind) || !body || body.length > 1500) throw new AdminError(400, 'テンプレート本文を確認してください。');
      await templateTable(env.DB);
      await env.DB.prepare('INSERT INTO web_templates (kind, body) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET body = excluded.body').bind(kind, body).run();
      return redirectTo('/admin/templates?notice=saved');
    }
    return render('テンプレート', 'templates', templatesPage(await templates(env.DB), user.manager));
  }
  const requestRoute = /^\/admin\/requests(?:\/(\d{1,22})\/close)?$/.exec(path);
  if (postRequest && requestRoute) {
    if (!user.manager) throw new AdminError(403, '素材募集には広報担当ロールが必要です。');
    if (requestRoute[1]) {
      await requestTables(env.DB);
      await env.DB.prepare('UPDATE material_requests SET closed = 1 WHERE id = ?').bind(requestRoute[1]).run();
    } else {
      const form = await readForm(request);
      const title = string(form, 'title');
      const deadline = jstInput(string(form, 'deadline'));
      const nonce = string(form, 'nonce');
      if (!title || title.length > 500 || !deadline || Date.parse(deadline) <= Date.now() || !numeric(nonce) || nonce.length > 21)
        throw new AdminError(400, '募集内容と未来の締切を指定してください。');
      const eventId = string(form,'event');
      const event = eventId && await findEvent(env.DB,eventId);
      if (eventId && !event) throw new AdminError(400, 'イベントを選び直してください。');
      await announce(env, event ? `【${event.name}】${title}` : title, deadline, nonce, eventId);
    }
    return redirectTo('/admin/materials?notice=' + (requestRoute[1] ? 'closed' : 'requested'));
  }
  if (path === '/admin/materials' && !postRequest) {
    if (!user.manager) throw new AdminError(403, '素材の確認には広報担当ロールが必要です。');
    await materialsTable(env.DB);
    await requestTables(env.DB);
    const { results } = await env.DB.prepare(`SELECT m.*, q.title FROM materials m
      LEFT JOIN material_responses r ON r.material_id = m.id LEFT JOIN material_requests q ON q.id = r.request_id
      WHERE m.account = 'main' AND m.status IN ('new','submitting') ORDER BY m.created_at DESC LIMIT 100`).all();
    const requests = await env.DB.prepare(`SELECT q.*, COUNT(r.material_id) AS total FROM material_requests q
      LEFT JOIN material_responses r ON q.id = r.request_id GROUP BY q.id ORDER BY closed, deadline DESC LIMIT 100`).all();
    const events = await eventOptions(env.DB,services);
    return render('素材の募集・確認', 'materials', materialsPage(results, requests.results, newId(), url.searchParams.has('new'), events));
  }
  const dismissRoute = /^\/admin\/materials\/(\d{1,22})\/dismiss$/.exec(path);
  if (dismissRoute && postRequest) {
    if (!user.manager) throw new AdminError(403, '素材の確認には広報担当ロールが必要です。');
    await materialsTable(env.DB);
    const dismissed = await env.DB.prepare("UPDATE materials SET status = 'dismissed' WHERE id = ? AND account = 'main' AND status = 'new' RETURNING id").bind(dismissRoute[1]).first();
    if (dismissed) await notifyAuthor(env, dismissed.id, '今回は掲載を見送りました。ご協力ありがとうございました。');
    return redirectTo('/admin/materials?notice=dismissed');
  }
  const imageRoute = /^\/admin\/materials\/(\d{1,22})\/image$/.exec(path);
  if (imageRoute && !postRequest) {
    if (!user.manager) throw new AdminError(403, '素材の確認には広報担当ロールが必要です。');
    await materialsTable(env.DB);
    const material = await env.DB.prepare('SELECT * FROM materials WHERE id = ? AND account = \'main\'').bind(imageRoute[1]).first();
    if (!material?.has_image) throw new AdminError(404, '画像が見つかりません。');
    const image = await materialImage(env, services, material);
    return new Response(image.bytes, { headers: { 'content-type': image.extension === 'png' ? 'image/png' : 'image/jpeg', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
  }
  if (path === '/admin/template-text' && !postRequest) {
    const kind = url.searchParams.get('kind');
    if (!Object.hasOwn(TEMPLATES, kind)) throw new AdminError(400, 'テンプレートを選択してください。');
    const eventId = url.searchParams.get('event');
    const event = eventId && await findEvent(env.DB, eventId);
    if (eventId && !event) throw new AdminError(404, '対象イベントを選び直してください。');
    const template = (await templates(env.DB)).find(item => item.kind === kind);
    return Response.json({ content: fillTemplate(template.body, event) }, { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/admin/slots' && !postRequest) {
    const form = url.searchParams;
    return Response.json(await checkWindow(env, services, jstInput(string(form,'start_at')), jstInput(string(form,'end_at'))),
      { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/admin/compose') {
    if (postRequest) return submitCompose(env, services, user, await readForm(request));
    if (url.searchParams.has('previous')) {
      const previous = await loadPrevious(env, services, user, url.searchParams.get('previous'));
      return showCompose(env, services, user, { previous, content: previous.content,
        rule: previous.rule, eventId: previous.event_id ?? '', kind: previous.template_kind ?? '' });
    }
    const materialId = url.searchParams.get('material');
    if (materialId) {
      if (!user.manager || !numeric(materialId)) throw new AdminError(403, '素材の編集には広報担当ロールが必要です。');
      await materialsTable(env.DB);
      const material = await env.DB.prepare('SELECT * FROM materials WHERE id = ? AND account = \'main\'').bind(materialId).first();
      if (!material || material.status !== 'new') throw new AdminError(409, 'この素材は処理済みか、確認が必要です。');
      await requestTables(env.DB);
      const link = await env.DB.prepare(`SELECT q.event_id FROM material_responses r
        JOIN request_events q ON q.request_id=r.request_id WHERE r.material_id=?`).bind(material.id).first();
      return showCompose(env, services, user, { id: material.id, material, content: material.content, eventId: link?.event_id ?? '' });
    }
    const kind = url.searchParams.get('kind');
    const eventId = url.searchParams.get('event');
    return showCompose(env, services, user, { kind: Object.hasOwn(TEMPLATES, kind) ? kind : '', eventId: numeric(eventId) ? eventId : '' });
  }
  if (path === '/admin/length' && postRequest) {
    if (Number(request.headers.get('content-length')) > 10_000) throw new AdminError(413, '本文が長すぎます。');
    const { weightedLength, valid } = twitterText.parseTweet(string(await readForm(request), 'content').slice(0, 1500));
    return Response.json({ weightedLength, valid }, { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/admin/posts' && !postRequest) {
    const status = ['pending', 'queued', 'issue', 'rejected'].includes(url.searchParams.get('status')) ? url.searchParams.get('status') : '';
    const number = Number(url.searchParams.get('offset'));
    const offset = Number.isSafeInteger(number) ? Math.max(0, number) : 0;
    const posts = await latestPosts(env.DB, user, { status, offset });
    return render('投稿状況', 'posts', postsPage(await Promise.all(posts.map(post => withLiveStatus(env, post))), status, offset));
  }
  const postRoute = /^\/admin\/posts\/(\d{1,22})$/.exec(path);
  if (postRoute) {
    const id = postRoute[1];
    const post = await env.DB.prepare(`SELECT ${POSTS} FROM posts WHERE id = ? AND account = 'main' AND (? = 1 OR author_id = ?)`).bind(id, roleAllowed(user), user.id).first();
    if (!post) throw new AdminError(404, '投稿が見つかりません。');
    if (postRequest) {
      if (!user.approver) throw new AdminError(403, '承認担当ロールが必要です。');
      if (post.status !== 'pending') return redirectTo(`${path}?notice=decision`);
      const form = await readForm(request);
      const decision = string(form, 'decision');
      const reason = string(form, 'reason');
      if (!['approve', 'reject'].includes(decision)) throw new AdminError(400, '承認または差し戻しを選んでください。');
      if (decision === 'reject') {
        if (reason.length > 300) throw new AdminError(400, '差し戻しの理由は300文字以内で入力してください。');
        const rejected = await services.webDecision(env, { id, status: 'rejected', reason }, ctx);
        return redirectTo(`${path}?notice=${rejected ? 'rejected' : 'decision'}`);
      }
      const eventId = string(form, 'event');
      if (eventId && post.account === 'main' && !await findEvent(env.DB, eventId)) throw new AdminError(400, '関連イベントを選び直してください。');
      await services.webDecision(env, { id, status: 'processing', eventId }, ctx);
      return redirectTo(`${path}?notice=decision`);
    }
    await services.eventLinksTable(env.DB);
    const link = await env.DB.prepare('SELECT event_id FROM post_event_links WHERE post_id = ?').bind(id).first();
    const eventId = link?.event_id ?? '';
    const showEvents = post.account === 'main' && (eventId || countdownDays(post.content));
    await services.scheduleRulesTable(env.DB);
    await revisionTable(env.DB);
    const revision = await env.DB.prepare('SELECT previous_id, post_id FROM post_revisions WHERE previous_id = ? OR post_id = ?').bind(id,id).all();
    const [live, review, events, scheduleRule] = await Promise.all([
      withLiveStatus(env, post), services.webReview(env, id).catch(() => null),
      showEvents && post.status === 'pending' && user.approver ? eventOptions(env.DB, services, eventId) : [],
      env.DB.prepare('SELECT mode, start_at, end_at, fixed_at, days_before FROM post_schedule_rules WHERE post_id = ?').bind(id).first()
    ]);
    const discordUrl = review ? `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${review.channelId}/${review.message.id}` : null;
    return render('投稿申請', 'posts', postDetail({ revisions: revision.results, post: live, review, user, events, eventId, discordUrl, scheduleRule }));
  }
  throw new AdminError(404, 'ページが見つかりません。');
}

export async function handleAdmin(request, env, services, ctx) {
  const url = new URL(request.url);
  let user;
  try {
    const origin = adminOrigin(env);
    if (!origin || !numeric(env.DISCORD_APPLICATION_ID?.trim()) || !env.DISCORD_CLIENT_SECRET?.trim() ||
        !numeric(env.DISCORD_GUILD_ID?.trim()) || !env.DISCORD_BOT_TOKEN?.trim()) {
      return page({ title: '広報管理', status: 503, main: entrance('広報管理を準備中', 'Discordログインの設定が必要です。', false) });
    }
    if (url.origin !== origin) return redirectTo(origin + '/admin');
    if (!['GET', 'POST'].includes(request.method)) throw new AdminError(405, 'この操作には対応していません。');
    if (request.method === 'POST' && request.headers.get('origin') !== origin) throw new AdminError(403, '画面を開き直して、もう一度操作してください。');
    if (request.method === 'GET' && url.pathname === '/admin/login') return await beginLogin(env);
    if (request.method === 'GET' && url.pathname === '/admin/callback') return await completeLogin(request, env);
    if (request.method === 'POST' && url.pathname === '/admin/logout') return await signOut(request, env);
    user = await signedInMember(request, env, ctx);
    if (!user) return page({ title: '広報管理', status: 401, main: entrance('広報管理', 'イベントの作成・編集画面で広報チャンネルを指定できます。Discordで素材を確認するときは「/広報パネル」から「イベント別の広報」を開いてください。') });
    return await adminPage(request, url, env, services, user, ctx);
  } catch (error) {
    if (!(error instanceof AdminError)) console.error('Web admin failed', error.name);
    const message = error instanceof AdminError ? error.message : '処理を確認できませんでした。少し待ってから投稿状況を確認してください。';
    const retryInApp = error.status === 503 && url.pathname !== '/admin/callback';
    const main = user || retryInApp ? `<section class="surface inset"><h1>操作を完了できませんでした</h1><p>${h(message)}</p>
      <a class="button" href="/admin">広報管理へ戻る</a></section>` : entrance('広報管理', message);
    const result = page({ title: '広報管理', user, status: error instanceof AdminError ? error.status : 500, main });
    if (error.retryAfter) result.headers.set('Retry-After', String(error.retryAfter));
    return result;
  }
}
