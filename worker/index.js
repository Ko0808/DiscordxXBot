import twitterText from 'twitter-text';

const X_POST_LIMIT = 280;
const MAX_IMAGE_BYTES = 5_000_000;
const IMAGE_LABEL = '投稿申請の添付画像';
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png' };
const DISCORD_ATTACHMENT_ORIGINS = new Set(['https://cdn.discordapp.com', 'https://media.discordapp.net']);
const TEMPLATES = {
  announcement: { title: 'イベント告知', opening: '📢 イベントのお知らせ' },
  reminder: { title: 'リマインダー', opening: '📅 イベントのお知らせ' },
  report: { title: 'イベントレポート', opening: '📷 イベントレポート' }
};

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
async function handleEventCommand(interaction, env) {
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, name TEXT NOT NULL, event_date TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
    if (interaction.data.name === 'イベント一覧') {
      const page = interaction.data.options?.find(option => option.name === 'ページ')?.value ?? 1;
      if (!Number.isInteger(page) || page < 1 || page > 10000) {
        await editMessage(interaction, { content: 'ページ番号を確認してください。' });
        return;
      }
      const result = await env.DB.prepare('SELECT id, name, event_date, location FROM events ORDER BY event_date DESC, created_at DESC, id DESC LIMIT 8 OFFSET ?').bind((page - 1) * 8).all();
      const events = result.results ?? [];
      const lines = events.map(event => `・${event.event_date} ${event.name}${event.location ? `（${event.location}）` : ''}［ID: ${event.id}］`);
      await editMessage(interaction, { content: events.length ? `登録済みイベント（開催日の新しい順・${page}ページ）\n${lines.join('\n')}` : 'このページにイベントはありません。' });
      return;
    }
    const options = Object.fromEntries((interaction.data.options ?? []).map(option => [option.name, option.value]));
    if (interaction.data.name === 'イベント削除') {
      const id = typeof options.id === 'string' ? options.id.trim() : '';
      const approver = env.DISCORD_APPROVER_ROLE_ID && interaction.member.roles?.includes(env.DISCORD_APPROVER_ROLE_ID);
      const deleted = await env.DB.prepare('DELETE FROM events WHERE id = ? AND (created_by = ? OR ? = 1) RETURNING name').bind(id, interaction.member.user.id, approver ? 1 : 0).first();
      await editMessage(interaction, { content: deleted ? `「${deleted.name}」を削除しました。` : 'イベントが見つからないか、削除する権限がありません。' });
      return;
    }
    const name = typeof options.イベント名 === 'string' ? options.イベント名.trim() : '';
    const date = typeof options.開催日 === 'string' ? options.開催日.trim() : '';
    const location = typeof options.場所 === 'string' ? options.場所.trim() : '';
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (!name || name.length > 100 || location.length > 100 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      await editMessage(interaction, { content: 'イベント名と開催日を確認してください。開催日は YYYY-MM-DD の形式で入力します。' });
      return;
    }
    await env.DB.prepare('INSERT INTO events (id, name, event_date, location, created_by) VALUES (?, ?, ?, ?, ?)').bind(interaction.id, name, date, location, interaction.member.user.id).run();
    await editMessage(interaction, { content: `イベントを登録しました。\n${date} ${name}${location ? `（${location}）` : ''}` });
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
    await env.DB.prepare('INSERT INTO posts (id, account, content, status, author_id) VALUES (?, ?, ?, ?, ?)').bind(interaction.id, account, content, 'pending', interaction.member.user.id).run();
    const approval = await fetch(`https://discord.com/api/v10/channels/${env.DISCORD_APPROVAL_CHANNEL_ID.trim()}/messages`, {
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        content: `📝 投稿申請｜${account === 'main' ? 'メイン' : 'サブ'}\n申請者: <@${interaction.member.user.id}>\n\n${content}`,
        allowed_mentions: { parse: [] },
        embeds: imageUrl ? [{ title: IMAGE_LABEL, image: { url: imageUrl } }] : [],
        components: [{ type: 1, components: [
          { type: 2, style: 3, label: '承認して予約', custom_id: `approve:${interaction.id}${imageUrl ? ':image' : ''}` },
          { type: 2, style: 4, label: '差し戻し', custom_id: `reject:${interaction.id}` }
        ] }],
        nonce: interaction.id,
        enforce_nonce: true
      })
    });
    if (!approval.ok) {
      await env.DB.prepare("UPDATE posts SET status = 'rejected', error = ? WHERE id = ? AND status = 'pending'").bind(`discord_approval_http_${approval.status}`, interaction.id).run();
      await editMessage(interaction, { content: `承認チャンネルに送れませんでした（HTTP ${approval.status}）。Botの権限とチャンネル設定を確認してください。` });
      return;
    }
    await editMessage(interaction, { content: 'あなたの最新の投稿を承認チャンネルに申請しました。' });
  } catch (error) {
    console.error('Latest message submission failed', interaction.id, error.message);
    await editMessage(interaction, { content: '申請処理の結果を確認できません。承認チャンネルを確認してください。' });
  }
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
  if (i.type === 2 && ['イベント登録', 'イベント一覧', 'イベント削除'].includes(i.data?.name)) {
    ctx.waitUntil(handleEventCommand(i, env).catch(error => console.error('Event response failed', i.id, error.message)));
    return response({ type: 5, data: { flags: 64 } });
  }
  if (i.type === 2 && i.data?.name === 'テンプレート') {
    const kind = i.data.options?.find(option => option.name === '種類')?.value;
    const template = TEMPLATES[kind];
    if (!template || !Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを選択してください。'));
    const fields = [
      { id: 'name', label: 'イベント名', required: true, style: 1 },
      { id: 'date', label: '日時', required: false, style: 1 },
      { id: 'place', label: '場所', required: false, style: 1 },
      { id: 'details', label: kind === 'report' ? '内容・感想' : '内容・お知らせ', required: false, style: 2 },
      { id: 'url', label: 'リンク', required: false, style: 1 }
    ];
    return response({ type: 9, data: {
      custom_id: `template:${kind}`,
      title: template.title,
      components: fields.map(field => ({ type: 1, components: [{
        type: 4, custom_id: field.id, label: field.label, style: field.style,
        required: field.required, max_length: 500
      }] }))
    } });
  }
  if (i.type === 5 && i.data?.custom_id?.startsWith('template:')) {
    const kind = i.data.custom_id.slice('template:'.length);
    if (!Object.hasOwn(TEMPLATES, kind)) return response(ephemeral('テンプレートを確認してください。'));
    const fields = Object.fromEntries((i.data.components ?? []).flatMap(row => row.components ?? []).map(field => [field.custom_id, typeof field.value === 'string' ? field.value.trim() : '']));
    if (!fields.name) return response(ephemeral('イベント名を入力してください。'));
    const lines = [TEMPLATES[kind].opening, '', fields.name];
    if (fields.date) lines.push(`日時：${fields.date}`);
    if (fields.place) lines.push(`場所：${fields.place}`);
    if (fields.details) lines.push('', fields.details);
    if (fields.url) lines.push('', fields.url);
    const content = lines.join('\n');
    const { weightedLength, valid } = twitterText.parseTweet(content);
    if (!valid || weightedLength > X_POST_LIMIT) return response(ephemeral(`作成した文章はXの投稿条件を満たしていません（${weightedLength} / ${X_POST_LIMIT}）。入力内容を短くして再作成してください。`));
    return response(ephemeral(`作成した文章をコピーしてチャンネルに投稿し、/投稿申請 を実行してください。\n\n${content}`));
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
    const imageUrls = match[3] ? [...new Set([
      discordImageUrl(preview?.image?.url),
      discordImageUrl(preview?.image?.proxy_url)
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
