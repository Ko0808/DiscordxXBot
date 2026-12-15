import { AdminError, discordRequest } from './discord-api.js';
import { prepareLogin, refreshMember, memberForRead } from './admin-members.js';

export { AdminError };
const SESSION = '__Host-pr_session';
const LOGIN = '__Host-pr_login';
const encoder = new TextEncoder();

export function adminOrigin(env) {
  try {
    const url = new URL(env.ADMIN_ORIGIN?.trim());
    return url.protocol === 'https:' && url.href === url.origin + '/' ? url.origin : null;
  } catch {
    return null;
  }
}

const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const cookie = (name, value, age) => `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;

function readCookie(request, name) {
  return request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

async function sessionHash(value, env) {
  const key = ['pr-admin-v2', adminOrigin(env), env.DISCORD_APPLICATION_ID.trim(),
    env.DISCORD_CLIENT_SECRET.trim(), value].join('\0');
  return encode(await crypto.subtle.digest('SHA-256', encoder.encode(key)));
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
    redirect_uri: adminOrigin(env) + '/admin/callback', scope: 'identify',
    state, code_challenge: challenge, code_challenge_method: 'S256'
  });
  return redirectTo(url.toString(), [cookie(LOGIN, `${state}.${verifier}`, 600)]);
}

export async function completeLogin(request, env) {
  const query = new URL(request.url).searchParams;
  const [state, verifier] = (readCookie(request, LOGIN) ?? '').split('.');
  if (!state || !verifier || query.get('state') !== state || !query.get('code') ||
      (query.has('iss') && query.get('iss') !== 'https://discord.com')) {
    throw new AdminError(400, 'Discordログインを完了できませんでした。管理画面から開き直してください。');
  }
  const result = await discordRequest('token', '/oauth2/token', {
    method: 'POST',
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
  const identity = await discordRequest('identity', '/users/@me', { headers: { authorization: `Bearer ${token}` } });
  const user = identity.ok && await identity.json();
  if (!/^\d+$/.test(user?.id ?? '')) throw new AdminError(401, 'Discordで再度ログインしてください。');

  await prepareLogin(env.DB);
  await refreshMember(env, user.id, 'login');
  const age = Math.min(Math.floor(lifetime), 28_800);
  const session = random();
  await env.DB.prepare(`INSERT INTO admin_sessions (session_hash, guild_id, user_id, display_name, expires_at)
    VALUES (?, ?, ?, ?, ?)`).bind(await sessionHash(session, env), env.DISCORD_GUILD_ID.trim(), user.id,
    user.global_name ?? user.username ?? user.id, Date.now() + age * 1000).run();
  return redirectTo('/admin', [cookie(LOGIN, '', 0), cookie(SESSION, session, age)]);
}

export async function signedInMember(request, env, ctx) {
  const value = readCookie(request, SESSION);
  if (!/^[\w-]{43}$/.test(value ?? '')) return null;
  const session = await env.DB.prepare(`SELECT s.user_id, s.display_name, m.roles, m.nick, m.checked_at
    FROM admin_sessions s JOIN admin_members m ON m.guild_id = s.guild_id AND m.user_id = s.user_id
    WHERE s.session_hash = ? AND s.guild_id = ? AND s.expires_at > ?`)
    .bind(await sessionHash(value, env), env.DISCORD_GUILD_ID.trim(), Date.now()).first();
  if (!session) return null;
  const user = { id: session.user_id, name: session.display_name };
  // Counting the submitted text never reads any server content or roles.
  if (request.method === 'POST' && new URL(request.url).pathname.replace(/\/$/, '') === '/admin/length') return user;
  const member = request.method === 'GET'
    ? await memberForRead(env, session, ctx)
    : await refreshMember(env, user.id, 'write');
  return {
    ...user, name: member.nick ?? user.name,
    approver: member.roles.includes(env.DISCORD_APPROVER_ROLE_ID),
    manager: member.roles.includes(env.DISCORD_WEB_MANAGER_ROLE_ID?.trim() || env.DISCORD_APPROVER_ROLE_ID)
  };
}

export async function signOut(request, env) {
  const value = readCookie(request, SESSION);
  if (/^[\w-]{43}$/.test(value ?? '')) {
    await env.DB.prepare('DELETE FROM admin_sessions WHERE session_hash = ?').bind(await sessionHash(value, env)).run();
  }
  return redirectTo('/admin', [cookie(SESSION, '', 0), cookie(LOGIN, '', 0)]);
}
