export const TEMPLATES = {
  announcement: { title: 'イベント告知', opening: '📢 イベントのお知らせ', prompt: '参加方法やイベントの見どころ' },
  reminder: { title: 'リマインダー', opening: '📅 開催リマインダー', prompt: '受付時間や当日の持ち物' },
  report: { title: 'イベントレポート', opening: '📷 イベントレポート', prompt: '当日の様子や参加者へのお礼' }
};

export const row = (...components) => ({ type: 1, components });
export const button = (custom_id, label, style = 2) => ({ type: 2, custom_id, label, style });

export function input(id, label, { value, description, placeholder, style = 1, required = false, max_length = 100 } = {}) {
  return {
    type: 18, label, description,
    component: { type: 4, custom_id: id, style, required, max_length, placeholder, value: value || undefined }
  };
}

export function modalFields(components = []) {
  return Object.fromEntries(components
    .flatMap(item => item.component ? [item.component] : item.components ?? [])
    .map(field => [field.custom_id, typeof field.value === 'string' ? field.value.trim() : field.values?.[0] ?? '']));
}

export function eventForm(event = {}) {
  return { custom_id: 'event:register', title: 'イベント登録', components: [
    input('name', 'イベント名', { value: event.name, required: true }),
    input('date', '開催日', { value: event.date, description: '例 12/20、12月20日、2026年12月20日', required: true, max_length: 24 }),
    input('place', '場所（任意）', { value: event.place })
  ] };
}

export function eventFields({ name, date, place }) {
  return [
    { name: 'イベント名', value: name },
    { name: '開催日', value: date },
    { name: '場所', value: place }
  ].filter(field => field.value);
}

export function eventFromMessage(message) {
  const fields = message?.embeds?.[0]?.fields ?? [];
  return {
    name: fields.find(field => field.name === 'イベント名')?.value,
    date: fields.find(field => field.name === '開催日')?.value,
    place: fields.find(field => field.name === '場所')?.value
  };
}

export function templateButtons(prefix) {
  return row(...Object.entries(TEMPLATES).map(([kind, template]) => button(`${prefix}:${kind}`, template.title)));
}

export function templateForm(kind, event = {}, eventId) {
  const template = TEMPLATES[kind];
  return { custom_id: `template:${kind}${eventId ? `:${eventId}` : ''}`, title: template.title, components: [
    input('name', 'イベント名', { value: event.name, required: true }),
    input('date', '日時（任意）', { value: event.date, description: '例 12月20日 14:00' }),
    input('place', '場所（任意）', { value: event.place }),
    input('details', '本文に加える内容（任意）', { style: 2, max_length: 500, description: template.prompt }),
    input('url', 'リンク（任意）', { max_length: 500 })
  ] };
}

export function templateText(kind, fields) {
  const lines = [TEMPLATES[kind].opening, '', fields.name];
  if (fields.date) lines.push(`日時：${fields.date}`);
  if (fields.place) lines.push(`場所：${fields.place}`);
  if (fields.details) lines.push('', fields.details);
  if (fields.url) lines.push('', fields.url);
  return lines.join('\n');
}

export function templateEditForm(content, hasImage, context = '') {
  return { custom_id: `template:edit-submit${context}`, title: '投稿プレビューを編集', components: [
    input('body', '投稿本文', { value: content, required: true, style: 2, max_length: 1500 }),
    { type: 18, label: '画像（任意）', description: hasImage ? 'JPEG・PNGを1枚、5 MBまで。未選択なら現在の画像を使います。' : 'JPEG・PNGを1枚、5 MBまで。',
      component: { type: 19, custom_id: 'image', required: false, min_values: 0, max_values: 1, file_types: ['.jpg', '.jpeg', '.png'] } }
  ] };
}

export function templatePreview(content, { weightedLength, valid }, imageUrl, notice = '', context = '') {
  return {
    content: notice,
    embeds: [{
      title: '投稿プレビュー｜メイン',
      description: content,
      color: valid && !notice ? 0x5865f2 : 0xe5a630,
      footer: { text: `Xの文字数 ${weightedLength} / 280` }
    }, ...(imageUrl ? [{ title: '添付画像', image: { url: imageUrl } }] : [])],
    components: [row(
      { ...button(`template:send${context}`, '承認に送る', 1), disabled: !valid || Boolean(notice) },
      button(`template:edit${context}`, '本文・画像を編集'),
      ...(imageUrl ? [button(`template:remove-image${context}`, '画像を外す')] : []),
      button('template:cancel', '閉じる')
    ), row(button('panel:home', 'パネルへ戻る'))]
  };
}
