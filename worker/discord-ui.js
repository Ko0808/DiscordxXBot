import { button, row } from './event-ui.js';

export const COMPONENTS_V2 = 1 << 15;
export const discordAccount = account => account === 'main' ? 'メイン' : 'サブ';

export function card(heading, detail, { controls = [], image, accent } = {}) {
  const components = [{ type: 10, content: `## ${heading}` }];
  if (detail) components.push({ type: 10, content: detail });
  if (image) components.push({ type: 12, items: [{ media: { url: image }, description: '投稿の添付画像' }] });
  components.push(...controls);
  return { flags: COMPONENTS_V2, components: [{ type: 17, accent_color: accent, components }] };
}

export function intakePrompt(messageId, authorId) {
  return card('広報に素材を送る', '公開の許可を確認し、希望する投稿先を選んでください。\nメインは公式告知、サブは日常の紹介向けです。広報担当が確認するまで公開されません。', {
    controls: [row(
      button(`intake:main:${messageId}:${authorId}`, 'メイン', 1),
      button(`intake:sub:${messageId}:${authorId}`, 'サブ', 1)
    )]
  });
}

export function reviewCard({ id, author, account, content, image, schedule, needsEvent, choices }) {
  const metadata = [`申請者 <@${author}>`, schedule].filter(Boolean).join(' ・ ');
  const controls = [row(
    ...(needsEvent ? [button(`schedule:pick:${id}`, 'イベントを選ぶ', 1)] : [button(`approve:${id}${image ? ':image' : ''}`, '承認して予約', 3)]),
    button(`reject:${id}`, '差し戻す', 4)
  )];
  if (choices?.length) controls.unshift(row({
    type: 3, custom_id: `schedule:event:${id}`, placeholder: '開催日とイベント名で選ぶ', options: choices
  }));
  return card(`承認待ち｜${discordAccount(account)}`, `-# ${metadata}\n\n${content}`, {
    image, controls,
    accent: 0x5865f2
  });
}

export const adminLink = (origin, path = '/admin') => ({ type: 2, style: 5, label: 'Webで広報管理を開く', url: origin + path });

export function panelLauncher(origin) {
  return card('広報パネル', 'イベント、テンプレート、投稿状況を開きます。', {
    controls: [row(origin ? adminLink(origin) : button('panel:open', '広報パネルを開く', 1))]
  });
}

export function panelHome(origin) {
  if (origin) return {
    content: '**広報パネル**\n素材の提出は受付チャンネルでBotにメンションし、投稿先を選びます。募集や編集はWebから行えます。',
    embeds: [],
    components: [row(button('panel:posts', '投稿状況'), adminLink(origin))]
  };
  return {
    content: '**広報パネル**',
    embeds: [],
    components: [row(
      button('panel:events', 'イベント', 1),
      button('panel:templates', 'テンプレート'),
      button('panel:posts', '投稿状況')
    )]
  };
}
