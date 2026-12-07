import twitterText from 'twitter-text';
import {
  TEMPLATES, button, row, eventForm, eventFields, eventFromMessage, modalFields,
  templateButtons, templateForm, templateText, templateEditForm, templatePreview
} from './event-ui.js';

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
  // Discord may omit its media type. At approval we check the downloaded bytes.
  const mimeType = image.content_type?.split(';', 1)[0].trim().toLowerCase();
  const unspecified = !mimeType || mimeType === 'application/octet-stream';
  const supported = unspecified ? /\.(?:jpe?g|png)$/i.test(image.filename ?? '') : Object.hasOwn(IMAGE_TYPES, mimeType);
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

async function uploadImage({ bytes, extension }, env) {
  let uploaded;
  try {
    uploaded = await fetch('https://uploads.buffer.com/uploads', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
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
async function bufferPost(post, env, assets) {
  const channel = post.account === 'main' ? env.BUFFER_MAIN_CHANNEL_ID : env.BUFFER_SUB_CHANNEL_ID;
  if (!env.BUFFER_API_KEY || !channel) throw Error('Bufferの設定が不足しています');
  const result = await fetch('https://api.buffer.com', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.BUFFER_API_KEY}` }, body: JSON.stringify({ query: 'mutation Create($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }', variables: { input: { text: post.content, channelId: channel, schedulingType: 'automatic', mode: 'addToQueue', assets } } }) });
  const data = await result.json();
  if (!result.ok || data.errors || data.data?.createPost?.__typename !== 'PostActionSuccess') throw Error(data.errors?.[0]?.message || data.data?.createPost?.message || 'Bufferから不明な応答');
  return data.data.createPost.post.id;
}
async function editMessage(interaction, payload) {
  const result = await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/Ko0808/DiscordxXBot, 0.1.0)' }, body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }) });
  if (!result.ok) throw Error(`Discord message update failed: HTTP ${result.status}`);
}
const privateMessage = data => response({ type: 4, data: { ...data, flags: 64, allowed_mentions: { parse: [] } } });
const updateMessage = data => response({ type: 7, data: { ...data, allowed_mentions: { parse: [] } } });
const showModal = data => response({ type: 9, data });

function eventCard(event, title, canDelete = false) {
  return {
    content: '',
    embeds: [{ title, fields: eventFields(event), color: 0x5865f2, footer: { text: `ID ${event.id}` } }],
    components: [templateButtons('event:template'), row(
      button('event:page:1', 'イベント一覧'),
      ...(canDelete ? [button(`event:confirm-delete:${event.id}`, '削除', 4)] : [])
    )]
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
  await editMessage(interaction, {
    content: events.length ? `**イベント一覧**｜${page}ページ\nイベントを選ぶと、登録内容の確認や投稿の作成ができます。` : 'このページにイベントはありません。',
    embeds: [], components
  });
}

async function handleEventCommand(interaction, env) {
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, name TEXT NOT NULL, event_date TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
    const action = interaction.data.custom_id;
    const author = interaction.member.user.id;
    const approver = Boolean(env.DISCORD_APPROVER_ROLE_ID && interaction.member.roles?.includes(env.DISCORD_APPROVER_ROLE_ID));
    if (interaction.data.name === 'イベント一覧' || action?.startsWith('event:page:')) {
      const page = action ? Number(action.split(':')[2]) : interaction.data.options?.find(option => option.name === 'ページ')?.value ?? 1;
      if (!Number.isInteger(page) || page < 1 || page > 10000) {
        await editMessage(interaction, { content: 'ページ番号を確認してください。' });
        return;
      }
      await showEventList(interaction, env, page);
      return;
    }
    if (action === 'event:select') {
      const event = await env.DB.prepare(`SELECT ${EVENT_COLUMNS}, created_by FROM events WHERE id = ?`).bind(interaction.data.values?.[0] ?? '').first();
      await editMessage(interaction, event ? eventCard(event, 'イベント詳細', approver || event.created_by === author) : {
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
    const fields = modalFields(interaction.data.components);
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
    await env.DB.prepare('INSERT INTO events (id, name, event_date, location, created_by) VALUES (?, ?, ?, ?, ?)').bind(interaction.id, name, date, place, interaction.member.user.id).run();
    await editMessage(interaction, eventCard({ id: interaction.id, name, date, place }, 'イベントを登録しました', true));
  } catch (error) {
    console.error('Event command failed', interaction.id, error.message);
    await editMessage(interaction, { content: 'イベントの処理に失敗しました。時間をおいてもう一度お試しください。' });
  }
}
async function submitLatestMessage(interaction, env, account) {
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
    const result = await sendForApproval(env, { id: interaction.id, author: interaction.member.user.id, account, content, imageUrl });
    if (!result.duplicate) await editMessage(interaction, { content: result.error ?? 'あなたの最新の投稿を承認チャンネルに申請しました。' });
  } catch (error) {
    console.error('Latest message submission failed', interaction.id, error.message);
    await editMessage(interaction, { content: '申請処理の結果を確認できません。承認チャンネルを確認してください。' });
  }
}

async function sendForApproval(env, { id, author, account, content, imageUrl, imageFile, preview = false }) {
  const insert = env.DB.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id');
  const saved = await insert.bind(id, account, content, 'pending', author).first();
  if (!saved) return { duplicate: true };

  const filename = imageFile && `post.${imageFile.extension}`;
  const embedUrl = filename ? `attachment://${filename}` : imageUrl;
  const payload = {
    content: `📝 投稿申請｜${account === 'main' ? 'メイン' : 'サブ'}\n申請者: <@${author}>\n\n${content}`,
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
  if (approval.ok) return {};
  // A server error can arrive after Discord accepted the request.
  if (approval.status >= 500) throw new Error(`Discord approval HTTP ${approval.status}`);
  if (preview) {
    await env.DB.prepare("DELETE FROM posts WHERE id = ? AND status = 'pending'").bind(id).run();
  } else {
    await env.DB.prepare("UPDATE posts SET status = 'rejected', error = ? WHERE id = ? AND status = 'pending'").bind(`discord_approval_http_${approval.status}`, id).run();
  }
  return { error: `承認チャンネルに送れませんでした（HTTP ${approval.status}）。Botの権限とチャンネル設定を確認してください。` };
}

async function sendTemplate(interaction, env, content, imageUrls) {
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
      id: interaction.message.id, author: interaction.member.user.id, account: 'main', content, imageFile, preview: true
    });
    if (result.duplicate) return;
    if (result.error) {
      await editMessage(interaction, { content: result.error });
      return;
    }
    await editMessage(interaction, { content: 'メインアカウントの投稿を承認チャンネルに送りました。', components: [] });
  } catch (error) {
    console.error('Template submission failed', interaction.id, error.message);
    await editMessage(interaction, { content: '送信結果を確認できません。承認チャンネルを確認してください。', components: [] });
  }
}

function handleTemplatePreview(interaction, env, ctx) {
  const action = interaction.data.custom_id;
  const preview = interaction.message?.embeds?.find(embed => embed.title === '投稿プレビュー｜メイン');
  const content = preview?.description;
  if (!content) return response(ephemeral('プレビューを開き直してください。'));
  const image = interaction.message.embeds.find(embed => embed.title === '添付画像')?.image;
  const urls = [...new Set([discordImageUrl(image?.url), discordImageUrl(image?.proxy_url)].filter(Boolean))];
  if (action === 'template:edit') return showModal(templateEditForm(content, Boolean(image)));
  if (action === 'template:cancel') return updateMessage({ content: 'プレビューを閉じました。', embeds: [], components: [] });
  if (action === 'template:remove-image') return updateMessage(templatePreview(content, twitterText.parseTweet(content)));
  if (action === 'template:edit-submit') {
    const fields = modalFields(interaction.data.components);
    if (!fields.body || fields.body.length > 1500) return response(ephemeral('投稿本文を確認してください。'));
    const attachment = interaction.data.resolved?.attachments?.[fields.image];
    const issue = fields.image ? attachmentImageError(attachment) : null;
    const imageUrl = fields.image && !issue ? discordImageUrl(attachment.url) ?? discordImageUrl(attachment.proxy_url) : urls[0];
    const notice = issue?.[1] ?? (fields.image && !imageUrl ? '添付画像のリンクを取得できませんでした。' : '');
    return updateMessage(templatePreview(fields.body, twitterText.parseTweet(fields.body), imageUrl, notice));
  }
  if (!twitterText.parseTweet(content).valid) return response(ephemeral('「本文・画像を編集」から投稿条件を満たすように修正してください。'));
  if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return response(ephemeral('Botまたは承認チャンネルの設定が不足しています。'));
  if (image && (!urls.length || !env.BUFFER_ORGANIZATION_ID?.trim())) return response(ephemeral('画像またはBufferの画像投稿設定を確認してください。'));
  ctx.waitUntil(sendTemplate(interaction, env, content, urls).catch(error => console.error('Template response failed', interaction.id, error.message)));
  return response({ type: 6 });
}
async function handleDecision(interaction, env, id, status, imageUrls) {
  const changed = await env.DB.prepare("UPDATE posts SET status = ? WHERE id = ? AND status = 'pending' RETURNING id, account, content").bind(status, id).first();
  if (!changed) return;
  if (status === 'rejected') {
    await editMessage(interaction, { content: `↩️ 差し戻しました。\n\n${changed.content}`, components: [] });
    return;
  }
  await processApproval(interaction, changed, env, imageUrls);
}
async function processApproval(interaction, post, env, imageUrls) {
  const channel = post.account === 'main' ? env.BUFFER_MAIN_CHANNEL_ID : env.BUFFER_SUB_CHANNEL_ID;
  if (!env.BUFFER_API_KEY?.trim() || !channel?.trim()) {
    await env.DB.prepare("UPDATE posts SET status = 'pending' WHERE id = ? AND status = 'processing'").bind(post.id).run();
    const account = post.account === 'main' ? 'メイン' : 'サブ';
    await editMessage(interaction, { content: `⚠️ ${account}のBuffer設定が不足しています。設定後、もう一度承認してください。\n\n${post.content}` });
    return;
  }
  const assets = [];
  if (imageUrls.length) {
    try {
      const image = await downloadDiscordImage(imageUrls);
      assets.push({ image: { id: await uploadImage(image, env) } });
    } catch (error) {
      const code = error instanceof ImageTransferError ? error.code : 'image_transfer_failed';
      const detail = error instanceof ImageTransferError ? error.message : '画像の処理中にエラーが発生しました。';
      console.warn('Image transfer failed', post.id, code);
      await env.DB.prepare("UPDATE posts SET status = 'rejected', error = ? WHERE id = ?").bind(code, post.id).run();
      await editMessage(interaction, { content: `⚠️ 予約していません。${detail}\n\n${post.content}`, components: [] });
      return;
    }
  }
  let id;
  try {
    id = await bufferPost(post, env, assets);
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
  if (i.type === 2 && i.data?.name === 'イベント登録' && !i.data.options?.length) return showModal(eventForm());
  if (i.type === 3 && ['event:new', 'event:retry'].includes(action)) {
    return showModal(eventForm(action === 'event:retry' ? eventFromMessage(i.message) : undefined));
  }
  const eventCommand = i.type === 2 && ['イベント登録', 'イベント一覧', 'イベント削除'].includes(i.data?.name);
  const eventFormSubmit = i.type === 5 && action === 'event:register';
  const deleteConfirmation = i.type === 3 && /^event:confirm-delete:\d+$/.test(action);
  if (deleteConfirmation) {
    return updateMessage({
      content: 'このイベントを削除しますか？',
      components: [row(button(action.replace('confirm-delete', 'delete'), '削除する', 4), button('event:page:1', '一覧へ戻る'))]
    });
  }
  const eventNavigation = i.type === 3 && (action === 'event:select' || /^event:(page|delete):\d+$/.test(action));
  if (eventCommand || eventFormSubmit || eventNavigation) {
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
    const kind = action.split(':')[2];
    if (!Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを確認してください。'));
    return showModal(templateForm(kind, action.startsWith('event:') ? eventFromMessage(i.message) : undefined));
  }
  if ((i.type === 3 && ['template:send', 'template:edit', 'template:remove-image', 'template:cancel'].includes(action)) ||
      (i.type === 5 && action === 'template:edit-submit')) {
    return handleTemplatePreview(i, env, ctx);
  }
  if (i.type === 5 && action.startsWith('template:')) {
    const kind = action.slice('template:'.length);
    if (!Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを確認してください。'));
    const fields = modalFields(i.data.components);
    if (!fields.name) return response(ephemeral('イベント名を入力してください。'));
    const content = templateText(kind, fields);
    if (content.length > 1500) return response(ephemeral('入力内容を短くして再作成してください。'));
    const length = twitterText.parseTweet(content);
    return privateMessage(templatePreview(content, length, undefined, length.valid ? '' : '投稿条件を満たしていません。「本文・画像を編集」から修正できます。'));
  }
  if (i.type === 2 && i.data?.name === '投稿申請') {
    const opts = Object.fromEntries((i.data.options || []).map(o => [o.name, o.value]));
    if (opts.本文 === undefined) {
      if (!['main', 'sub'].includes(opts.投稿先)) return response(ephemeral('投稿先を確認してください。'));
      if (!env.DISCORD_BOT_TOKEN?.trim() || !env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) return response(ephemeral('Botまたは承認チャンネルの設定が不足しています。'));
      ctx.waitUntil(submitLatestMessage(i, env, opts.投稿先).catch(error => console.error('Latest message response failed', i.id, error.message)));
      return response({ type: 5, data: { flags: 64 } });
    }
    if (!['main', 'sub'].includes(opts.投稿先) || typeof opts.本文 !== 'string' || !opts.本文.trim() || opts.本文.length > 1500) return response(ephemeral('投稿先と本文を確認してください。本文は1500文字以内です。'));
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
        await env.DB.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?)').bind(id, opts.投稿先, content, 'pending', i.member.user.id).run();
      } catch (error) {
        console.error('Post submission save failed', id, error.message);
        await editMessage(i, { content: '申請を保存できませんでした。' });
        return;
      }
      await editMessage(i, {
        content: `📝 投稿申請｜${opts.投稿先 === 'main' ? 'メイン' : 'サブ'}\n申請者: <@${i.member.user.id}>\n\n${content}`,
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
  if (i.type === 3) {
    const match = /^(approve|reject):(\d+)(:image)?$/.exec(i.data?.custom_id || '');
    if (!match) return response(ephemeral('不明な操作です。'));
    if (!env.DISCORD_APPROVER_ROLE_ID || !i.member?.roles?.includes(env.DISCORD_APPROVER_ROLE_ID)) return response(ephemeral('承認担当ロールが必要です。'));
    const status = match[1] === 'approve' ? 'processing' : 'rejected';
    const preview = i.message?.embeds?.find(embed => embed.title === IMAGE_LABEL && embed.type === 'rich');
    const uploadedImage = i.message?.attachments?.find(attachment => ['post.png', 'post.jpg'].includes(attachment.filename));
    const imageUrls = match[3] ? [...new Set([
      discordImageUrl(preview?.image?.url),
      discordImageUrl(preview?.image?.proxy_url),
      discordImageUrl(uploadedImage?.url)
    ].filter(Boolean))] : [];
    if (status === 'processing' && match[3] && (!imageUrls.length || !env.BUFFER_ORGANIZATION_ID || !env.BUFFER_API_KEY)) {
      return response(ephemeral('画像またはBufferの画像投稿設定を確認してください。'));
    }
    ctx.waitUntil(handleDecision(i, env, match[2], status, imageUrls).catch(error => {
      console.error('Post decision failed', match[2], error.message);
    }));
    return response({ type: 6 });
  }
  return response(ephemeral('対応していない操作です。'));
} };
