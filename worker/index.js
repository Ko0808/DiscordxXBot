import twitterText from 'twitter-text';
import {
  TEMPLATES, button, row, eventForm, eventFields, eventFromMessage, modalFields,
  templateButtons, templateForm, templateText, templateEditForm, templatePreview
} from './event-ui.js';
import { COMPONENTS_V2, adminLink, card, discordAccount, panelHome, panelLauncher, reviewCard } from './discord-ui.js';
import { bufferQuery, channelPosts, countdownDate, countdownDays, displayTime, eventDateFromInput, publicationPlan } from './scheduling.js';
import { selectAvailableSlot } from './slot-planner.js';
import { handleAdmin } from './admin.js';
import { publicity, alertTeam } from './publicity.js';
import { saveMaterial, notifyAuthor } from './materials.js';
import { AdminError, adminOrigin } from './admin-auth.js';

const X_POST_LIMIT = 280;
const MAX_IMAGE_BYTES = 5_000_000;
const IMAGE_LABEL = '投稿申請の添付画像';
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png' };
const DISCORD_ATTACHMENT_ORIGINS = new Set(['https://cdn.discordapp.com', 'https://media.discordapp.net']);
const EVENT_COLUMNS = 'id, name, event_date AS date, location AS place';

async function latestAuthorMessage(interaction, token) {
  let before = interaction.id;
  while (true) {
    const url = new URL(`https://discord.com/api/v10/channels/${interaction.channel_id}/messages`);
    url.searchParams.set('limit', '100');
    url.searchParams.set('before', before);
    const result = await fetch(url, {
      headers: { authorization: `Bot ${token.trim()}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    if (!result.ok) throw new Error(`Discord message history HTTP ${result.status}`);
    const messages = await result.json();
    if (!Array.isArray(messages)) throw new Error('Invalid Discord message history response');
    const message = messages.find(item => item.author?.id === interaction.member.user.id && [0, 19].includes(item.type) && !item.author.bot);
    if (message) return message;
    if (messages.length < 100) return null;
    const next = messages[messages.length - 1]?.id;
    if (!next || next === before) throw new Error('Invalid Discord message history cursor');
    before = next;
  }
}

function discordImageUrl(value) {
  try {
    const url = new URL(value);
    if (DISCORD_ATTACHMENT_ORIGINS.has(url.origin) && /^\/(?:ephemeral-)?attachments\/\d+\/\d+\/[^/]+$/.test(url.pathname)) return url.href;
  } catch { /* Invalid attachment URL. */ }
  return null;
}

function attachmentImageError(image) {
  if (!image) return ['missing_attachment', 'Discordから添付ファイルを取得できませんでした。画像を添付し直してください。'];
  if (!Number.isInteger(image.size) || image.size < 1 || image.size > MAX_IMAGE_BYTES) {
    return ['invalid_size', '画像は空でない5 MB以下のファイルを指定してください。'];
  }
  // Discord can report a nonstandard media type for valid image filenames.
  // The downloaded bytes are checked before material intake and before upload.
  const mimeType = image.content_type?.split(';', 1)[0].trim().toLowerCase();
  const supported = Object.hasOwn(IMAGE_TYPES, mimeType ?? '') || /\.(?:jpe?g|png)$/i.test(image.filename ?? '');
  if (!supported) return ['invalid_media_type', '画像の形式はJPEGかPNGを指定してください。'];
  return null;
}

class ImageTransferError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function downloadImage(url, signal) {
  // Workers supports manual redirects at our compatibility date. The status check rejects them.
  const image = await fetch(url, { redirect: 'manual', signal });
  if (!image.ok) {
    await image.body?.cancel();
    throw new ImageTransferError(`discord_http_${image.status}`, `Discordから添付画像を取得できませんでした（HTTP ${image.status}）。画像を添付し直してください。`);
  }

  // The CDN may omit Content-Length. Enforce the limit on the bytes received.
  const chunks = [];
  let size = 0;
  if (image.body) {
    for await (const chunk of image.body) {
      size += chunk.byteLength;
      if (size > MAX_IMAGE_BYTES) {
        throw new ImageTransferError('discord_image_too_large', '取得した画像が5 MBを超えています。');
      }
      chunks.push(chunk);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return imageFileFromBytes(bytes);
}

function imageFileFromBytes(bytes) {
  const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngHeader.every((byte, index) => bytes[index] === byte)) return { bytes, extension: 'png' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { bytes, extension: 'jpg' };
  throw new ImageTransferError('discord_invalid_image', 'Discordから取得したデータをJPEGまたはPNGとして確認できませんでした。');
}

async function downloadDiscordImage(urls) {
  const signal = AbortSignal.timeout(8000);
  let failure;
  for (const url of urls) {
    try {
      return await downloadImage(url, signal);
    } catch (error) {
      failure = error;
    }
  }
  if (failure instanceof ImageTransferError) throw failure;
  throw new ImageTransferError('discord_download_failed', 'Discordから添付画像を取得できませんでした。画像を添付し直してください。');
}

async function uploadImage({ bytes, extension }, env, timeout = 12000) {
  let uploaded;
  try {
    uploaded = await fetch('https://uploads.buffer.com/uploads', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      headers: {
        authorization: `Bearer ${env.BUFFER_API_KEY.trim()}`,
        'Tus-Resumable': '1.0.0',
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Length': String(bytes.byteLength),
        'Upload-Metadata': `filename ${btoa('image.' + extension)},organizationId ${btoa(env.BUFFER_ORGANIZATION_ID.trim())}`
      },
      body: bytes
    });
  } catch {
    throw new ImageTransferError('buffer_upload_failed', 'Bufferの画像アップロードサービスに接続できませんでした。');
  }
  if (!uploaded.ok) {
    const hints = {
      400: 'Bufferの組織IDを確認してください。',
      401: 'BufferのAPIキーが有効か確認してください。',
      403: 'BufferのAPIキーに assets:write があるか、組織IDが正しいか確認してください。',
      413: 'より小さい画像を指定してください。',
      415: '同じ画像をJPEGかPNGに保存し直してください。',
      422: 'Bufferが画像を読み取れませんでした。画像を保存し直してください。',
      429: '少し時間を置いてから再申請してください。'
    };
    await uploaded.body?.cancel();
    throw new ImageTransferError(`buffer_http_${uploaded.status}`, `Bufferが画像を受け付けませんでした（HTTP ${uploaded.status}）。${hints[uploaded.status] ?? ''}`);
  }
  const asset = await uploaded.json().catch(() => null);
  if (asset?.status !== 'ready' || asset.type !== 'image' || typeof asset.id !== 'string' || !asset.id) {
    throw new ImageTransferError('buffer_asset_not_ready', 'Bufferから画像の登録完了を確認できませんでした。');
  }
  return asset.id;
}
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const ephemeral = content => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
function hex(value) {
  return Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16));
}

async function signatureError(request, raw, configuredKey) {
  const timestamp = request.headers.get('X-Signature-Timestamp');
  const signature = request.headers.get('X-Signature-Ed25519');
  const publicKey = typeof configuredKey === 'string' ? configuredKey.trim() : '';
  if (!timestamp || !signature) return 'missing_signature_headers';
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) {
    return 'invalid_signature_timestamp';
  }
  if (!/^[\da-f]{128}$/i.test(signature)) return 'invalid_signature_format';
  if (!publicKey) return 'missing_public_key';
  if (!/^[\da-f]{64}$/i.test(publicKey)) return 'invalid_public_key_format';

  const timestampBytes = new TextEncoder().encode(timestamp);
  const signed = new Uint8Array(timestampBytes.length + raw.byteLength);
  signed.set(timestampBytes);
  signed.set(new Uint8Array(raw), timestampBytes.length);
  try {
    const key = await crypto.subtle.importKey('raw', hex(publicKey), 'Ed25519', false, ['verify']);
    const valid = await crypto.subtle.verify('Ed25519', key, hex(signature), signed);
    return valid ? null : 'signature_mismatch';
  } catch {
    return 'signature_verification_error';
  }
}
async function bufferPost(post, env, assets, dueAt) {
  const channel = env.BUFFER_MAIN_CHANNEL_ID;
  const input = {
    text: post.content, channelId: channel.trim(), schedulingType: 'automatic', assets,
    ...(dueAt ? { mode: 'customScheduled', dueAt } : { mode: 'addToQueue' })
  };
  const data = await bufferQuery(env, `mutation Create($input: CreatePostInput!) {
    createPost(input: $input) {
      __typename
      ... on PostActionSuccess { post { id dueAt } }
      ... on MutationError { message }
    }
  }`, { input });
  if (data.createPost?.__typename !== 'PostActionSuccess' || !data.createPost.post?.id) {
    throw Error(data.createPost?.message || 'Bufferから不明な応答');
  }
  return data.createPost.post;
}
async function editMessage(interaction, payload) {
  const result = await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/Ko0808/DiscordxXBot, 0.1.0)' }, body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }) });
  if (!result.ok) throw Error(`Discord message update failed: HTTP ${result.status}`);
}
const privateMessage = data => response({ type: 4, data: { ...data, flags: 64, allowed_mentions: { parse: [] } } });
const updateMessage = data => response({ type: 7, data: { ...data, allowed_mentions: { parse: [] } } });
const showModal = data => response({ type: 9, data });
const panelBack = () => row(button('panel:home', 'パネルへ戻る'));
const isApprover = (interaction, env) => Boolean(env.DISCORD_APPROVER_ROLE_ID && interaction.member?.roles?.includes(env.DISCORD_APPROVER_ROLE_ID));
const eventsTable = db => db.prepare("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, name TEXT NOT NULL, event_date TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
const eventLinksTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS post_event_links (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE, event_id TEXT NOT NULL, template_kind TEXT
)`).run();
const bookingSlotsTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS post_booking_slots (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE, account TEXT NOT NULL, due_at TEXT NOT NULL,
  UNIQUE (account, due_at)
)`).run();
const scheduleRulesTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS post_schedule_rules (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL, start_at TEXT, end_at TEXT, fixed_at TEXT, days_before INTEGER
)`).run();

async function installPanel(interaction, env) {
  const result = await fetch(`https://discord.com/api/v10/channels/${interaction.channel_id}/messages`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...panelLauncher(adminOrigin(env)), nonce: interaction.id, enforce_nonce: true })
  });
  if (!result.ok) {
    await editMessage(interaction, { content: `パネルを設置できませんでした（HTTP ${result.status}）。Botにメッセージ送信を許可してください。` });
    return;
  }
  const message = await result.json();
  await editMessage(interaction, {
    content: `[広報パネル](https://discord.com/channels/${interaction.guild_id}/${interaction.channel_id}/${message.id})を設置しました。メッセージのメニューからピン留めできます。`
  });
}

async function showPostStatuses(interaction, env) {
  const all = isApprover(interaction, env);
  const posts = await env.DB.prepare(`SELECT account, status, buffer_id, error, substr(content, 1, 64) AS title
    FROM posts WHERE account = 'main' AND (? = 1 OR author_id = ?) ORDER BY created_at DESC, id DESC LIMIT 8`)
    .bind(all ? 1 : 0, interaction.member.user.id).all();
  const rows = await Promise.all(posts.results.map(async post => {
    let status = ({ pending: post.error ? '要対応' : '承認待ち', processing: '予約処理中', superseded: '修正済み', rejected: '差し戻し', unknown: '要対応' })[post.status] ?? 'Bufferに登録済み';
    if (post.status === 'queued' && post.buffer_id && env.BUFFER_API_KEY?.trim()) {
      try {
        const { post: remote } = await bufferQuery(env, 'query PostStatus($id: PostId!) { post(input: { id: $id }) { status dueAt sentAt } }', { id: post.buffer_id });
        if (remote?.status === 'scheduled') status = remote.dueAt ? `予約済み・${displayTime(remote.dueAt)} JST` : '予約済み';
        if (remote?.status === 'sent') status = remote.sentAt ? `公開済み・${displayTime(remote.sentAt)} JST` : '公開済み';
        if (remote?.status === 'error') status = '要対応・Bufferで公開に失敗';
        if (remote?.status === 'sending') status = '公開処理中';
        if (remote?.status === 'draft' || remote?.status === 'needs_approval') status = '要対応・Bufferで確認';
        if (!remote) status = '要対応・Bufferで見つかりません';
      } catch {
        status = 'Buffer登録済み・最新状況の取得に失敗';
      }
    }
    const title = post.title.replace(/\s+/g, ' ').trim() || '画像のみ';
    return `**${discordAccount(post.account)}｜${status}**\n${title}`;
  }));
  await editMessage(interaction, {
    content: rows.length ? `**${all ? 'チームの投稿状況' : '自分の投稿状況'}**｜直近8件\n\n${rows.join('\n\n')}` : '表示できる投稿はまだありません。',
    embeds: [], components: [row(button('panel:posts', '更新')), panelBack()]
  });
}

async function resolveCountdown(env, post, eventId) {
  const days = post.account === 'main' ? countdownDays(post.content) : null;
  if (!days || days === -1) return { days };
  await eventsTable(env.DB);
  await eventLinksTable(env.DB);
  const link = eventId ? { event_id: eventId } : await env.DB.prepare('SELECT event_id FROM post_event_links WHERE post_id = ?').bind(post.id).first();
  if (link) {
    const event = await env.DB.prepare('SELECT name, event_date AS date FROM events WHERE id = ?').bind(link.event_id).first();
    return { days, ...event };
  }
  const result = await env.DB.prepare('SELECT name, event_date AS date FROM events WHERE instr(?, name) > 0 LIMIT 2').bind(post.content).all();
  const events = result.results ?? [];
  return { days, ...(events.length === 1 ? events[0] : {}) };
}

function schedulePreview(countdown) {
  if (countdown.days === -1) return '要確認｜開催の何日前かを一つにしてください';
  if (!countdown.days) return '公開日時は承認後に自動決定';
  if (!countdown.date) return '要確認｜対象イベントを選ぶ';
  return `${countdown.name}の${countdown.days}日前・${countdownDate(countdown).slice(0, 10)}（日本時間）`;
}

function eventCard(event, title, canDelete = false, progress = {}) {
  const fields = eventFields(event);
  fields.push({
    name: '投稿計画',
    value: Object.entries(TEMPLATES).map(([kind, template]) => `${template.title}｜${progress[kind] ?? '原稿待ち'}`).join('\n')
  });
  return {
    content: '',
    embeds: [{ title, fields, color: 0x5865f2, footer: { text: `ID ${event.id}` } }],
    components: [row(...Object.entries(TEMPLATES).map(([kind, template]) => button(`event:template:${kind}:${event.id}`, template.title))), row(
      button('event:page:1', 'イベント一覧'),
      ...(canDelete ? [button(`event:confirm-delete:${event.id}`, '削除', 4)] : [])
    ), panelBack()]
  };
}

async function showEventList(interaction, env, page) {
  const result = await env.DB.prepare(`SELECT ${EVENT_COLUMNS} FROM events ORDER BY event_date DESC, created_at DESC, id DESC LIMIT 9 OFFSET ?`).bind((page - 1) * 8).all();
  const events = result.results ?? [];
  const components = [];
  if (events.length) {
    components.push(row({
      type: 3, custom_id: 'event:select', placeholder: 'イベントを選ぶ',
      options: events.slice(0, 8).map(event => ({
        label: event.name.slice(0, 100), value: event.id,
        description: [event.date, event.place].filter(Boolean).join(' ・ ').slice(0, 100)
      }))
    }));
  }
  components.push(row(
    { ...button(`event:page:${page - 1}`, '前へ'), disabled: page === 1 },
    { ...button(`event:page:${page + 1}`, '次へ'), disabled: events.length < 9 || page === 10000 },
    button('event:new', 'イベントを登録', 1)
  ));
  components.push(panelBack());
  await editMessage(interaction, {
    content: events.length ? `**イベント一覧**｜${page}ページ\nイベントを選ぶと、登録内容の確認や投稿の作成ができます。` : 'このページにイベントはありません。',
    embeds: [], components
  });
}

async function handleEventCommand(interaction, env) {
  try {
    await eventsTable(env.DB);
    const action = interaction.data.custom_id;
    const author = interaction.member.user.id;
    const approver = Boolean(env.DISCORD_APPROVER_ROLE_ID && interaction.member.roles?.includes(env.DISCORD_APPROVER_ROLE_ID));
    if (interaction.data.name === 'イベント一覧' || action === 'panel:events' || action?.startsWith('event:page:')) {
      const page = action?.startsWith('event:page:') ? Number(action.split(':')[2]) : interaction.data.options?.find(option => option.name === 'ページ')?.value ?? 1;
      if (!Number.isInteger(page) || page < 1 || page > 10000) {
        await editMessage(interaction, { content: 'ページ番号を確認してください。' });
        return;
      }
      await showEventList(interaction, env, page);
      return;
    }
    if (action === 'event:select') {
      const event = await env.DB.prepare(`SELECT ${EVENT_COLUMNS}, created_by FROM events WHERE id = ?`).bind(interaction.data.values?.[0] ?? '').first();
      const progress = {};
      if (event) {
        await eventLinksTable(env.DB);
        const { results } = await env.DB.prepare(`SELECT link.template_kind AS kind, p.status FROM post_event_links link JOIN posts p ON p.id = link.post_id
          WHERE link.event_id = ? AND link.template_kind IS NOT NULL ORDER BY p.created_at ASC, p.id ASC`).bind(event.id).all();
        for (const item of results) {
          progress[item.kind] = ({ pending: '承認待ち', processing: '予約処理中', queued: 'Buffer登録済み', rejected: '差し戻し・終了', unknown: '要対応' })[item.status];
        }
      }
      await editMessage(interaction, event ? eventCard(event, 'イベント詳細', approver || event.created_by === author, progress) : {
        content: 'イベントが見つかりませんでした。', embeds: [], components: [row(button('event:page:1', 'イベント一覧'))]
      });
      return;
    }
    const options = Object.fromEntries((interaction.data.options ?? []).map(option => [option.name, option.value]));
    if (interaction.data.name === 'イベント削除' || action?.startsWith('event:delete:')) {
      const id = action?.split(':')[2] ?? options.id?.trim() ?? '';
      const deleted = await env.DB.prepare('DELETE FROM events WHERE id = ? AND (created_by = ? OR ? = 1) RETURNING name').bind(id, author, approver ? 1 : 0).first();
      await editMessage(interaction, {
        content: deleted ? `「${deleted.name}」を削除しました。` : 'イベントが見つからないか、削除する権限がありません。',
        embeds: [], components: [row(button('event:page:1', 'イベント一覧'))]
      });
      return;
    }
    const fields = action === 'event:save' ? eventFromMessage(interaction.message) : modalFields(interaction.data.components);
    const name = (fields.name ?? options.イベント名 ?? '').trim();
    const date = (fields.date ?? options.開催日 ?? '').trim();
    const place = (fields.place ?? options.場所 ?? '').trim();
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (!name || name.length > 100 || place.length > 100 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      await editMessage(interaction, {
        content: 'イベント名と開催日を確認してください。開催日は YYYY-MM-DD の形式で入力します。',
        embeds: [{ fields: eventFields({ name: name.slice(0, 100), date: date.slice(0, 10), place: place.slice(0, 100) }) }],
        components: [row(button('event:retry', '入力を修正', 1))]
      });
      return;
    }
    const id = action === 'event:save' ? interaction.message.id : interaction.id;
    await env.DB.prepare('INSERT INTO events (id, name, event_date, location, created_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(id, name, date, place, author).run();
    await editMessage(interaction, eventCard({ id, name, date, place }, 'イベントを登録しました', true));
  } catch (error) {
    console.error('Event command failed', interaction.id, error.message);
    await editMessage(interaction, { content: 'イベントの処理に失敗しました。時間をおいてもう一度お試しください。' });
  }
}
async function submitLatestMessage(interaction, env) {
  try {
    const message = await latestAuthorMessage(interaction, env.DISCORD_BOT_TOKEN);
    if (!message) {
      await editMessage(interaction, { content: 'このチャンネルにあなたの投稿が見つかりませんでした。' });
      return;
    }
    const attachments = message.attachments ?? [];
    if (attachments.length > 1) {
      await editMessage(interaction, { content: '画像は1枚まで申請できます。画像を1枚にして投稿し直してください。' });
      return;
    }
    const content = message.content?.trim() ?? '';
    if (!content && !attachments.length) {
      await editMessage(interaction, { content: '投稿の本文を取得できませんでした。本文とBotのメッセージ内容の権限を確認してください。' });
      return;
    }
    const { weightedLength, valid } = content ? twitterText.parseTweet(content) : { weightedLength: 0, valid: true };
    if (weightedLength > X_POST_LIMIT) {
      await editMessage(interaction, { content: `Xの文字数上限を ${weightedLength - X_POST_LIMIT} 文字超えています（${weightedLength} / ${X_POST_LIMIT}）。` });
      return;
    }
    if (!valid) {
      await editMessage(interaction, { content: 'Xで使用できない文字が含まれています。' });
      return;
    }
    let imageUrl;
    if (attachments.length) {
      const issue = attachmentImageError(attachments[0]);
      if (issue) {
        await editMessage(interaction, { content: issue[1] });
        return;
      }
      imageUrl = discordImageUrl(attachments[0].url) ?? discordImageUrl(attachments[0].proxy_url);
      if (!imageUrl || !env.BUFFER_ORGANIZATION_ID) {
        await editMessage(interaction, { content: '画像またはBufferの画像投稿設定を確認してください。' });
        return;
      }
    }
    const result = await sendForApproval(env, { id: interaction.id, author: interaction.member.user.id, content, imageUrl });
    if (!result.duplicate) await editMessage(interaction, { content: result.error ?? 'あなたの最新の投稿を承認チャンネルに申請しました。' });
  } catch (error) {
    console.error('Latest message submission failed', interaction.id, error.message);
    await editMessage(interaction, { content: '申請処理の結果を確認できません。承認チャンネルを確認してください。' });
  }
}

async function submitMention(interaction, env, { sourceId, author }) {
  const finish = content => editMessage(interaction, { content });
  try {
    const source = await fetch(`https://discord.com/api/v10/channels/${interaction.channel_id}/messages/${sourceId}`, {
      headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` },
      redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
    if (!source.ok) return finish(source.status === 404
      ? '元の投稿が見つかりません。本文と画像をメンション付きで送り直してください。'
      : '元の投稿を取得できませんでした。少し待ってから、もう一度「素材を送る」を押してください。');
    const message = await source.json();
    const botId = interaction.message.author.id;
    const mention = new RegExp(`<@!?${botId}>`, 'g');
    if (message.author?.id !== author || !message.content?.match(mention)) {
      return finish('元の投稿とBotへのメンションを確認してください。');
    }
    const content = message.content.replace(mention, '').trim();
    const attachments = message.attachments ?? [];
    if (attachments.length > 1) return finish('画像は1枚までです。元の投稿を編集して、もう一度「素材を送る」を押してください。');
    if (!content && !attachments.length) return finish('本文または画像を元の投稿に追加してください。');
    if (attachments.length) {
      const image = attachments[0];
      if (!/^\d{1,22}$/.test(image.id ?? '')) return finish('画像の識別情報を確認できません。画像を送り直してください。');
      const issue = attachmentImageError(image);
      if (issue) return finish(issue[1]);
      const urls = [...new Set([discordImageUrl(image.url), discordImageUrl(image.proxy_url)].filter(Boolean))];
      try {
        await downloadDiscordImage(urls);
      } catch (error) {
        return finish(error.message);
      }
    }
    const saved = await saveMaterial(env.DB, { id: sourceId, replyTo: message.message_reference?.message_id, author, channel: interaction.channel_id, content, attachmentId: attachments[0]?.id });
    if (saved?.closed) return finish("この募集は締め切りました。自主提出は返信せず新しいメンションで送ってください。");
    if (!saved) return finish('この素材はすでに受付済みです。');
    if (message.message_reference?.message_id) {
      await alertTeam(env,sourceId).catch(error => console.warn('Material alert failed',error.name));
    }
    await finish('素材を受け付けました。広報担当者が内容を確認します。');
    await fetch(`https://discord.com/api/v10/channels/${interaction.channel_id}/messages/${interaction.message.id}`, {
      method: 'PATCH', redirect: 'manual', signal: AbortSignal.timeout(3000),
      headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(card('素材を受付済み', '広報担当者の確認を待っています。'))
    }).catch(() => {});
  } catch (error) {
    console.error('Mention submission failed', sourceId, error.message);
    await finish('申請の結果を確認できません。承認チャンネルで状況を確認してください。');
  }
}

async function sendForApproval(env, { id, author, content, imageUrl, imageFile, preview = false, v2 = false, eventId, kind, scheduleRule, previous }) {
  const account = 'main';
  const countdown = v2 ? await resolveCountdown(env, { id, account, content }, eventId) : null;
  const db = env.DB;
  if (eventId) await eventLinksTable(db);
  if (scheduleRule) await scheduleRulesTable(db);
  // Each dependent insert runs only when its predecessor inserted a row.
  const statements = [previous
    ? db.prepare(`INSERT INTO posts (id, account, content, status, author_id)
        SELECT ?, ?, ?, 'pending', ? FROM posts WHERE id = ? AND account = 'main' AND status = ? AND buffer_id IS NULL
        AND (status = 'rejected' OR (status = 'pending' AND error IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM post_revisions WHERE previous_id = posts.id)
        ON CONFLICT(id) DO NOTHING RETURNING id`).bind(id, account, content, author, previous.id, previous.status)
    : db.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id')
      .bind(id, account, content, 'pending', author)];
  if (eventId) statements.push(db.prepare('INSERT INTO post_event_links (post_id, event_id, template_kind) SELECT ?, ?, ? WHERE changes() = 1').bind(id, eventId, kind));
  if (scheduleRule) statements.push(db.prepare(`INSERT INTO post_schedule_rules (post_id, mode, start_at, end_at, fixed_at, days_before)
    SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`).bind(id, scheduleRule.mode, scheduleRule.startAt, scheduleRule.endAt, scheduleRule.fixedAt, scheduleRule.daysBefore));
  if (previous) statements.push(
    db.prepare('INSERT INTO post_revisions SELECT ?, ?, ?, ? WHERE changes() = 1').bind(previous.id, id, previous.root_id, previous.status),
    db.prepare("UPDATE posts SET status = 'superseded' WHERE id = ? AND changes() = 1").bind(previous.id)
  );
  const saved = statements.length === 1 ? await statements[0].first() : (await db.batch(statements))[0].results[0];
  if (!saved && previous) throw new AdminError(409, '申請の状態が変わりました。投稿状況を確認してください。');
  if (!saved) return { duplicate: true };

  const filename = imageFile && `post.${imageFile.extension}`;
  const embedUrl = filename ? `attachment://${filename}` : imageUrl;
  const payload = v2 ? {
    ...reviewCard({
      id, author, account, content, image: embedUrl, schedule: !scheduleRule ? schedulePreview(countdown) : scheduleRule.mode === 'auto' ? `自動配置｜${displayTime(scheduleRule.startAt)}〜${displayTime(scheduleRule.endAt)} JST` : scheduleRule.mode === 'fixed' ? `日時指定｜${displayTime(scheduleRule.fixedAt)} JST` : `イベント開催${scheduleRule.daysBefore}日前・18時 JST`,
      needsEvent: !scheduleRule && countdown.days > 0 && !countdown.date
    }),
    nonce: id, enforce_nonce: true, allowed_mentions: { parse: [] }
  } : {
    content: `📝 投稿申請｜メイン\n申請者: <@${author}>\n\n${content}`,
    allowed_mentions: { parse: [] },
    embeds: embedUrl ? [{ title: IMAGE_LABEL, image: { url: embedUrl } }] : [],
    components: [row(
      button(`approve:${id}${embedUrl ? ':image' : ''}`, '承認して予約', 3),
      button(`reject:${id}`, '差し戻し', 4)
    )],
    nonce: id, enforce_nonce: true
  };
  const headers = { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` };
  let body;
  if (imageFile) {
    payload.attachments = [{ id: 0, filename }];
    body = new FormData();
    body.set('payload_json', JSON.stringify(payload));
    body.set('files[0]', new Blob([imageFile.bytes], { type: imageFile.extension === 'png' ? 'image/png' : 'image/jpeg' }), filename);
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  const approval = await fetch(`https://discord.com/api/v10/channels/${env.DISCORD_APPROVAL_CHANNEL_ID.trim()}/messages`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000), headers, body
  });
  if (approval.ok) {
    const message = await approval.json();
    if (/^\d+$/.test(message?.id ?? '')) {
      await approvalCardsTable(env.DB);
      await env.DB.prepare('INSERT INTO post_discord_cards (post_id, channel_id, message_id) VALUES (?, ?, ?) ON CONFLICT(post_id) DO NOTHING')
        .bind(id, env.DISCORD_APPROVAL_CHANNEL_ID.trim(), message.id).run();
    }
    if (previous?.status === 'pending' && previous.review) {
      await editDecisionMessage(previous.review, '修正して再申請しました', previous.content, [], previous.review.edit)
        .catch(error => console.warn('Previous card update failed', previous.id, error.name));
    }
    return {};
  }
  // A server error can arrive after Discord accepted the request.
  if (approval.status >= 500) throw new Error(`Discord approval HTTP ${approval.status}`);
  if (preview) {
    const remove = db.prepare("DELETE FROM posts WHERE id = ? AND account = 'main' AND status = 'pending'").bind(id);
    if (previous) await db.batch([remove, db.prepare("UPDATE posts SET status = ? WHERE id = ? AND status = 'superseded' AND changes() = 1").bind(previous.status, previous.id)]);
    else await remove.run();
  } else {
    await env.DB.prepare("UPDATE posts SET status = 'rejected', error = ? WHERE id = ? AND account = 'main' AND status = 'pending'").bind(`discord_approval_http_${approval.status}`, id).run();
  }
  return { error: `承認チャンネルに送れませんでした（HTTP ${approval.status}）。Botの権限とチャンネル設定を確認してください。` };
}

async function sendTemplate(interaction, env, content, imageUrls, { id, kind, eventId }) {
  let imageFile;
  if (imageUrls.length) {
    try {
      imageFile = await downloadDiscordImage(imageUrls);
    } catch {
      await editMessage(interaction, { content: '画像を取得できませんでした。「本文・画像を編集」から画像を添付し直してください。' });
      return;
    }
  }
  try {
    const result = await sendForApproval(env, {
      id: id ?? interaction.message.id, author: interaction.member.user.id, account: 'main', content, imageFile,
      preview: true, v2: Boolean(env.DISCORD_INTAKE_CHANNEL_ID), kind, eventId
    });
    if (result.duplicate) return;
    if (result.error) {
      await editMessage(interaction, { content: result.error });
      return;
    }
    await editMessage(interaction, { content: 'メインアカウントの投稿を承認チャンネルに送りました。', components: [panelBack()] });
  } catch (error) {
    console.error('Template submission failed', interaction.id, error.message);
    await editMessage(interaction, { content: '送信結果を確認できません。承認チャンネルを確認してください。', components: [] });
  }
}

function handleTemplatePreview(interaction, env, ctx) {
  const [, operation, id, kind, eventId] = interaction.data.custom_id.split(':');
  const context = id ? `:${id}${kind && eventId ? `:${kind}:${eventId}` : ''}` : '';
  const preview = interaction.message?.embeds?.find(embed => embed.title === '投稿プレビュー｜メイン');
  const content = preview?.description;
  if (!content) return response(ephemeral('プレビューを開き直してください。'));
  const image = interaction.message.embeds.find(embed => embed.title === '添付画像')?.image;
  const urls = [...new Set([discordImageUrl(image?.url), discordImageUrl(image?.proxy_url)].filter(Boolean))];
  if (operation === 'edit') return showModal(templateEditForm(content, Boolean(image), context));
  if (operation === 'cancel') return updateMessage(panelHome(adminOrigin(env)));
  if (operation === 'remove-image') return updateMessage(templatePreview(content, twitterText.parseTweet(content), undefined, '', context));
  if (operation === 'edit-submit') {
    const fields = modalFields(interaction.data.components);
    if (!fields.body || fields.body.length > 1500) return response(ephemeral('投稿本文を確認してください。'));
    const attachment = interaction.data.resolved?.attachments?.[fields.image];
    const issue = fields.image ? attachmentImageError(attachment) : null;
    const imageUrl = fields.image && !issue ? discordImageUrl(attachment.url) ?? discordImageUrl(attachment.proxy_url) : urls[0];
    const notice = issue?.[1] ?? (fields.image && !imageUrl ? '添付画像のリンクを取得できませんでした。' : '');
    return updateMessage(templatePreview(fields.body, twitterText.parseTweet(fields.body), imageUrl, notice, context));
  }
  if (!twitterText.parseTweet(content).valid) return response(ephemeral('「本文・画像を編集」から投稿条件を満たすように修正してください。'));
  if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return response(ephemeral('Botまたは承認チャンネルの設定が不足しています。'));
  if (image && (!urls.length || !env.BUFFER_ORGANIZATION_ID?.trim())) return response(ephemeral('画像またはBufferの画像投稿設定を確認してください。'));
  ctx.waitUntil(sendTemplate(interaction, env, content, urls, { id, kind, eventId }).catch(error => console.error('Template response failed', interaction.id, error.message)));
  return response({ type: 6 });
}
async function handleDecision(interaction, env, id, status, imageUrls, reason, edit = payload => editMessage(interaction, payload)) {
  if (status === 'rejected') {
    const content = await rejectPendingPost(env, id, reason);
    if (content !== undefined) await showRejection(interaction, content, reason, edit);
    return;
  }
  const changed = await env.DB.prepare("UPDATE posts SET status = ? WHERE id = ? AND account = 'main' AND status = 'pending' RETURNING id, account, content").bind(status, id).first();
  if (!changed) return;
  await processApproval(interaction, changed, env, imageUrls, edit);
}

async function rejectPendingPost(env, id, reason) {
  const post = await env.DB.prepare(`UPDATE posts SET status = 'rejected', error = ?
    WHERE id = ? AND account = 'main' AND status = 'pending' AND buffer_id IS NULL RETURNING content`)
    .bind(reason ? `review:${reason}` : null, id).first();
  if (post) await notifyAuthor(env, id, '投稿案が差し戻されました。広報で再検討します。');
  return post?.content;
}

function showRejection(interaction, content, reason, edit) {
  return editDecisionMessage(interaction, '差し戻しました', [reason && `理由：${reason}`, content].filter(Boolean).join('\n\n'), [], edit);
}
function approvalAttachmentUrls(message) {
  const preview = message?.embeds?.find(embed => embed.title === IMAGE_LABEL && embed.type === 'rich')?.image;
  const gallery = message?.components?.flatMap(top => top.components ?? []).find(item => item.type === 12)?.items?.[0]?.media;
  const attachment = message?.attachments?.find(file => ['post.png', 'post.jpg'].includes(file.filename));
  return [...new Set([
    discordImageUrl(attachment?.url), discordImageUrl(attachment?.proxy_url),
    discordImageUrl(gallery?.url), discordImageUrl(gallery?.proxy_url),
    discordImageUrl(preview?.url), discordImageUrl(preview?.proxy_url)
  ].filter(Boolean))];
}

async function handleEventChoice(interaction, env, id, operation) {
  const post = await env.DB.prepare("SELECT id, author_id, account, content FROM posts WHERE id = ? AND account = 'main' AND status = 'pending'").bind(id).first();
  if (!post) return;
  await eventsTable(env.DB);
  let choices;
  if (operation === 'event') {
    const eventId = interaction.data.values?.[0] ?? '';
    const event = await env.DB.prepare('SELECT id FROM events WHERE id = ?').bind(eventId).first();
    if (event) {
      await eventLinksTable(env.DB);
      await env.DB.prepare(`INSERT INTO post_event_links (post_id, event_id)
        SELECT id, ? FROM posts WHERE id = ? AND account = 'main' AND status = 'pending'
        ON CONFLICT(post_id) DO UPDATE SET event_id = excluded.event_id`).bind(eventId, id).run();
    }
  } else {
    const result = await env.DB.prepare('SELECT id, name, event_date AS date FROM events ORDER BY event_date DESC, id DESC LIMIT 25').all();
    choices = result.results.map(event => ({ label: event.name.slice(0, 100), value: event.id, description: event.date }));
  }
  const countdown = await resolveCountdown(env, post);
  const schedule = choices?.length === 0 ? '要確認｜広報パネルでイベントを登録してください' : schedulePreview(countdown);
  await editMessage(interaction, {
    ...(interaction.message.flags & COMPONENTS_V2 ? {} : { content: null, embeds: [] }),
    ...reviewCard({
      id, account: post.account, author: post.author_id, content: post.content, image: approvalAttachmentUrls(interaction.message)[0],
      schedule, needsEvent: countdown.days > 0 && !countdown.date, choices
    })
  });
}
function editDecisionMessage(interaction, heading, content, controls = [], edit = payload => editMessage(interaction, payload)) {
  if (interaction.message?.flags & COMPONENTS_V2) return edit(card(heading, content, { controls }));
  return edit({ content: `${heading}\n\n${content}`, components: controls });
}
async function availableSlot(env, earliest, latest) {
  const channel = env.BUFFER_MAIN_CHANNEL_ID;
  if (!env.BUFFER_ORGANIZATION_ID?.trim() || !channel?.trim()) throw new Error('Missing Buffer configuration');
  await bookingSlotsTable(env.DB);
  const [remote, local] = await Promise.all([
    channelPosts(env, channel.trim(), false, AbortSignal.timeout(5500)),
    env.DB.prepare('SELECT due_at FROM post_booking_slots WHERE account = ? AND due_at >= ?')
      .bind('main', new Date(Date.now() - 3600000).toISOString()).all()
  ]);
  return selectAvailableSlot({ now: Date.now(), earliest, latest,
    occupied: [...remote.map(item => item.dueAt), ...local.results.map(item => item.due_at)] });
}

async function processApproval(interaction, post, env, imageUrls, edit) {
  const channel = env.BUFFER_MAIN_CHANNEL_ID;
  if (!env.BUFFER_API_KEY?.trim() || !channel?.trim()) {
    await env.DB.prepare("UPDATE posts SET status = 'pending' WHERE id = ? AND status = 'processing'").bind(post.id).run();
    const detail = `メインのBuffer設定が不足しています。設定後、もう一度承認してください。`;
    if (interaction.message?.flags & COMPONENTS_V2) {
      const review = interaction.message.components?.[0];
      await edit({
        flags: COMPONENTS_V2,
        components: [{ ...review, components: [{ type: 10, content: detail }, ...review.components] }]
      });
    } else {
      await edit({ content: `⚠️ ${detail}\n\n${post.content}` });
    }
    return;
  }
  let countdown;
  let plan;
  try {
    countdown = await resolveCountdown(env, post);
    await scheduleRulesTable(env.DB);
    const rule = await env.DB.prepare('SELECT mode, start_at, end_at, fixed_at, days_before FROM post_schedule_rules WHERE post_id = ?').bind(post.id).first();
    if (!rule) plan = await publicationPlan(post, env, countdown);
    else if (rule.mode === 'fixed') plan = Date.parse(rule.fixed_at) > Date.now() ? { dueAt: rule.fixed_at, reason: '日時指定' } : { issue: '指定日時が過ぎています。' };
    else if (rule.mode === 'countdown') {
      await eventLinksTable(env.DB);
      const event = await env.DB.prepare('SELECT e.event_date AS date FROM events e JOIN post_event_links l ON l.event_id = e.id WHERE l.post_id = ?').bind(post.id).first();
      if (!event?.date) plan = { issue: '対象イベントを確認してください。' };
      else {
        const dueAt = countdownDate({ date: event.date, days: rule.days_before });
        plan = Date.parse(dueAt) > Date.now() ? { dueAt, reason: '開催日から逆算・18時' } : { issue: '逆算した日時が過ぎています。' };
      }
    } else if (rule.mode === 'auto') {
      const dueAt = await availableSlot(env, rule.start_at, rule.end_at);
      plan = dueAt ? { dueAt, reason: '既存投稿との間隔を確保' } : { issue: '投稿期限までに空き枠がありません。' };
    } else plan = { issue: '予約方法を確認してください。' };
  } catch (error) {
    await env.DB.prepare("UPDATE posts SET status = 'pending', error = ? WHERE id = ? AND status = 'processing'").bind('予約日時を確認できません。Bufferの予定と設定を確認して再試行してください。', post.id).run();
    console.error('Schedule preparation failed', post.id, error.name);
    await edit(interaction.message?.flags & COMPONENTS_V2
      ? { flags: COMPONENTS_V2, components: [{ type: 10, content: '予約日時の計算に失敗しました。もう一度承認してください。' }, ...interaction.message.components] }
      : { content: `予約日時の計算に失敗しました。もう一度承認してください。\n\n${post.content}` });
    return;
  }
  if (plan.issue) {
    await env.DB.prepare("UPDATE posts SET status = 'pending', error = ? WHERE id = ? AND status = 'processing'").bind(plan.issue, post.id).run();
    const controls = countdown.days > 0 && !countdown.date ? [row(
      button(`schedule:pick:${post.id}`, 'イベントを選ぶ', 1),
      button(`reject:${post.id}`, '差し戻す', 4)
    )] : [row(button(`approve:${post.id}${imageUrls.length ? ':image' : ''}`, 'もう一度予約する', 1), button(`reject:${post.id}`, '差し戻す', 4))];
    await editDecisionMessage(interaction, `公開日時の確認が必要です。\n${plan.issue}`, post.content, controls, edit);
    return;
  }
  const assets = [];
  if (imageUrls.length) {
    try {
      const image = await downloadDiscordImage(imageUrls);
      const budget = env.GEMINI_MODEL?.trim() && env.GEMINI_API_KEY?.trim() ? 9500 : undefined;
      assets.push({ image: { id: await uploadImage(image, env, budget) } });
    } catch (error) {
      const code = error instanceof ImageTransferError ? error.code : 'image_transfer_failed';
      const detail = error instanceof ImageTransferError ? error.message : '画像の処理中にエラーが発生しました。';
      console.warn('Image transfer failed', post.id, code);
      await env.DB.prepare("UPDATE posts SET status = 'rejected', error = ? WHERE id = ?").bind(code, post.id).run();
      await editDecisionMessage(interaction, `⚠️ 予約していません。${detail}`, post.content, [], edit);
      return;
    }
  }
  let scheduled;
  if (plan.dueAt) {
    await bookingSlotsTable(env.DB);
    const slot = Date.parse(plan.dueAt) > Date.now() && await env.DB.prepare(`INSERT INTO post_booking_slots (post_id, account, due_at)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING post_id`).bind(post.id, post.account, plan.dueAt).first();
    if (!slot) {
      const issue = '予定時刻が過ぎたか、同じ枠を別の投稿が使用しています。';
      await env.DB.prepare("UPDATE posts SET status = 'pending', error = ? WHERE id = ? AND status = 'processing'").bind(issue, post.id).run();
      await editDecisionMessage(interaction, '公開日時の確認が必要です。', `${issue}\n\n${post.content}`, [row(
        ...(countdown.days ? [] : [button(`approve:${post.id}${imageUrls.length ? ':image' : ''}`, '予約枠を選び直す', 1)]),
        button(`reject:${post.id}`, '差し戻す', 4)
      )], edit);
      return;
    }
  }
  try {
    scheduled = await bufferPost(post, env, assets, plan.dueAt);
    await env.DB.prepare("UPDATE posts SET status = 'queued', buffer_id = ?, error = NULL WHERE id = ?").bind(scheduled.id, post.id).run();
  } catch (error) {
    await env.DB.prepare("UPDATE posts SET status = 'unknown', error = ? WHERE id = ?").bind(String(error.message).slice(0, 500), post.id).run();
    await editDecisionMessage(interaction, '⚠️ Bufferへの登録結果を確認できません。Buffer側を確認してください。', post.content, [], edit);
    return;
  }
  await notifyAuthor(env, post.id, '採用し、投稿予約に登録しました。');
  const dueAt = scheduled.dueAt ?? plan.dueAt;
  const detail = dueAt && Number.isFinite(Date.parse(dueAt)) ? `${displayTime(dueAt)} JST（${plan.reason}）\n\n${post.content}` : post.content;
  await editDecisionMessage(interaction, `✅ Bufferのキューに登録しました（${discordAccount(post.account)}）。`, detail, [], edit);
}
const approvalCardsTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS post_discord_cards (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE, channel_id TEXT NOT NULL, message_id TEXT NOT NULL
)`).run();

async function webReview(env, id) {
  if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return null;
  await approvalCardsTable(env.DB);
  const reference = await env.DB.prepare('SELECT channel_id, message_id FROM post_discord_cards WHERE post_id = ?').bind(id).first();
  const headers = { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` };
  const options = { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) };
  const channelId = reference?.channel_id ?? env.DISCORD_APPROVAL_CHANNEL_ID.trim();
  const base = `https://discord.com/api/v10/channels/${channelId}/messages`;
  const hasControl = components => (components ?? []).some(item => item.custom_id?.split(':')[1] === id ||
    item.custom_id === `schedule:pick:${id}` || item.custom_id === `schedule:event:${id}` || hasControl(item.components));
  const messages = await fetch(reference ? `${base}/${reference.message_id}` : `${base}?limit=100`, options);
  if (messages.status === 404) return null;
  if (!messages.ok) throw new AdminError(503, 'Discordの承認カードを取得できませんでした。');
  const payload = await messages.json();
  const message = reference ? payload : payload.find(item => item.author?.id === env.DISCORD_APPLICATION_ID?.trim() && hasControl(item.components));
  if (!message) return null;
  return {
    message, channelId, imageUrls: approvalAttachmentUrls(message),
    edit: async data => {
      const result = await fetch(`${base}/${message.id}`, {
        method: 'PATCH', redirect: 'manual', signal: AbortSignal.timeout(4000),
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ ...data, allowed_mentions: { parse: [] } })
      });
      if (!result.ok) throw new AdminError(502, '処理結果は投稿状況に反映されました。Discordの承認カードを更新できませんでした。');
    }
  };
}

async function webDecision(env, { id, status, reason, eventId }, ctx) {
  if (status === 'rejected') {
    const content = await rejectPendingPost(env, id, reason);
    if (content === undefined) return false;
    const sync = webReview(env, id).then(review => {
      if (review) return showRejection(review, content, reason, review.edit);
    }).catch(error => console.warn('Discord rejection card sync failed', id, error.name));
    if (ctx?.waitUntil) ctx.waitUntil(sync);
    else await sync;
    return true;
  }
  const review = await webReview(env, id);
  if (!review) throw new AdminError(409, '承認カードが見つかりません。投稿状況と承認チャンネルを確認してください。');
  if (eventId) {
    await eventLinksTable(env.DB);
    await env.DB.prepare(`INSERT INTO post_event_links (post_id, event_id)
      SELECT id, ? FROM posts WHERE id = ? AND account = 'main' AND status = 'pending'
      ON CONFLICT(post_id) DO UPDATE SET event_id = excluded.event_id`).bind(eventId, id).run();
  }
  const hasImage = review.message.attachments?.length || review.message.embeds?.some(embed => embed.title === IMAGE_LABEL) ||
    review.message.components?.some(item => item.components?.some(child => child.type === 12));
  if (hasImage && (!review.imageUrls.length || !env.BUFFER_ORGANIZATION_ID?.trim())) {
    throw new AdminError(409, '添付画像を取得できません。画像とBufferの設定を確認してください。');
  }
  await handleDecision(review, env, id, status, review.imageUrls, reason, review.edit);
}

export default { async fetch(request, env, ctx) {
  const path = new URL(request.url).pathname;
  if (path === '/admin' || path.startsWith('/admin/')) {
    return handleAdmin(request, env, { availableSlot, scheduleRulesTable, sendForApproval, webReview, webDecision, eventsTable, eventLinksTable, imageFileFromBytes, downloadDiscordImage, discordImageUrl }, ctx);
  }
  if (request.method !== 'POST' || path !== '/interactions') return new Response('Not found', { status: 404 });
  const raw = await request.arrayBuffer();
  const verificationError = await signatureError(request, raw, env.DISCORD_PUBLIC_KEY);
  if (verificationError) {
    console.warn('Discord signature rejected', verificationError);
    return new Response('Invalid signature', { status: 401 });
  }
  let i; try { i = JSON.parse(new TextDecoder().decode(raw)); } catch { return response({ error: 'Invalid JSON' }, 400); }
  if (i.type === 1) return response({ type: 1 });
  if (!env.DISCORD_GUILD_ID || i.guild_id !== env.DISCORD_GUILD_ID) return response(ephemeral('このサーバーでは利用できません。'));
  const action = i.data?.custom_id ?? '';
  if ([3,5].includes(i.type) && action.startsWith('pr:')) {
    return response(await publicity(i,env,ctx,{ eventsTable, editMessage, availableSlot, discordImageUrl,
      attachmentImageError, downloadDiscordImage, sendForApproval }));
  }
  const webOrigin = adminOrigin(env);
  if (webOrigin && i.type === 2 && ['イベント登録', 'イベント一覧', 'イベント削除', 'テンプレート'].includes(i.data?.name)) {
    const route = ({
      イベント登録: '/admin/events/new', イベント一覧: '/admin',
      イベント削除: '/admin', テンプレート: '/admin/compose'
    })[i.data.name];
    return privateMessage({ content: 'イベントとテンプレートは広報管理から操作できます。', components: [row(adminLink(webOrigin, route))] });
  }
  if (i.type === 2 && i.data?.name === '広報パネル') {
    const install = i.data.options?.some(option => option.name === '設置' && option.value === true);
    if (!install) return privateMessage(panelHome(adminOrigin(env)));
    if (!(BigInt(i.member?.permissions ?? '0') & 40n)) return response(ephemeral('パネルの設置にはサーバー管理権限が必要です。'));
    if (!env.DISCORD_BOT_TOKEN?.trim()) return response(ephemeral('Bot Tokenが設定されていません。'));
    ctx.waitUntil(installPanel(i, env).catch(async error => {
      console.error('Panel installation failed', error.name);
      await editMessage(i, { content: '設置の結果を確認できませんでした。チャンネルを確認してください。' });
    }));
    return response({ type: 5, data: { flags: 64 } });
  }
  if (i.type === 3 && action === 'panel:open') return privateMessage(panelHome(adminOrigin(env)));
  if (i.type === 3 && action === 'panel:home') return updateMessage(panelHome(adminOrigin(env)));
  if (i.type === 3 && action === 'panel:templates') return updateMessage({
    content: '**テンプレート**\n作成する投稿を選んでください。',
    embeds: [], components: [templateButtons('template:new'), row(button('panel:events', '登録済みイベントから作る')), panelBack()]
  });
  if (i.type === 3 && action === 'panel:posts') {
    ctx.waitUntil(showPostStatuses(i, env).catch(() => editMessage(i, {
      content: '投稿状況を取得できませんでした。', embeds: [], components: [row(button('panel:posts', '再試行')), panelBack()]
    })));
    return response({ type: 6 });
  }
  const eventChoice = i.type === 3 && /^schedule:(pick|event):(\d+)$/.exec(action);
  if (eventChoice) {
    if (!isApprover(i, env)) return response(ephemeral('承認担当ロールが必要です。'));
    ctx.waitUntil(handleEventChoice(i, env, eventChoice[2], eventChoice[1]).catch(error => console.error('Event choice failed', error.name)));
    return response({ type: 6 });
  }
  if (i.type === 3 && action.startsWith('intake:sub:')) return response(ephemeral('この受付ボタンは終了しました。素材をBotへのメンション付きで送り直してください。'));
  const intake = i.type === 3 && /^intake:(?:main:)?(\d+):(\d+)$/.exec(action);
  if (intake) {
    const [, sourceId, author] = intake;
    if (i.member?.user?.id !== author) return response(ephemeral('投稿者本人が「素材を送る」を押してください。'));
    if (!env.DISCORD_INTAKE_CHANNEL_ID || i.channel_id !== env.DISCORD_INTAKE_CHANNEL_ID.trim() ||
        i.message?.author?.id !== i.application_id || i.message?.message_reference?.message_id !== sourceId) {
      return response(ephemeral('元の投稿に付いたボタンから選択してください。'));
    }
    if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return response(ephemeral('Botまたは承認チャンネルの設定が不足しています。'));
    ctx.waitUntil(submitMention(i, env, { sourceId, author }).catch(error => console.error('Mention response failed', sourceId, error.name)));
    return response({ type: 5, data: { flags: 64 } });
  }
  if (i.type === 2 && i.data?.name === 'イベント登録' && !i.data.options?.length) return showModal(eventForm());
  if (i.type === 3 && ['event:new', 'event:retry'].includes(action)) {
    return showModal(eventForm(action === 'event:retry' ? eventFromMessage(i.message) : undefined));
  }
  const eventCommand = i.type === 2 && ['イベント登録', 'イベント一覧', 'イベント削除'].includes(i.data?.name);
  const eventFormSubmit = i.type === 5 && action === 'event:register';
  if (eventFormSubmit) {
    const fields = modalFields(i.data.components);
    const date = eventDateFromInput(fields.date ?? '');
    const ready = Boolean(fields.name && fields.name.length <= 100 && (fields.place?.length ?? 0) <= 100 && date);
    const data = {
      content: ready ? 'この開催日で登録しますか？（日本時間）' : 'イベント名と開催日を確認してください。',
      embeds: [{ title: '登録するイベント', fields: eventFields({ ...fields, date: date ?? fields.date }) }],
      components: [row(
        ...(ready ? [button('event:save', 'この日で登録', 1)] : []),
        button('event:retry', '入力を修正')
      ), panelBack()]
    };
    return i.message ? updateMessage(data) : privateMessage(data);
  }
  const deleteConfirmation = i.type === 3 && /^event:confirm-delete:\d+$/.test(action);
  if (deleteConfirmation) {
    return updateMessage({
      content: 'このイベントを削除しますか？',
      components: [row(button(action.replace('confirm-delete', 'delete'), '削除する', 4), button('event:page:1', '一覧へ戻る'))]
    });
  }
  const eventNavigation = i.type === 3 && (['event:select', 'event:save', 'panel:events'].includes(action) || /^event:(page|delete):\d+$/.test(action));
  if (eventCommand || eventNavigation) {
    ctx.waitUntil(handleEventCommand(i, env).catch(error => console.error('Event response failed', i.id, error.message)));
    return response(eventNavigation ? { type: 6 } : { type: 5, data: { flags: 64 } });
  }
  if (i.type === 2 && i.data?.name === 'テンプレート') {
    const kind = i.data.options?.find(option => option.name === '種類')?.value;
    if (Object.hasOwn(TEMPLATES, kind)) return showModal(templateForm(kind));
    return privateMessage({
      content: '作成する投稿を選んでください。登録済みイベントの情報を使う場合は「イベント一覧」を開いてください。',
      components: [templateButtons('template:new'), row(button('event:page:1', 'イベント一覧'))]
    });
  }
  if (i.type === 3 && /^(event:template|template:new):/.test(action)) {
    const [, , kind, eventId] = action.split(':');
    if (!Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを確認してください。'));
    return showModal(templateForm(kind, action.startsWith('event:') ? eventFromMessage(i.message) : undefined, eventId));
  }
  const [, templateAction] = action.split(':');
  if (action.startsWith('template:') && ((i.type === 3 && ['send', 'edit', 'remove-image', 'cancel'].includes(templateAction)) ||
      (i.type === 5 && templateAction === 'edit-submit'))) {
    return handleTemplatePreview(i, env, ctx);
  }
  if (i.type === 5 && action.startsWith('template:')) {
    const [, kind, eventId] = action.split(':');
    if (!Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを確認してください。'));
    const fields = modalFields(i.data.components);
    if (!fields.name) return response(ephemeral('イベント名を入力してください。'));
    const content = templateText(kind, fields);
    if (content.length > 1500) return response(ephemeral('入力内容を短くして再作成してください。'));
    const length = twitterText.parseTweet(content);
    const context = i.id ? `:${i.id}${eventId ? `:${kind}:${eventId}` : ''}` : '';
    const preview = templatePreview(content, length, undefined, length.valid ? '' : '投稿条件を満たしていません。「本文・画像を編集」から修正できます。', context);
    return i.message ? updateMessage(preview) : privateMessage(preview);
  }
  if (i.type === 2 && ['投稿申請', 'toukou'].includes(i.data?.name)) {
    const opts = Object.fromEntries((i.data.options || []).map(o => [o.name, o.value]));
    if (opts.投稿先 !== undefined && opts.投稿先 !== 'main') return response(ephemeral('この投稿先の受付は終了しました。コマンドを開き直してください。'));
    if (opts.本文 === undefined) {
      if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return response(ephemeral('Botまたは承認チャンネルの設定が不足しています。'));
      ctx.waitUntil(submitLatestMessage(i, env).catch(error => console.error('Latest message response failed', i.id, error.message)));
      return response({ type: 5, data: { flags: 64 } });
    }
    if (typeof opts.本文 !== 'string' || !opts.本文.trim() || opts.本文.length > 1500) return response(ephemeral('本文を確認してください。本文は1500文字以内です。'));
    const content = opts.本文.trim();
    const { weightedLength, valid } = twitterText.parseTweet(content);
    if (weightedLength > X_POST_LIMIT) {
      return response(ephemeral(`Xの文字数上限を ${weightedLength - X_POST_LIMIT} 文字超えています（${weightedLength} / ${X_POST_LIMIT}）。本文を短くして再申請してください。`));
    }
    if (!valid) return response(ephemeral('Xで使用できない文字が含まれています。本文を修正して再申請してください。'));
    let imageUrl;
    if (opts.画像 !== undefined) {
      const image = i.data.resolved?.attachments?.[opts.画像];
      const issue = attachmentImageError(image);
      if (issue) {
        const [reason, message] = issue;
        console.warn('Discord attachment rejected', reason);
        return response(ephemeral(message));
      }
      imageUrl = discordImageUrl(image.url) ?? discordImageUrl(image.proxy_url);
      if (!imageUrl) {
        console.warn('Discord attachment rejected', 'unsupported_url');
        return response(ephemeral('Discordの添付画像リンクを確認できませんでした。画像を添付し直してください。'));
      }
      if (!env.BUFFER_ORGANIZATION_ID) return response(ephemeral('画像投稿のBuffer設定が未完了です。'));
    }
    const id = i.id;
    const saveAndRespond = async () => {
      try {
        await env.DB.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?)').bind(id, 'main', content, 'pending', i.member.user.id).run();
      } catch (error) {
        console.error('Post submission save failed', id, error.message);
        await editMessage(i, { content: '申請を保存できませんでした。' });
        return;
      }
      await editMessage(i, {
        content: `📝 投稿申請｜メイン\n申請者: <@${i.member.user.id}>\n\n${content}`,
        embeds: imageUrl ? [{ title: IMAGE_LABEL, image: { url: imageUrl } }] : [],
        components: [{ type: 1, components: [
          { type: 2, style: 3, label: '承認して予約', custom_id: `approve:${id}${imageUrl ? ':image' : ''}` },
          { type: 2, style: 4, label: '差し戻し', custom_id: `reject:${id}` }
        ] }]
      });
    };
    ctx.waitUntil(saveAndRespond().catch(error => {
      console.error('Post submission response failed', id, error.message);
    }));
    return response({ type: 5 });
  }
  if (i.type === 3 || i.type === 5) {
    const match = i.type === 3 ? /^(approve|reject):(\d+)(:image)?$/.exec(action) : /^(reject-note):(\d+)$/.exec(action);
    if (!match) return response(ephemeral('不明な操作です。'));
    if (!isApprover(i, env)) return response(ephemeral('承認担当ロールが必要です。'));
    if (i.type === 3 && match[1] === 'reject' && (i.message?.flags & COMPONENTS_V2)) {
      return showModal({ custom_id: `reject-note:${match[2]}`, title: '投稿を差し戻す', components: [{
        type: 18, label: '差し戻しの理由（任意）', component: { type: 4, style: 2, custom_id: 'reason', max_length: 300, required: false }
      }] });
    }
    const reason = i.type === 5 ? modalFields(i.data.components).reason : undefined;
    if (i.type === 5 && reason?.length > 300) return response(ephemeral('差し戻しの理由は300文字以内で入力してください。'));
    const status = match[1] === 'approve' ? 'processing' : 'rejected';
    const imageUrls = match[3] ? approvalAttachmentUrls(i.message) : [];
    if (status === 'processing' && match[3] && (!imageUrls.length || !env.BUFFER_ORGANIZATION_ID || !env.BUFFER_API_KEY)) {
      return response(ephemeral('画像またはBufferの画像投稿設定を確認してください。'));
    }
    ctx.waitUntil(handleDecision(i, env, match[2], status, imageUrls, reason).catch(error => {
      console.error('Post decision failed', match[2], error.message);
    }));
    return response({ type: 6 });
  }
  return response(ephemeral('対応していない操作です。'));
} };
