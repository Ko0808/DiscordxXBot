const SESSION = '__Host-pr_session';
const LOGIN = '__Host-pr_login';
const encoder = new TextEncoder();
// Short-lived, per-isolate read cache avoids repeated Discord checks during page navigation.
// Writes always bypass it so a revoked role cannot approve or change data.
const memberCache = new Map();
const MEMBER_CACHE_MS = 10_000;
const SHARED_CACHE_MS = 60_000;
const cacheTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS discord_member_cache (
  cache_key TEXT PRIMARY KEY, member_json TEXT NOT NULL, expires_at INTEGER NOT NULL
)`).run();

export class AdminError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function adminOrigin(env) {
  try {
    const url = new URL(env.ADMIN_ORIGIN?.trim());
    return url.protocol === 'https:' && url.href === url.origin + '/' ? url.origin : null;
  } catch {
    return null;
  }
}

const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const cookie = (name, value, age) => `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;

function readCookie(request, name) {
  return request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

async function sessionKey(env) {
  const key = await crypto.subtle.digest('SHA-256', encoder.encode(`pr-admin-v1\0${adminOrigin(env)}\0${env.DISCORD_CLIENT_SECRET.trim()}`));
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(session, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sessionKey(env), encoder.encode(JSON.stringify(session)));
  return `${encode(iv)}.${encode(encrypted)}`;
}

async function open(request, env) {
  const value = readCookie(request, SESSION);
  if (!value || value.length > 4000) return null;
  try {
    const [iv, ciphertext] = value.split('.');
    const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv) }, await sessionKey(env), decode(ciphertext));
    const session = JSON.parse(new TextDecoder().decode(raw));
    return session.expires > Date.now() ? session : null;
  } catch {
    return null;
  }
}

export function redirectTo(location, cookies = []) {
  const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 303, headers });
}

export async function beginLogin(env) {
  const state = random();
  const verifier = random();
  const challenge = encode(await crypto.subtle.digest('SHA-256', encoder.encode(verifier)));
  const url = new URL('https://discord.com/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: env.DISCORD_APPLICATION_ID.trim(), response_type: 'code',
    redirect_uri: adminOrigin(env) + '/admin/callback', scope: 'identify guilds.members.read',
    state, code_challenge: challenge, code_challenge_method: 'S256'
  });
  return redirectTo(url.toString(), [cookie(LOGIN, `${state}.${verifier}`, 600)]);
}

async function discordIdentity(path, token) {
  let result;
  try {
    result = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
  } catch {
    throw new AdminError(503, 'Discordに接続できません。少し待ってから再試行してください。');
  }
  if (result.status === 401) return null;
  if (result.status === 403 || result.status === 404) throw new AdminError(403, '対象のDiscordサーバーのメンバーだけが利用できます。');
  if (!result.ok) {
    console.warn('Discord identity request failed', result.status);
    if (result.status === 429) throw new AdminError(503, 'Discordへの確認が一時的に制限されています。少し待ってから再読み込みしてください。');
    throw new AdminError(503, 'Discordからメンバー情報を取得できません。少し待ってから再試行してください。');
  }
  return result.json();
}

export async function completeLogin(request, env) {
  const query = new URL(request.url).searchParams;
  const [state, verifier] = (readCookie(request, LOGIN) ?? '').split('.');
  if (!state || !verifier || query.get('state') !== state || !query.get('code') ||
      (query.has('iss') && query.get('iss') !== 'https://discord.com')) {
    throw new AdminError(400, 'Discordログインを完了できませんでした。管理画面から開き直してください。');
  }
  const result = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.DISCORD_APPLICATION_ID.trim(), client_secret: env.DISCORD_CLIENT_SECRET.trim(),
      grant_type: 'authorization_code', code: query.get('code'), code_verifier: verifier,
      redirect_uri: adminOrigin(env) + '/admin/callback'
    })
  });
  if (!result.ok) throw new AdminError(400, 'Discordログインを完了できませんでした。リダイレクトURLとアプリの設定を確認してください。');
  const { access_token: token, expires_in: lifetime } = await result.json();
  if (!token || !Number.isFinite(lifetime) || lifetime <= 0) throw new AdminError(400, 'Discordログインを完了できませんでした。');
  const [user, member] = await Promise.all([
    discordIdentity('/users/@me', token),
    discordIdentity(`/users/@me/guilds/${env.DISCORD_GUILD_ID}/member`, token)
  ]);
  if (!/^\d+$/.test(user?.id ?? '') || !Array.isArray(member?.roles)) throw new AdminError(403, 'サーバーの所属を確認できませんでした。');
  const age = Math.min(Math.floor(lifetime), 28_800);
  const session = await seal({ token, user: { id: user.id, name: user.global_name ?? user.username }, expires: Date.now() + age * 1000 }, env);
  return redirectTo('/admin', [cookie(LOGIN, '', 0), cookie(SESSION, session, age)]);
}

export async function signedInMember(request, env) {
  const session = await open(request, env);
  if (!session) return null;
  const key = encode(await crypto.subtle.digest('SHA-256', encoder.encode(`${env.DISCORD_GUILD_ID}\0${session.token}`)));
  const readOnly = request.method === 'GET' || (request.method === 'POST' && new URL(request.url).pathname === '/admin/length');
  if (!readOnly) memberCache.delete(key);
  const cached = memberCache.get(key);
  let member = readOnly && cached?.expires > Date.now() ? cached.member : null;
  await cacheTable(env.DB);
  if (!member && readOnly) {
    const row = await env.DB.prepare('SELECT member_json FROM discord_member_cache WHERE cache_key = ? AND expires_at > ?').bind(key, Date.now()).first();
    if (row) {
      try { const parsed = JSON.parse(row.member_json); if (Array.isArray(parsed.roles)) member = parsed; } catch {}
    }
  }
  if (!member) {
    member = await discordIdentity(`/users/@me/guilds/${env.DISCORD_GUILD_ID}/member`, session.token);
    if (member && Array.isArray(member.roles)) {
      await env.DB.prepare('DELETE FROM discord_member_cache WHERE expires_at <= ?').bind(Date.now()).run();
      await env.DB.prepare(`INSERT INTO discord_member_cache (cache_key, member_json, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET member_json = excluded.member_json, expires_at = excluded.expires_at`)
        .bind(key, JSON.stringify({ roles: member.roles, nick: member.nick ?? null }), Math.min(session.expires, Date.now() + SHARED_CACHE_MS)).run();
      if (memberCache.size >= 256) memberCache.delete(memberCache.keys().next().value);
      memberCache.set(key, { member, expires: Math.min(session.expires, Date.now() + MEMBER_CACHE_MS) });
    } else {
      memberCache.delete(key);
      await env.DB.prepare('DELETE FROM discord_member_cache WHERE cache_key = ?').bind(key).run();
    }
  }
  if (!member) return null;
  if (!Array.isArray(member.roles)) throw new AdminError(503, 'Discordロールを確認できませんでした。');
  return {
    ...session.user, name: member.nick ?? session.user.name,
    approver: member.roles.includes(env.DISCORD_APPROVER_ROLE_ID),
    manager: member.roles.includes(env.DISCORD_WEB_MANAGER_ROLE_ID?.trim() || env.DISCORD_APPROVER_ROLE_ID)
  };
}

export const signOut = () => redirectTo('/admin', [cookie(SESSION, '', 0), cookie(LOGIN, '', 0)]);
