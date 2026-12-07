import { Client, Events, GatewayIntentBits } from 'discord.js';
import { intakePrompt } from './worker/discord-ui.js';

const token = process.env.DISCORD_BOT_TOKEN?.trim();
const guildId = process.env.DISCORD_GUILD_ID?.trim();
const channelId = process.env.DISCORD_INTAKE_CHANNEL_ID?.trim();
if (!token || !/^\d+$/.test(guildId ?? '') || !/^\d+$/.test(channelId ?? '')) {
  throw new Error('Set DISCORD_BOT_TOKEN, DISCORD_GUILD_ID and DISCORD_INTAKE_CHANNEL_ID before starting the gateway.');
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });
client.once(Events.ClientReady, () => console.log('Discord mention receiver ready'));
client.on(Events.Error, error => console.error('Discord gateway error', error.name));
client.on(Events.MessageCreate, async message => {
  if (message.guildId !== guildId || message.channelId !== channelId || message.author.bot || message.webhookId) return;
  const botMention = new RegExp(`<@!?${client.user.id}>`);
  if (!message.mentions.users.has(client.user.id) || !botMention.test(message.content)) return;
  try {
    await message.reply({
      ...intakePrompt(message.id, message.author.id),
      allowedMentions: { parse: [], repliedUser: false },
      nonce: `in:${message.id}`,
      enforceNonce: true
    });
  } catch (error) {
    console.error('Discord intake reply failed', message.id, error.code ?? error.name);
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void client.destroy(); });
await client.login(token);
