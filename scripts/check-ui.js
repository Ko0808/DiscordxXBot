import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calendar, compose, materialsPage, page, postDetail, postsPage } from '../worker/admin-view.js';

// Use isolated Chrome and intercept all traffic. No account or remote writes.
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const user = { manager: true, approver: true, name: '広報担当' };
const post = { id: '22', status: 'pending', account: 'main', content: '文化祭まであと3日！', error: '投稿期限までに空き枠がありません。' };
const events = [{ id: '8', name: '文化祭', event_date: '2030-10-10', location: '大ホール' }];
const pages = {
  events: calendar({ month: '2030-10', today: '2030-10-01', events, canManage: true, counts: { waiting: 1, queued: 0, issue: 1, materials: 1 }, recent: [post] }),
  materials: materialsPage([{ id: '1', content: '会場写真', status: 'new', author_id: '12' }], [], '1'),
  compose: compose({ id: '2', account: 'main', content: '', events }),
  posts: postsPage([post], '', 0),
  review: postDetail({ revisions: [], post, user, events: [] }),
  approve: postDetail({ revisions: [], post: { ...post, error: null }, review: {}, user, events })
};
try {
  const tab = await browser.newPage({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const failures = [];
  tab.setDefaultTimeout(4000);
  tab.on('pageerror', e => failures.push(e.message));
  await tab.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://preview.test') return route.abort();
    const key = url.pathname.slice(1);
    if (Object.hasOwn(pages, key)) {
      const response = page({ user, title: key, tab: key, main: pages[key] });
      return route.fulfill({ headers: Object.fromEntries(response.headers), body: await response.text() });
    }
    if (['pr-admin.css', 'pr-admin.js'].includes(key)) return route.fulfill({
      contentType: key.endsWith('js') ? 'application/javascript' : 'text/css',
      body: readFileSync(new URL('../admin-assets/' + key, import.meta.url))
    });
    if (key === 'admin/template-text') return route.fulfill({ json: { content: '文化祭のお知らせ' } });
    if (key === 'admin/length') return route.fulfill({ json: { valid: true, weightedLength: 12 } });
    if (key === 'admin/slots') return route.fulfill({ json: url.searchParams.get('end_at')?.endsWith('20:30')
      ? { issue: post.error } : { slot: '2030-10-01T12:00:00Z' } });
    return route.abort();
  });
  for (const width of [320, 390, 768, 1280]) {
    await tab.setViewportSize({ width, height: 844 });
    for (const key of Object.keys(pages)) {
      await tab.goto('https://preview.test/' + key);
      if (key === 'materials') await tab.locator('summary').click();
      if (key === 'review' || key === 'approve') {
        assert.equal(await tab.locator('[value=approve]').count(), key === 'approve' ? 1 : 0);
        await tab.getByText('差し戻す', { exact: true }).click();
        assert.ok(await tab.locator('[value=reject]').isVisible());
        assert.equal(await tab.locator('details form [value=approve]').count(), 0);
      }
      const extra = await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (extra) failures.push(width + ' ' + key + ' horizontal overflow ' + extra);
      assert.equal(await tab.locator('select[name=account]').count(), 0);
      if (key !== 'compose') continue;
      if (await tab.locator('[name=event]').count() !== 1) failures.push('Duplicate event field');
      const submit = tab.locator('#compose button[type=submit]');
      if (width < 500 && (await submit.boundingBox()).y < (await tab.locator('#preview-title').boundingBox()).y)
        failures.push('Submit before preview');
      await tab.locator('#compose-text').fill('広報テスト');
      assert.equal(await tab.locator('#preview-text').innerText(), '広報テスト');
      await tab.locator('[name=start_at]').fill('2030-10-01T20:10');
      await tab.locator('[name=end_at]').fill('2030-10-01T20:30');
      await tab.getByText(post.error, { exact: true }).waitFor();
      assert.ok(await submit.isDisabled());
      await tab.locator('[name=end_at]').fill('2030-10-01T22:00');
      await tab.locator('#slot-result').getByText(/21:00/).waitFor();
      assert.ok(await submit.isEnabled());
      await tab.locator('[name=schedule_mode]').selectOption('fixed');
      assert.ok(await tab.locator('#slot-panel').isHidden());
      await tab.locator('[name=fixed_at]').fill('2030-10-01T20:30');
      await tab.locator('.template-picker summary').click();
      tab.once('dialog', dialog => dialog.dismiss());
      await tab.locator('#apply-template').click();
      await tab.getByText('元の本文を残しました。').waitFor();
      assert.equal(await tab.locator('#compose-text').inputValue(), '広報テスト');
      tab.once('dialog', dialog => dialog.accept());
      await tab.locator('#apply-template').click();
      await tab.getByText('本文に反映しました。').waitFor();
      assert.equal(await tab.locator('#compose-text').inputValue(), '文化祭のお知らせ');
      assert.equal(await tab.locator('[name=fixed_at]').inputValue(), '2030-10-01T20:30');
      await tab.locator('[name=schedule_mode]').selectOption('auto');
      await tab.locator('[data-range="1"]').click();
      assert.equal(await tab.evaluate(() => document.querySelector('[name=end_at]').valueAsNumber -
        document.querySelector('[name=start_at]').valueAsNumber), 86400000);
    }
  }
  assert.deepEqual(failures, []);
  console.log('UI checks passed at 320, 390, 768 and 1280px');
} finally {
  await browser.close();
}
