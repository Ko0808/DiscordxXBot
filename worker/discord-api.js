export class AdminError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }

  static limited(seconds) {
    return new AdminError(503, `Discordへの確認が一時的に制限されています。${seconds}秒後にもう一度お試しください。`, seconds);
  }
}

export async function discordRequest(operation, path, options) {
  let response;
  try {
    response = await fetch('https://discord.com/api/v10' + path, {
      ...options, redirect: 'manual', signal: AbortSignal.timeout(operation === 'token' ? 8000 : 5000)
    });
  } catch {
    throw new AdminError(503, 'Discordに接続できません。少し待ってから再試行してください。');
  }
  if (!response.ok) console.warn('Discord auth request failed', operation, response.status);
  if (response.status === 429) {
    const body = await response.json().catch(() => null);
    const seconds = Math.max(Number(response.headers.get('retry-after')) || 0, Number(body?.retry_after) || 0);
    throw AdminError.limited(Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 10);
  }
  if (response.status >= 500) throw new AdminError(503, 'Discordに接続できません。少し待ってから再試行してください。');
  return response;
}
