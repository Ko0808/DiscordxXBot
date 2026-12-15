import { AdminError, discordRequest } from './discord-api.js';

// Existing D1 deployments upgrade on the first login. No DDL on page loads.
const schema = `CREATE TABLE IF NOT EXISTS admin_sessions (
  session_hash TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires_at);
CREATE INDEX IF NOT EXISTS admin_sessions_member ON admin_sessions(guild_id, user_id);

CREATE TABLE IF NOT EXISTS admin_members (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',
  nick TEXT,
  checked_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS admin_member_limits (
  guild_id TEXT PRIMARY KEY,
  retry_at INTEGER NOT NULL
);`;

export async function prepareLogin(db) {
  const now = Date.now();
  // Prepare dependent statements only after their tables exist.
  for (const sql of schema.split(';')) {
    if (sql.trim()) await db.prepare(sql.trim()).run();
  }
  await db.batch([
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').bind(now),
    db.prepare(`DELETE FROM admin_members WHERE lease_until <= ? AND checked_at < ?
      AND NOT EXISTS (SELECT 1 FROM admin_sessions s WHERE s.guild_id = admin_members.guild_id
        AND s.user_id = admin_members.user_id)`).bind(now, now - 60_000)
  ]);
}

const MAX_AGE = 60_000;
const REFRESH_AFTER = 30_000;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function memberForRead(env, session, ctx) {
  const age = Date.now() - session.checked_at;
  if (!session.checked_at || age >= MAX_AGE) return refreshMember(env, session.user_id, 'read');
  if (age >= REFRESH_AFTER && ctx?.waitUntil) {
    ctx.waitUntil(refreshMember(env, session.user_id, 'background').catch(error => {
      console.warn('Background role refresh deferred', error.status ?? error.name);
    }));
  }
  return { roles: JSON.parse(session.roles), nick: session.nick };
}

// A lease in D1 coordinates refreshes across Worker instances. A write must
// acquire its own lease and fetch current roles even if a read just succeeded.
export async function refreshMember(env, userId, purpose) {
  const db = env.DB;
  const guild = env.DISCORD_GUILD_ID.trim();
  const ids = [guild, userId];
  if (purpose === 'login') {
    await db.prepare('INSERT OR IGNORE INTO admin_members (guild_id, user_id) VALUES (?, ?)').bind(...ids).run();
  }
  const maxAge = purpose === 'background' ? REFRESH_AFTER : purpose === 'read' ? MAX_AGE : 0;
  for (const wait of [0, 80, 180, 400, 800, 1500, 2500]) {
    if (wait) await delay(wait);
    const now = Date.now();
    const lease = now + 10_000;
    const acquired = await db.prepare(`UPDATE admin_members SET lease_until = ?
      WHERE guild_id = ? AND user_id = ? AND lease_until <= ? AND checked_at <= ?
      RETURNING user_id`).bind(lease, ...ids, now, now - maxAge).first();
    if (acquired) return checkMembership(env, ids, lease);
    if (purpose === 'background') return;
    const current = await db.prepare('SELECT roles, nick, checked_at FROM admin_members WHERE guild_id = ? AND user_id = ?')
      .bind(...ids).first();
    if (!current) throw new AdminError(403, 'サーバーの所属を確認できません。');
    if (purpose === 'read' && current.checked_at > Date.now() - MAX_AGE) {
      return { roles: JSON.parse(current.roles), nick: current.nick };
    }
  }
  throw new AdminError(503, '権限を確認中です。数秒後にもう一度お試しください。', 3);
}

async function checkMembership(env, [guild, userId], lease) {
  const db = env.DB;
  try {
    const limit = await db.prepare('SELECT retry_at FROM admin_member_limits WHERE guild_id = ?').bind(guild).first();
    if (limit?.retry_at > Date.now()) throw AdminError.limited(Math.ceil((limit.retry_at - Date.now()) / 1000));
    const result = await discordRequest('member', `/guilds/${guild}/members/${userId}`, {
      headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` }
    }).catch(async error => {
      if (error.retryAfter) {
        await db.prepare(`INSERT INTO admin_member_limits (guild_id, retry_at) VALUES (?, ?)
          ON CONFLICT(guild_id) DO UPDATE SET retry_at = max(retry_at, excluded.retry_at)`)
          .bind(guild, Date.now() + error.retryAfter * 1000).run();
      }
      throw error;
    });
    if (result.status === 404 || result.status === 403) {
      await db.batch([
        db.prepare('DELETE FROM admin_sessions WHERE guild_id = ? AND user_id = ?').bind(guild, userId),
        db.prepare('DELETE FROM admin_members WHERE guild_id = ? AND user_id = ? AND lease_until = ?').bind(guild, userId, lease)
      ]);
      throw new AdminError(403, 'サーバーへの所属を確認できません。所属とBotのアクセス権を確認してください。');
    }
    const member = result.ok && await result.json().catch(() => null);
    if (!Array.isArray(member?.roles) || member.user?.id !== userId) {
      throw new AdminError(503, 'Discordの権限を確認できませんでした。少し待って再試行してください。');
    }
    const saved = await db.prepare(`UPDATE admin_members SET roles = ?, nick = ?, checked_at = ?, lease_until = 0
      WHERE guild_id = ? AND user_id = ? AND lease_until = ? RETURNING user_id`)
      .bind(JSON.stringify(member.roles), member.nick ?? null, Date.now(), guild, userId, lease).first();
    if (!saved) throw new AdminError(503, '権限を再確認してください。');
    return member;
  } catch (error) {
    await db.prepare('UPDATE admin_members SET lease_until = 0 WHERE guild_id = ? AND user_id = ? AND lease_until = ?')
      .bind(guild, userId, lease).run();
    throw error;
  }
}
