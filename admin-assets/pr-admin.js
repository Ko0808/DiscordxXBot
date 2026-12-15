document.querySelector('.notice[role="alert"]')?.focus();
const form = document.querySelector('#compose');
if (form) {
  const text = document.querySelector('#compose-text');
  const image = document.querySelector('#compose-image');
  const account = document.querySelector('#account');
  const count = document.querySelector('#length');
  const removeImage = form.querySelector('[name="remove_image"]');
  const previewImage = document.querySelector('#preview-image');
  const originalImage = previewImage.getAttribute('src');
  const scheduleMode = form.querySelector('[name="schedule_mode"]');
  const slots = document.querySelector('#slot-panel');
  const result = document.querySelector('#slot-result');
  const start = form.elements.start_at;
  const end = form.elements.end_at;
  const submit = form.querySelector('button[type="submit"]');
  const time = document.querySelector('#preview-time');
  const quick = document.querySelector('#quick-range');
  const fields = form.elements;
  const jst = ms => new Date(ms + 9 * 3600000).toISOString().slice(0, 16);
  for (const button of quick.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const now = Date.now();
      start.value = jst(now);
      end.value = jst(now + Number(button.dataset.range) * 86400000);
      updateSchedule();
    });
  }
  let sequence = 0;
  let timer;
  async function checkSlot() {
    clearTimeout(timer);
    const request = ++sequence;
    if (!start.value || !end.value) {
      result.textContent = '開始日時と期限を指定してください。';
      return;
    }
    submit.disabled = true;
    time.textContent = result.textContent = '空き枠を確認中…';
    try {
      const response = await fetch('/admin/slots?' + new URLSearchParams({
        account: account.value, start_at: start.value, end_at: end.value
      }));
      const data = await response.json();
      if (request !== sequence) return;
      submit.disabled = !data.slot;
      result.classList.toggle('problem', !data.slot);
      time.textContent = data.slot ? '公開候補　' + jst(Date.parse(data.slot)).replace('T', ' ') + ' JST' : '予約条件を見直してください。';
      result.textContent = data.issue || '最初の候補　' + new Date(data.slot).toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short'
      }) + ' JST（承認時に再確認します）';
    } catch {
      if (request === sequence) time.textContent = result.textContent = '空き枠を確認できません。再確認してください。';
    }
  }
  document.querySelector('#check-slot').addEventListener('click', checkSlot);
  for (const input of [start, end, account, fields.fixed_at, fields.days_before, fields.event]) input.addEventListener('input', updateSchedule);
  function updateSchedule() {
    sequence++;
    clearTimeout(timer);
    slots.hidden = scheduleMode.value !== 'auto';
    quick.hidden = slots.hidden;
    result.classList.remove('problem');
    result.textContent = start.value && end.value ? '' : '開始日時と期限を入力するか、期間を選んでください。';
    time.textContent = '公開期間を選んでください。';
    if (scheduleMode.value === 'fixed') time.textContent = fields.fixed_at.value
      ? '公開予定　' + fields.fixed_at.value.replace('T', ' ') + ' JST' : '公開日時を指定してください。';
    fields.event.required = scheduleMode.value === 'countdown';
    if (fields.event.required) time.textContent = fields.event.value && fields.days_before.value
      ? fields.event.selectedOptions[0].text + ' の' + fields.days_before.value + '日前 18:00 JST'
      : '対象イベントと開催何日前かを指定してください。';
    submit.disabled = !slots.hidden;
    if (!slots.hidden && start.value && end.value) timer = setTimeout(checkSlot, 500);
    for (const group of form.querySelectorAll('[data-schedule]')) {
      group.hidden = group.dataset.schedule !== scheduleMode.value;
      const input = group.querySelector('input');
      input.required = !group.hidden;
      input.disabled = group.hidden;
    }
  }
  scheduleMode.addEventListener('change', updateSchedule);
  updateSchedule();
  let previewUrl;
  let lastChecked;

  function updatePreview() {
    document.querySelector('#preview-text').textContent = text.value.trim() || '入力した本文がここに表示されます。';
    document.querySelector('#preview-account').textContent = account.value === 'sub' ? 'サブ' : 'メイン';
  }
  async function countText() {
    const content = text.value.trim();
    if (content === lastChecked) return;
    try {
      const result = await fetch('/admin/length', { method: 'POST', body: new URLSearchParams({ content }) });
      if (!result.ok) return;
      const data = await result.json();
      if (text.value.trim() !== content) return;
      lastChecked = content;
      count.textContent = `Xの文字数 ${data.weightedLength} / 280${content && !data.valid ? ' ・本文を確認してください' : ''}`;
    } catch {
      count.textContent = '送信時にXの文字数を確認します。';
    }
  }
  let countTimer;
  text.addEventListener('input', () => {
    updatePreview();
    clearTimeout(countTimer);
    countTimer = setTimeout(countText, 600);
  });
  const apply = document.querySelector('#apply-template');
  apply?.addEventListener('click', async () => {
    const status = document.querySelector('#template-result');
    const kind = document.querySelector('#template-kind').value;
    const event = fields.event.value;
    apply.disabled = true;
    status.textContent = '読み込み中…';
    try {
      const response = await fetch('/admin/template-text?' + new URLSearchParams({ kind, event }));
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (fields.event.value !== event || document.querySelector('#template-kind').value !== kind) {
        status.textContent = '選択が変わりました。もう一度反映してください。';
        return;
      }
      if (text.value.trim() && !window.confirm('入力中の本文をテンプレートで置き換えますか？')) {
        status.textContent = '元の本文を残しました。';
        return;
      }
      text.value = data.content;
      fields.kind.value = kind;
      updatePreview();
      countText();
      status.textContent = '本文に反映しました。';
      text.focus();
    } catch {
      status.textContent = '読み込めませんでした。本文は変更していません。';
    } finally { apply.disabled = false; }
  });
  text.addEventListener('blur', countText);
  account.addEventListener('change', updatePreview);
  function updateImage() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    const file = image.files[0];
    if (file) {
      previewUrl = URL.createObjectURL(file);
      previewImage.src = previewUrl;
      previewImage.hidden = false;
    } else if (originalImage && !removeImage?.checked) {
      previewImage.src = originalImage;
      previewImage.hidden = false;
    } else {
      previewImage.hidden = true;
      previewImage.removeAttribute('src');
    }
  }
  image.addEventListener('change', updateImage);
  removeImage?.addEventListener('change', updateImage);
  countText();
}

for (const form of document.querySelectorAll('form[data-confirm]')) {
  form.addEventListener('submit', event => {
    if (!window.confirm(form.dataset.confirm)) event.preventDefault();
  });
}
