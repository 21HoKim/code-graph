/**
 * The CodeGraph sidebar (src/webview/home.ts): the folder box lists the folders inside the one typed, narrows as
 * you type, and shows a folder alone; the actions send what they name; an untrusted workspace gets a note instead
 * of Verify and Run. Run with the other browser tests (see behavior.spec.ts for how), on every pull request.
 */
import { expect, test, type Page } from '@playwright/test';
import { openHome, sent } from './home.mjs';

let errors: string[] = [];

test.use({ viewport: { width: 300, height: 760 } });

test.afterEach(() => {
  expect(errors, 'the page threw or logged an error').toEqual([]);
});

const rows = (page: Page) => page.locator('.folders .row:not(.up)');
const names = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path));

test('lists the top folders, then the folders inside the one typed', async ({ page }) => {
  errors = await openHome(page);
  await expect(page.locator('.list-title')).toHaveText('Top folders');
  expect(await names(page)).toEqual(['docs', 'src', 'tests', 'tools']);
  await page.locator('.box input').fill('src/net');
  await expect(page.locator('.list-title')).toHaveText('Inside src/net');
  expect(await names(page)).toEqual(['src/net/http', 'src/net/tcp']);
  // a click on a folder walks into it; the row above goes back up
  await rows(page).first().click();
  await expect(page.locator('.box input')).toHaveValue('src/net/http');
  await page.locator('.folders .row.up').click();
  await expect(page.locator('.box input')).toHaveValue('src/net');
});

test('narrows the list as you type, and Enter shows the folder picked with the arrows', async ({ page }) => {
  errors = await openHome(page);
  const input = page.locator('.box input');
  await input.fill('ht');
  await expect(page.locator('.list-title')).toHaveText('Matching folders');
  expect(await names(page)).toEqual(['src/net/http']);
  await input.fill('net');
  // shortest first: the folder itself, then what is inside it
  expect(await names(page)).toEqual(['src/net', 'src/net/tcp', 'src/net/http']);
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(page.locator('.folders .row.active')).toHaveAttribute('data-path', 'src/net/tcp');
  await input.press('Enter');
  expect(await sent(page)).toEqual([{ type: 'showFolder', path: 'src/net/tcp' }]);
});

test('shows a typed path as the workspace spells it, and says when it holds no source', async ({ page }) => {
  errors = await openHome(page);
  const input = page.locator('.box input');
  await input.fill('./src\\core/');
  await page.locator('[data-role=show]').click();
  await input.fill('nowhere');
  await input.press('Enter');
  await expect(page.locator('.note')).toHaveText('No source files in nowhere.');
  await page.locator('[data-role=whole]').click();
  expect(await sent(page)).toEqual([
    { type: 'showFolder', path: 'src/core' },
    { type: 'showFolder', path: '' },
  ]);
  await expect(page.locator('.note')).toHaveText('');
});

test('a folder picked in the dialog is shown, one outside the workspace is refused', async ({ page }) => {
  errors = await openHome(page);
  await page.locator('[data-role=browse]').click();
  await page.evaluate(() => (window as unknown as { host(m: unknown): void }).host({ type: 'picked', path: 'tools' }));
  await expect(page.locator('.box input')).toHaveValue('tools');
  await page.evaluate(() => (window as unknown as { host(m: unknown): void }).host({ type: 'picked' }));
  await expect(page.locator('.note')).toHaveText('That folder is outside the workspace.');
  expect(await sent(page)).toEqual([{ type: 'browse' }, { type: 'showFolder', path: 'tools' }]);
});

test('each action sends what it names; Compose only with a Compose file', async ({ page }) => {
  errors = await openHome(page);
  await expect(page.locator('[data-action=runCompose]')).toHaveCount(0);
  await page.evaluate(() =>
    (window as unknown as { host(m: unknown): void }).host({ type: 'state', lang: 'en', trusted: true, compose: true, folders: [] }),
  );
  await expect(page.locator('.list-title')).toHaveText('No folder holds source files.');
  for (const a of ['open', 'verify', 'runTrace', 'runCompose']) await page.locator(`[data-action=${a}]`).click();
  expect(await sent(page)).toEqual(['open', 'verify', 'runTrace', 'runCompose'].map((action) => ({ type: 'action', action })));
});

test('an untrusted workspace gets a note and the trust button instead of Verify and Run', async ({ page }) => {
  errors = await openHome(page, { trusted: false, compose: true });
  await expect(page.locator('[data-action=verify], [data-action=runTrace], [data-action=runCompose]')).toHaveCount(0);
  await expect(page.locator('.runs .hint')).toContainText('trusted workspace');
});

test('Korean, and the list while the folders are being read', async ({ page }) => {
  errors = await openHome(page, { lang: 'ko', folders: null });
  await expect(page.locator('.list-title')).toHaveText('폴더 목록을 읽는 중입니다…');
  await expect(page.locator('[data-action=open]')).toHaveText('회로도 열기');
});
