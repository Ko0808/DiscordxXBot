import { discordRequest, AdminError } from './discord-api.js';

export const publicityChannelsTable = db => db.prepare(
  'CREATE TABLE IF NOT EXISTS publicity_channels (event_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL)'
).run();

export const defaultPublicityChannel = env => env.DISCORD_APPROVAL_CHANNEL_ID?.trim() || '';

export function savePublicityChannel(db, eventId, channelId) {
  if (!channelId) return db.prepare('DELETE FROM publicity_channels WHERE event_id = ?').bind(eventId);
  return db.prepare(`INSERT INTO publicity_channels (event_id,channel_id) VALUES (?,?)
    ON CONFLICT(event_id) DO UPDATE SET channel_id=excluded.channel_id`).bind(eventId,channelId);
}

export async function guildTextChannels(env) {
  const response = await discordRequest('publicity channels', `/guilds/${env.DISCORD_GUILD_ID.trim()}/channels`, {
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN.trim()}` }
  });
  if (!response.ok) throw new AdminError(503, 'Discordのチャンネル一覧を取得できませんでした。');
  return (await response.json())
    .filter(channel => channel.type === 0 && /^\d{1,22}$/.test(channel.id) && typeof channel.name === 'string')
    .sort((a,b) => a.name.localeCompare(b.name,'ja'));
}
