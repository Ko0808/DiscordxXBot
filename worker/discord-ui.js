import { button, row } from './event-ui.js';

export const COMPONENTS_V2 = 1 << 15;
export const discordAccount = () => 'メイン';

export function card(heading, detail, { controls = [], image, accent } = {}) {
  const components = [{ type: 10, content: `## ${heading}` }];
  if (detail) components.push({ type: 10, content: detail });
  if (image) components.push({ type: 12, items: [{ media: { url: image }, description: '投稿の添付画像' }] });
  components.push(...controls);
  return { flags: COMPONENTS_V2, components: [{ type: 17, accent_color: accent, components }] };
}

export function intakePrompt(messageId, authorId) {
  return card('広報に素材を送る', 'Xでの公開に必要な許可を確認してから送ってください。広報担当が内容を確認します。', {
    controls: [row(button(`intake:${messageId}:${authorId}`, '素材を送る', 1))]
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
    controls: [row(button('panel:open', '広報パネルを開く', 1), ...(origin ? [adminLink(origin)] : []))]
  });
}

export function panelHome(origin) {
  if (origin) return {
    content: '**広報パネル**\n広報担当はイベントを選んで広報チャンネルを設定できます。素材の提出は受付チャンネルでBotにメンションしてください。',
    embeds: [],
    components: [row(button('pr:events', 'イベント別の広報', 1), button('panel:posts', '投稿状況'), adminLink(origin))]
  };
  return {
    content: '**広報パネル**',
    embeds: [],
    components: [row(
      button('pr:events', 'イベント別の広報', 1),
      button('panel:events', 'イベント'),
      button('panel:templates', 'テンプレート'),
      button('panel:posts', '投稿状況')
    )]
  };
}
