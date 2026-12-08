const form = document.querySelector('#compose');
if (form) {
  const text = document.querySelector('#compose-text');
  const image = document.querySelector('#compose-image');
  const account = document.querySelector('#account');
  const count = document.querySelector('#length');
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
  image.addEventListener('change', () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    const preview = document.querySelector('#preview-image');
    const file = image.files[0];
    preview.hidden = !file;
    if (file) {
      previewUrl = URL.createObjectURL(file);
      preview.src = previewUrl;
    } else {
      preview.removeAttribute('src');
    }
  });
  countText();
}

for (const form of document.querySelectorAll('form[data-confirm]')) {
  form.addEventListener('submit', event => {
    if (!window.confirm(form.dataset.confirm)) event.preventDefault();
  });
}
