import twitterText from 'twitter-text';
import { button, row, input, modalFields, templateEditForm } from './event-ui.js';
import { announce, notifyAuthor, requestTables, materialsTable, send, submitMaterial } from './materials.js';
import { checkWindow, jstInput, materialImageUrls } from './admin.js';
import { AdminError } from './admin-auth.js';
import { countdownDate, displayTime } from './scheduling.js';
import { defaultPublicityChannel, publicityChannelsTable, savePublicityChannel } from './publicity-channels.js';

const numeric = value => /^\d{1,22}$/.test(value ?? '');
const fail = message => { throw new AdminError(400, message); };
const normalize = value => (value ?? '').normalize('NFKC').trim();
const twoDigits = value => value.padStart(2, '0');
const dateHint = '日本時間。例 2027/4/5 18:30、202704051830';

function parseDate(value, now = Date.now()) {
  const text = normalize(value);
  const full = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T]+(\d{1,2}):(\d{2})$/.exec(text)
    ?? /^(\d{4})(\d{2})(\d{2})\s?(\d{2})(\d{2})$/.exec(text);
  const short = /^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})$/.exec(text);
  if (!full && !short) return null;
  const [,month,day,hour,minute] = short ?? [null,...full.slice(2)];
  const suffix = `-${twoDigits(month)}-${twoDigits(day)}T${twoDigits(hour)}:${minute}`;
  if (full) return jstInput(full[1] + suffix);
  const year = new Date(now + 9 * 3600000).getUTCFullYear();
  // February 29 can be eight years away across a non-leap century.
  for (let offset = 0; offset <= 8; offset++) {
    const candidate = jstInput((year + offset) + suffix);
    if (candidate && Date.parse(candidate) > now) return candidate;
  }
  return null;
}

function fixedDate(fields) {
  if (fields.fixed !== undefined) return parseDate(fields.fixed);
  const date = normalize(fields.date);
  const time = normalize(fields.time);
  const digits = /^(\d{1,2})(\d{2})$/.exec(time);
  const formattedTime = digits ? `${digits[1]}:${digits[2]}` : time;
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  const formattedDate = compact ? compact.slice(1).join('/') : date;
  return parseDate(`${formattedDate} ${formattedTime}`);
}
const action = (op, id, label, style = 2) => button(`pr:${op}:${id}`, label, style);
const select = (id, placeholder, options) => row({ type: 3, custom_id: id, placeholder, options });
const back = id => row(action('inbox', id, '素材一覧へ'));
const scheduleMenus = ['calendar', 'pick-day', 'pick-hour', 'auto-menu', 'count-menu', 'schedule-back'];
const scheduleChoices = ['pick-minute', 'auto-preset', 'count-preset'];
const localDate = (timestamp = Date.now()) => new Date(timestamp + 9 * 3600000).toISOString().slice(0,10);
const weekday = date => '日月火水木金土'[new Date(date + 'T00:00:00Z').getUTCDay()];

async function setup(db) {
  await publicityChannelsTable(db);
  await db.prepare(`CREATE TABLE IF NOT EXISTS publicity_drafts (
      id TEXT PRIMARY KEY, event_id TEXT NOT NULL, material_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      channel_id TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER NOT NULL)`).run();
}

export async function alertTeam(env, materialId) {
  const db = env.DB;
  await setup(db);
  await requestTables(db);
  const route = await db.prepare(`SELECT e.id,e.name,c.channel_id FROM material_responses r
    JOIN request_events q ON q.request_id=r.request_id JOIN events e ON e.id=q.event_id
    LEFT JOIN publicity_channels c ON c.event_id=e.id WHERE r.material_id=?`).bind(materialId).first();
  const channelId = route?.channel_id || defaultPublicityChannel(env);
  if (route && channelId) await send(env, channelId, {
    content: `「${route.name}」に素材が届きました。`,
    components: [row(action('open', route.id + ':' + materialId, '素材を確認', 1))]
  });
}

async function events(db, page) {
  const { results } = await db.prepare(`SELECT id,name,event_date FROM events
    ORDER BY event_date DESC,id DESC LIMIT 26 OFFSET ?`).bind(page * 25).all();
  if (!results.length) return { content: 'イベントを登録してから開いてください。' };
  const components = [select('pr:event', '広報を担当するイベントを選択', results.slice(0,25).map(e => ({
    label: e.name, description: e.event_date, value: e.id
  })))];
  const buttons = [];
  if (page) buttons.push(action('events', page - 1, '前へ'));
  if (results.length > 25) buttons.push(action('events', page + 1, '次へ'));
  if (buttons.length) components.push(row(...buttons));
  return { content: 'イベントごとに広報チャンネルを設定できます。', components };
}

function controls(event) {
  return row(action('inbox', event.id, '素材を確認', 1), action('request', event.id, '素材を募集'),
    action('requests', event.id, '募集状況'));
}

async function configure(i, env, event, channel) {
  const selected = i.data.resolved?.channels?.[channel];
  if (!numeric(channel) || selected?.type !== 0 || selected.id !== channel) fail('サーバー内のテキストチャンネルを選んでください。');
  await send(env, channel, {
    content: `**${event.name}｜広報**　${event.event_date}\n広報担当者はここで素材の募集・編集と承認依頼ができます。`,
    components: [controls(event)]
  });
  await savePublicityChannel(env.DB, event.id, channel).run();
  return { content: `「${event.name}」の広報パネルを <#${channel}> に設置しました。` };
}

// Unassigned submissions are available to the first team that uses them.
const source = `FROM materials m LEFT JOIN material_responses r ON r.material_id=m.id
  LEFT JOIN request_events q ON q.request_id=r.request_id
  LEFT JOIN material_requests a ON a.id=r.request_id
  WHERE m.account='main' AND m.status='new' AND (q.event_id IS NULL OR q.event_id=?)`;

async function inbox(db, event, page) {
  const { results } = await db.prepare(`SELECT m.*,a.title ${source}
    ORDER BY m.created_at DESC,m.id DESC LIMIT 26 OFFSET ?`).bind(event.id,page * 25).all();
  const components = [];
  if (results.length) components.push(select('pr:pick:' + event.id, '素材を選んで内容を確認', results.slice(0,25).map(m => ({
    label: (m.content || '画像のみ').slice(0,95), value: m.id,
    description: ((m.has_image ? '画像あり ｜ ' : '') + (m.title || '自主提出') + ' ｜ ' + m.created_at).slice(0,95)
  }))));
  const buttons = [action('inbox', event.id, '更新'), action('request', event.id, '募集する')];
  if (page) buttons.push(action('inbox', event.id + ':' + (page-1), '前へ'));
  if (results.length > 25) buttons.push(action('inbox', event.id + ':' + (page+1), '次へ'));
  return { content: `**${event.name}**\n${results.length ? 'このイベントへの提出と、イベント未指定の素材です。' : '確認待ちの素材はありません。'}`,
    components: [...components,row(...buttons)] };
}

function preview(event, draftId, data, notice = '') {
  const { weightedLength, valid } = twitterText.parseTweet(data.body);
  const ready = data.body ? valid && data.body.length <= 1500 : !!data.image;
  const buttons = [action('edit', draftId, '本文・画像を編集', 1)];
  if (data.image || data.missing) buttons.push(action('remove', draftId, '画像を外す'));
  buttons.push(action('dismiss', draftId, '見送る'));
  const schedule = row(action('auto-menu', draftId, '自動配置'), action('calendar', draftId, '日時指定'), action('count-menu', draftId, '開催日から逆算'));
  const components = [row(...buttons),schedule];
  if (ready && data.rule && !data.missing) components.push(row(action('submit', draftId, '承認に送る', 3)));
  components.push(back(event.id));
  return {
    content: [`**${event.name}｜投稿プレビュー**　${weightedLength} / 280`, notice,
      data.missing && '元画像を取得できません。再添付するか「画像を外す」を押してください。',
      !ready && '本文か画像を確認してください。', data.plan || '予約方法を選んでください。'].filter(Boolean).join('\n'),
    embeds: [{ description: data.body || '（画像のみ）', image: data.image ? { url: data.image } : undefined }],
    components
  };
}

function calendarMenu(id, month) {
  const today = localDate();
  const current = today.slice(0,7);
  const target = /^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '') && month >= current ? month : current;
  const [year,number] = target.split('-').map(Number);
  const shift = offset => new Date(Date.UTC(year,number - 1 + offset,1)).toISOString().slice(0,7);
  const monthLength = new Date(Date.UTC(year,number,0)).getUTCDate();
  const days = Array.from({ length: monthLength }, (_,index) => {
    const day = index + 1;
    const value = target + '-' + twoDigits(String(day));
    return { label: `${number}/${day}（${weekday(value)}）`, value };
  }).filter(day => day.value >= today);
  const controls = [];
  const dates = [action('pick-day', id + ':' + today, '今日', 1),
    action('pick-day', id + ':' + localDate(Date.now() + 86400000), '明日')];
  if (target > current) dates.push(action('calendar', id + ':' + shift(-1), '前の月'));
  dates.push(action('calendar', id + ':' + shift(1), '次の月'));
  controls.push(row(...dates));
  for (let offset = 0; offset < days.length; offset += 16) {
    controls.push(select('pr:pick-day:' + id + ':' + offset, offset ? '月の後半から選ぶ' : '日付を選ぶ', days.slice(offset,offset + 16)));
  }
  controls.push(row(action('fixed',id,'日付と時刻を入力'),action('schedule-back',id,'投稿案に戻る')));
  const firstWeekday = new Date(Date.UTC(year,number - 1,1)).getUTCDay();
  const weeks = [];
  for (let day = 1 - firstWeekday; day <= monthLength; day += 7) {
    weeks.push(Array.from({ length: 7 }, (_,index) => {
      const n = day + index;
      return n < 1 || n > monthLength ? '  ' : String(n).padStart(2);
    }).join(' '));
  }
  const grid = ['Su Mo Tu We Th Fr Sa', ...weeks].join('\n');
  return { content: `**公開日を選ぶ**　${year}年${number}月（日本時間）\n\`\`\`\n${grid}\n\`\`\``,
    components: controls };
}

function timeMenu(op,id,extra,selected) {
  const date = op === 'pick-day' ? selected || extra : extra;
  if (!jstInput(date + 'T00:00') || date < localDate()) fail('未来の日付を選んでください。');
  const lower = date === localDate() ? new Date(Date.now() + 9 * 3600000).getUTCHours() : 0;
  const backButtons = row(action('calendar',id + ':' + date.slice(0,7),'日付に戻る'),
    action('schedule-back',id,'投稿案に戻る'));
  const options = (first,last,suffix) => Array.from({ length: last-first+1 }, (_,index) => {
    const value = twoDigits(String(index + first));
    return { label: value + suffix, value };
  });
  if (op === 'pick-day') return { content: `**公開する時を選ぶ**　${date} JST`, components: [
    select('pr:pick-hour:' + id + ':' + date, '時を選ぶ（24時間表記）', options(lower,23,'時')),backButtons
  ] };
  if (!/^(?:[01]\d|2[0-3])$/.test(selected ?? '')) fail('時刻を選び直してください。');
  const stamp = date + 'T' + selected;
  const quick = [0,15,30,45].map(minute => {
    const value = twoDigits(String(minute));
    return action('pick-minute',id + ':' + stamp + ':' + value,value + '分');
  });
  return { content: `**公開する分を選ぶ**　${date} ${selected}時 JST`, components: [
    row(...quick),
    ...[0,20,40].map(start => select('pr:pick-minute:' + id + ':' + stamp + ':' + start,
      `${twoDigits(String(start))}〜${start+19}分から選ぶ`, options(start,start+19,'分'))),
    row(action('pick-day',id + ':' + date,'時に戻る'),action('schedule-back',id,'投稿案に戻る'))
  ] };
}

function scheduleMenu(op,id,event,data,extra,selected) {
  if (op === 'schedule-back') return preview(event,id,data);
  if (op === 'calendar') return calendarMenu(id,extra);
  if (op === 'pick-day' || op === 'pick-hour') return timeMenu(op,id,extra,selected);
  const automatic = op === 'auto-menu';
  return {
    content: automatic ? '**空き枠を探す期間を選ぶ**' : `**開催の何日前に公開しますか**　開催日 ${event.event_date}\n選んだ日の18:00 JSTに公開します。`,
    components: [
      automatic ? row(action('auto-preset',id + ':1','今から24時間',1),action('auto-preset',id + ':3','今から3日間')) :
        row(...[1,3,7].map(days => action('count-preset',id + ':' + days,days + '日前'))),
      row(action(automatic ? 'auto' : 'count',id,automatic ? '開始と期限を入力' : '日数を入力'),
        action('schedule-back',id,'投稿案に戻る'))
    ]
  };
}

function modal(op, id, data) {
  const custom_id = 'pr:save-' + op + ':' + id;
  if (op === 'edit') {
    const form = templateEditForm(data.body.slice(0,1500), !!data.image);
    form.components[0].component.required = false;
    return { ...form, custom_id };
  }
  const dateTime = (name,label,required = false) => input(name, label, {
    required, description: dateHint, placeholder: '2027/4/5 18:30', max_length: 32
  });
  if (op === 'request') return { custom_id, title: '素材を募集', components: [
    input('title','募集内容',{ style: 2, max_length: 350, required: true }),dateTime('deadline','提出締切',true)] };
  if (op === 'fixed') return { custom_id, title: '日時指定（日本時間）', components: [
    input('date','公開日',{ required: true, max_length: 16, placeholder: '2027/4/5 または 20270405',
      description: '4/5 のように年を省くと、次に来る日付になります。' }),
    input('time','公開時刻',{ required: true, max_length: 8, placeholder: '18:30 または 1830',
      description: '24時間表記。分まで入力してください。' })] };
  if (op === 'count') return { custom_id, title: '開催日から逆算', components: [
    input('days','開催の何日前（18:00 JSTに公開）',{ required: true, max_length: 3, placeholder: '3',
      description: '1〜365の数字を入力してください。例 3 → 開催3日前の18:00' })] };
  return { custom_id, title: '空き時間に自動配置', components: [
    dateTime('start','開始日時（省略で今から）'),
    dateTime('end','期限（省略で開始から24時間）')] };
}

async function plan(op, fields, event, env, services) {
  const rule = { mode: op, fixedAt: null, startAt: null, endAt: null, daysBefore: null };
  if (op === 'fixed') {
    rule.fixedAt = fixedDate(fields);
    if (!rule.fixedAt) fail('公開日と公開時刻を確認してください。例 公開日 20270405、時刻 1830');
    if (Date.parse(rule.fixedAt) <= Date.now()) fail('公開日時は現在より後にしてください。');
    return { rule, plan: '日時指定　' + displayTime(rule.fixedAt) + ' JST' };
  }
  if (op === 'count') {
    rule.mode = 'countdown';
    const days = normalize(fields.days);
    rule.daysBefore = Number(days);
    if (!/^\d{1,3}$/.test(days) || rule.daysBefore < 1 || rule.daysBefore > 365) fail('開催の何日前かを1〜365の数字で入力してください。例 3');
    const due = countdownDate({ date: event.event_date, days: rule.daysBefore });
    if (!(Date.parse(due) > Date.now())) fail('開催日と日数を確認してください。');
    return { rule, plan: '開催日から逆算　' + displayTime(due) + ' JST' };
  }
  rule.startAt = fields.start ? parseDate(fields.start) : new Date().toISOString();
  if (!rule.startAt) fail('開始日時を確認してください。' + dateHint);
  rule.endAt = fields.end ? parseDate(fields.end) : new Date(Date.parse(rule.startAt) + (fields.duration ?? 1) * 86400000).toISOString();
  if (!rule.endAt) fail('期限を確認してください。' + dateHint);
  const { issue, slot } = await checkWindow(env, services, rule.startAt, rule.endAt);
  if (issue) fail(issue);
  return { rule, plan: `自動配置　${displayTime(rule.startAt)}〜${displayTime(rule.endAt)} JST\n最初の候補　${displayTime(slot)} JST（承認時に再確認）` };
}

async function submit(i, env, services, event, draft, data) {
  if (!data.rule || data.missing || (!data.body && !data.image) ||
      (data.body && (!twitterText.parseTweet(data.body).valid || data.body.length > 1500))) fail('原稿と予約条件を確認してください。');
  if (!env.DISCORD_APPROVAL_CHANNEL_ID?.trim()) fail('承認チャンネルを設定してください。');
  const rule = data.rule;
  if (rule.mode === 'auto') {
    const { issue } = await checkWindow(env, services, rule.startAt, rule.endAt);
    if (issue) fail(issue);
  } else {
    const due = rule.fixedAt || countdownDate({ date: event.event_date, days: rule.daysBefore });
    if (event.event_date !== data.date || Date.parse(due) <= Date.now()) fail('開催日または予約日時を確認し、素材を開き直してください。');
  }
  let imageFile;
  if (data.image) {
    if (!env.BUFFER_ORGANIZATION_ID?.trim()) fail('Bufferの画像投稿設定を確認してください。');
    try { imageFile = await services.downloadDiscordImage([data.image]); }
    catch { fail('画像を取得できません。画像を再添付してください。'); }
  }
  const result = await submitMaterial(env.DB, draft.material_id, () => services.sendForApproval(env, {
    id: draft.material_id, author: i.member.user.id, content: data.body, imageFile, eventId: event.id,
    kind: null, preview: true, v2: true, scheduleRule: rule
  }));
  if (result.error) fail(result.error);
  return { content: result.duplicate ? 'この素材は申請済みです。' : `「${event.name}」の投稿案を承認チャンネルへ送りました。`, components: [back(event.id)] };
}

async function handle(i, env, services, op, id, extra, detail) {
  const db = env.DB;
  if (op === 'events') {
    await services.eventsTable(db);
    return events(db, Number(id || 0));
  }
  if (op === 'event' || op === 'channel') await setup(db);
  const owner = i.member.user.id;
  const selected = i.data.values?.[0];
  const usesDraft = ['edit','remove','dismiss','confirm','auto','fixed','count','submit'].includes(op) ||
    scheduleMenus.includes(op) || scheduleChoices.includes(op) || (op.startsWith('save-') && op !== 'save-request');
  let draft;
  if (usesDraft) {
    draft = await db.prepare('SELECT * FROM publicity_drafts WHERE id=? AND owner_id=? AND channel_id=? AND expires>?')
      .bind(id,owner,i.channel_id,Date.now()).first();
    if (!draft) fail('プレビューの期限が切れました。素材一覧から開き直してください。');
  }
  const eventId = draft?.event_id ?? (op === 'event' ? selected : id);
  if (!numeric(eventId)) fail('イベントを選び直してください。');
  const event = await db.prepare(`SELECT e.*,c.channel_id FROM events e LEFT JOIN publicity_channels c ON c.event_id=e.id
    WHERE e.id=?`).bind(eventId).first();
  if (!event) fail('イベントが見つかりません。');
  const usesDefault = !event.channel_id;
  event.channel_id ||= defaultPublicityChannel(env);
  if (op === 'event') {
    const current = event.channel_id ? `現在の広報チャンネル　<#${event.channel_id}>${usesDefault ? '（承認チャンネル）' : ''}` : '広報チャンネルは未設定です。';
    return { content: `**${event.name}**\n${current}\n通知先を変更する場合は、Botが閲覧・送信できるチャンネルを選んでください。選択先に広報パネルを設置します。`,
      components: [row({ type: 8, custom_id: 'pr:channel:' + event.id, channel_types: [0], placeholder: '広報チャンネルを選択' }),
        ...(event.channel_id === i.channel_id ? [controls(event)] : event.channel_id ? [row({
          type: 2, style: 5, label: '広報チャンネルを開く', url: `https://discord.com/channels/${i.guild_id}/${event.channel_id}`
        })] : [])] };
  }
  if (op === 'channel') return configure(i, env, event, selected);
  if (event.channel_id !== i.channel_id) fail('現在の広報チャンネルから操作してください。');
  if (op === 'edit') return { modal: modal(op,id,JSON.parse(draft.data)) };
  if (op === 'save-request') {
    const fields = modalFields(i.data.components);
    const deadline = parseDate(fields.deadline);
    if (!fields.title || !(Date.parse(deadline) > Date.now())) fail('募集内容と未来の締切を確認してください。' + dateHint);
    await announce(env, '【' + event.name + '】' + fields.title, deadline, i.id, event.id);
    return { content: '素材受付チャンネルに募集を送りました。', components: [controls(event)] };
  }
  await requestTables(db);
  await materialsTable(db);
  if (op === 'requests') {
    const page = Number(extra || 0);
    const { results } = await db.prepare(`SELECT a.*, COUNT(r.material_id) AS total FROM request_events q
      JOIN material_requests a ON a.id=q.request_id LEFT JOIN material_responses r ON r.request_id=a.id
      WHERE q.event_id=? GROUP BY a.id ORDER BY a.deadline DESC LIMIT 4 OFFSET ?`).bind(event.id,page*3).all();
    const components = [];
    const lines = results.slice(0,3).map((a,index) => {
      const open = !a.closed && Date.parse(a.deadline) > Date.now();
      if (open) components.push(row(action('close', event.id + ':' + a.id, (index+1) + ' を締め切る')));
      return `${index+1}. ${a.title}\n${displayTime(a.deadline)} JST ｜ ${a.total}件 ｜ ${open ? '募集中' : '締切済み'}`;
    });
    const nav = [];
    if (page) nav.push(action('requests', event.id + ':' + (page-1), '前へ'));
    if (results.length > 3) nav.push(action('requests', event.id + ':' + (page+1), '次へ'));
    if (nav.length) components.push(row(...nav));
    return { content: lines.join('\n\n') || '募集はまだありません。', components: [...components,controls(event)] };
  }
  if (op === 'close') {
    await db.prepare(`UPDATE material_requests SET closed=1 WHERE id=? AND id IN
      (SELECT request_id FROM request_events WHERE event_id=?)`).bind(extra,event.id).run();
    return { content: '募集を締め切りました。', components: [controls(event)] };
  }
  if (op === 'inbox') return inbox(db,event,Number(extra || 0));
  const materialId = draft?.material_id ?? (op === 'pick' ? selected : extra);
  const material = await db.prepare(`SELECT m.* ${source} AND m.id=?`).bind(event.id,materialId).first();
  if (!material) fail('処理済みか別のイベントの素材です。素材一覧を更新してください。');
  const data = draft ? JSON.parse(draft.data) : { body: material.content, date: event.event_date };
  if (scheduleMenus.includes(op)) return scheduleMenu(op,id,event,data,extra,selected);
  if (!draft && material.has_image) {
    try { data.image = (await materialImageUrls(env,services,material))[0]; }
    catch { data.missing = true; }
  }
  if (op === 'dismiss') return { content: '見送りを確定すると、提出者に通知されます。', components: [
    row(action('confirm',id,'見送りを確定',4)),back(event.id)] };
  if (op === 'confirm') {
    const changed = await db.prepare("UPDATE materials SET status='dismissed' WHERE id=? AND status='new' AND account='main' RETURNING id")
      .bind(materialId).first();
    if (!changed) fail('処理済みです。');
    await notifyAuthor(env,materialId,'今回は掲載を見送りました。ご協力ありがとうございました。');
    return { content: '素材を見送りました。', components: [back(event.id)] };
  }
  if (op === 'submit') return submit(i,env,services,event,draft,data);
  if (op === 'remove') {
    delete data.image;
    delete data.missing;
  }
  if (op === 'save-edit') {
    const fields = modalFields(i.data.components);
    data.body = fields.body || '';
    if (fields.image) {
      const image = i.data.resolved?.attachments?.[fields.image];
      const issue = services.attachmentImageError(image);
      if (issue) fail(issue[1]);
      data.image = services.discordImageUrl(image.url);
      if (!data.image) fail('画像を再添付してください。');
      delete data.missing;
    }
  }
  if (['save-auto','save-fixed','save-count',...scheduleChoices].includes(op)) {
    try {
      let mode = op.slice(5);
      let fields = modalFields(i.data.components);
      if (op === 'pick-minute') {
        mode = 'fixed';
        fields = { fixed: `${extra}:${selected || detail}` };
      } else if (op === 'auto-preset') {
        if (!['1','3'].includes(extra)) fail('期間を選び直してください。');
        mode = 'auto';
        fields = { duration: Number(extra) };
      } else if (op === 'count-preset') {
        mode = 'count';
        fields = { days: extra };
      }
      Object.assign(data,await plan(mode,fields,event,env,services));
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      return preview(event,id,{ ...data, rule: null, plan: '' },error.message);
    }
    data.date = event.event_date;
  }
  // Immutable snapshots keep the submitted text identical to the selected preview.
  await db.batch([
    db.prepare('DELETE FROM publicity_drafts WHERE expires<=?').bind(Date.now()),
    db.prepare('INSERT INTO publicity_drafts VALUES (?,?,?,?,?,?,?)')
      .bind(i.id,event.id,materialId,owner,i.channel_id,JSON.stringify(data),Date.now()+3600000)
  ]);
  return preview(event,i.id,data, !draft ? `提出者 <@${material.author_id}>　[元の素材](https://discord.com/channels/${i.guild_id}/${material.channel_id}/${material.id})` : '');
}

export async function publicity(i,env,ctx,services) {
  const [,op,id,extra,detail] = i.data.custom_id.split(':');
  const privateReply = content => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
  const role = env.DISCORD_WEB_MANAGER_ROLE_ID?.trim() || env.DISCORD_APPROVER_ROLE_ID;
  if (!role || !i.member?.roles?.includes(role)) return privateReply('広報担当ロールが必要です。');
  const errorMessage = error => {
    if (error instanceof AdminError) return error.message;
    console.error('Publicity action failed',op,error.name);
    return '処理結果を確認できません。素材一覧と承認チャンネルを確認してください。';
  };
  if (['request','auto','fixed','count'].includes(op)) return { type: 9, data: modal(op,id) };
  if (op === 'edit') {
    try {
      const result = await handle(i,env,services,op,id,extra);
      return { type: 9, data: result.modal };
    } catch (error) { return privateReply(errorMessage(error)); }
  }
  ctx.waitUntil(handle(i,env,services,op,id,extra,detail)
    .catch(error => ({ content: errorMessage(error) }))
    .then(payload => services.editMessage(i,payload))
    .catch(error => console.warn('Publicity reply failed',error.name)));
  return { type: 5, data: { flags: 64 } };
}
