import { displayTime } from './scheduling.js';
import { AdminError } from './admin-auth.js';

export const revisionTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS post_revisions (
  previous_id TEXT PRIMARY KEY, post_id TEXT UNIQUE NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL, previous_status TEXT NOT NULL
);`).run();

export async function requestTables(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS request_events (request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL)').run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS material_requests (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, deadline TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0
)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS material_responses (
  material_id TEXT PRIMARY KEY, request_id TEXT NOT NULL
)`).run();
}

export async function send(env, channel, payload) {
  const response = await fetch(`https://discord.com/api/v10/channels/${channel}/messages`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ allowed_mentions: { parse: [] }, ...payload })
  });
  if (!response.ok) throw new AdminError(502, 'Discordへの送信に失敗しました。チャンネルと権限を確認してください。');
  return response.json();
}

export async function announce(env, title, deadline, nonce, eventId) {
  const channel = env.DISCORD_INTAKE_CHANNEL_ID?.trim();
  if (!channel) throw new AdminError(503, 'Discordの素材受付チャンネルを設定してください。');
  await requestTables(env.DB);
  const message = await send(env, channel, {
    content: `**素材募集**｜${title}\n締切：${displayTime(deadline)} JST\nこのメッセージに返信し、本文に <@${env.DISCORD_APPLICATION_ID.trim()}> を入力して素材を送ってください。画像は1枚までです。Botが返信したら「素材を送る」を押してください。`,
    nonce: 'req:' + nonce, enforce_nonce: true
  });
  const insert = env.DB.prepare('INSERT OR IGNORE INTO material_requests (id,title,deadline) VALUES (?,?,?)').bind(message.id,title,deadline);
  if (!eventId) return insert.run();
  await env.DB.batch([insert, env.DB.prepare('INSERT OR IGNORE INTO request_events (request_id,event_id) VALUES (?,?)').bind(message.id,eventId)]);
}

export async function submitMaterial(db, id, submit) {
  const claimed = await db.prepare("UPDATE materials SET status = 'submitting' WHERE id = ? AND account = 'main' AND status = 'new' RETURNING id").bind(id).first();
  if (!claimed) throw new AdminError(409, 'この素材はすでに処理中か処理済みです。');
  // Keep an uncertain delivery locked until the approval channel has been checked.
  const result = await submit();
  await db.prepare("UPDATE materials SET status = ? WHERE id = ? AND status = 'submitting'")
    .bind(result.error ? 'new' : 'submitted', id).run();
  return result;
}

// Only share the outcome in the original channel, never the reviewer's comments.
export async function notifyAuthor(env, id, outcome) {
  try {
    await materialsTable(env.DB);
    await revisionTable(env.DB);
    const source = await env.DB.prepare(`SELECT id, channel_id, author_id FROM materials
      WHERE account = 'main' AND id = COALESCE((SELECT root_id FROM post_revisions WHERE post_id = ?), ?)`).bind(id,id).first();
    if (!source) return;
    await send(env, source.channel_id, {
      content: `<@${source.author_id}> ご提供いただいた素材について、${outcome}`,
      message_reference: { message_id: source.id, fail_if_not_exists: false },
      allowed_mentions: { parse: [], users: [source.author_id], replied_user: false }
    });
  } catch (error) { console.warn('Material notification failed', id, error.name); }
}

export const materialsTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, author_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  account TEXT NOT NULL, content TEXT NOT NULL, has_image INTEGER NOT NULL DEFAULT 0, attachment_id TEXT,
  status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`).run();

export async function saveMaterial(db, material) {
  await materialsTable(db);
  const values = [material.id, material.author, material.channel, 'main', material.content, material.attachmentId ? 1 : 0, material.attachmentId ?? null];
  if (material.replyTo) {
    await requestTables(db);
    const request = await db.prepare('SELECT * FROM material_requests WHERE id = ?').bind(material.replyTo).first();
    if (request) {
      if (request.closed || Date.parse(request.deadline) <= Date.now()) return { closed: true };
      const [result] = await db.batch([
        db.prepare(`INSERT INTO materials (id, author_id, channel_id, account, content, has_image, attachment_id)
          SELECT ?, ?, ?, ?, ?, ?, ? FROM material_requests WHERE id = ? AND closed = 0 AND deadline > ?
          ON CONFLICT(id) DO NOTHING RETURNING id`).bind(...values, request.id, new Date().toISOString()),
        db.prepare('INSERT INTO material_responses SELECT ?, ? WHERE changes() = 1').bind(material.id, request.id)
      ]);
      return result.results[0];
    }
  }
  return db.prepare(`INSERT INTO materials (id, author_id, channel_id, account, content, has_image, attachment_id)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
    .bind(...values).first();
}
