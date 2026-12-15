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
    result.textContent = '空き枠を確認中…';
    try {
      const response = await fetch('/admin/slots?' + new URLSearchParams({
        account: account.value, start_at: start.value, end_at: end.value
      }));
      const data = await response.json();
      if (request !== sequence) return;
      submit.disabled = !data.slot;
      result.textContent = data.issue || '最初の候補　' + new Date(data.slot).toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short'
      }) + ' JST（承認時に再確認します）';
    } catch {
      if (request === sequence) result.textContent = '空き枠を確認できません。再確認してください。';
    }
  }
  document.querySelector('#check-slot').addEventListener('click', checkSlot);
  for (const input of [start, end, account]) input.addEventListener('input', updateSchedule);
  function updateSchedule() {
    sequence++;
    clearTimeout(timer);
    slots.hidden = scheduleMode.value !== 'auto';
    result.textContent = '';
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
  text.addEventListener('input', updatePreview);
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
