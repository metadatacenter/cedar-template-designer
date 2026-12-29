import {test, expect} from '@playwright/test';
import {host, edit, text} from './host-fixture.mjs';

const name = page => page.locator('#editor > *').evaluate(designer => designer.currentArtifact['schema:name']);
const expired = route => route.request().method() === 'GET' ? route.fallback() : route.fulfill({status: 401, json: {message: 'Expired'}});

/** Open an artifact, edit it, and have its save refused because the session ended. */
async function refusedForSession(page, mode, options = {}) {
  const state = await host(page, 'template', mode, true, options);
  await page.route('**/api/templates/*', expired);
  await page.route('**/api/template-update-checks/*', route => route.fulfill({status: 401, json: {message: 'Expired'}}));
  await edit(page, 'Unsaved work');
  await page.locator('#save').click();
  await expect(page.locator('#message')).toHaveText(text('en', 'Error.SessionExpired'));
  await expect(page.locator('#sign-in-again')).toBeVisible();
  await expect(page.locator('#recheck-access')).toBeVisible();
  await expect(page.locator('#save')).toBeDisabled();
  return state;
}
async function sessionReturns(page) {
  await page.unroute('**/api/templates/*', expired);
  await page.unroute('**/api/template-update-checks/*');
}

for (const mode of ['edit', 'create'])
  test(`${mode}: signing in again keeps the unsaved work and allows Save`, async ({page}) => {
    const state = await refusedForSession(page, mode);
    await sessionReturns(page);
    const opened = page.waitForEvent('popup');
    await page.locator('#sign-in-again').click();
    const popup = await opened;
    await expect(page.locator('#message')).toHaveText(text('en', mode === 'edit' ? 'Message.AccessRestored' : 'Message.AccessRestoredNew'));
    await expect.poll(() => popup.isClosed()).toBe(true);
    expect(await page.evaluate(() => window.signInCalls)).toBeUndefined();
    expect(await name(page)).toBe('Unsaved work');
    await expect(page.locator('#state')).toHaveText('Modified');
    await expect(page.locator('#sign-in-again')).toBeHidden();await expect(page.locator('#recheck-access')).toBeHidden();
    await expect(page.locator('#save')).toBeFocused();
    expect(state.writes).toHaveLength(0);
    await page.keyboard.press('Enter');
    await expect(page.locator('#state')).toHaveText('Saved');
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].body['schema:name']).toBe('Unsaved work');
  });

test('a refused create can be checked again after signing in elsewhere', async ({page}) => {
  const state = await refusedForSession(page, 'create');
  state.allowed = false;
  await page.locator('#recheck-access').click();
  await expect(page.locator('#message')).toHaveText(text('en', 'Message.ReadOnlyFolder'));
  await expect(page.locator('#save')).toBeDisabled();
  state.allowed = true;await sessionReturns(page);
  await page.locator('#recheck-access').click();
  await expect(page.locator('#message')).toHaveText(text('en', 'Message.AccessRestoredNew'));
  await expect(page.locator('#save')).toBeFocused();
  await page.locator('#save').click();
  await expect(page.locator('#state')).toHaveText('Saved');
  expect(state.writes).toHaveLength(1);
});

test('the page says what it waits for while the sign-in window is open', async ({page}) => {
  await refusedForSession(page, 'edit', {holdSignInWindow: true});
  const opened = page.waitForEvent('popup');
  await page.locator('#sign-in-again').click();
  await opened;
  await expect(page.locator('#message')).toHaveText(text('en', 'SignIn.Waiting'));
  await expect(page.locator('#save')).toBeDisabled();
  expect(await name(page)).toBe('Unsaved work');
});

test('closing the window without signing in says so, and a later try still works', async ({page}) => {
  const state = await refusedForSession(page, 'edit', {holdSignInWindow: true});
  await page.evaluate(() => { window.testSession = {status: 'signed-out'}; });
  const first = page.waitForEvent('popup');
  await page.locator('#sign-in-again').click();
  await (await first).close();
  await expect(page.locator('#message')).toHaveText(text('en', 'SignIn.NotFinished'));
  await expect(page.locator('#save')).toBeDisabled();
  await sessionReturns(page);
  await page.evaluate(() => { window.testSession = {status: 'restored'}; });
  const second = page.waitForEvent('popup');
  await page.locator('#sign-in-again').click();
  await (await second).close();
  await expect(page.locator('#message')).toHaveText(text('en', 'Message.AccessRestored'));
  expect(await name(page)).toBe('Unsaved work');expect(state.writes).toHaveLength(0);
});

for (const [session, key] of [
  [{status: 'other-account', user: 'ana@example.org', other: 'ben@example.org'}, 'SignIn.OtherAccount'],
  [{status: 'signed-out'}, 'SignIn.NotFinished'],
]) test(`signing in as nobody or as someone else keeps saving blocked: ${session.status}`, async ({page}) => {
  const state = await refusedForSession(page, 'edit');
  await page.evaluate(session => { window.testSession = session; }, session);
  await page.locator('#sign-in-again').click();
  await expect(page.locator('#message')).toHaveText(text('en', key, session));
  await expect(page.locator('#save')).toBeDisabled();await expect(page.locator('#sign-in-again')).toBeVisible();
  expect(await name(page)).toBe('Unsaved work');expect(state.writes).toHaveLength(0);
});

test('a blocked window asks before signing in where the work is', async ({page}) => {
  await refusedForSession(page, 'edit');
  await page.evaluate(() => { window.open = () => null; });
  await page.locator('#sign-in-again').click();
  await expect(page.locator('#confirm-message')).toHaveText(text('en', 'SignIn.Blocked'));
  await expect(page.locator('#confirm-dialog button[value=cancel]')).toBeFocused();
  await page.locator('#confirm-dialog button[value=cancel]').click();
  expect(await page.evaluate(() => window.signInCalls)).toBeUndefined();
  expect(await name(page)).toBe('Unsaved work');
  await page.locator('#sign-in-again').click();
  await page.locator('#confirm-ok').click();
  await expect.poll(() => page.evaluate(() => window.signInCalls)).toBe(1);
});

test('the window says it can be closed when the browser keeps it open, in the person\'s language', async ({page}) => {
  await host(page, 'template', 'edit', true, {language: 'hu'});
  const other = await page.context().newPage();
  await other.route('**/i18n/hu.json', route => route.fulfill({json: {SignIn: {WindowDone: text('hu', 'SignIn.WindowDone')}, Page: {Title: text('hu', 'Page.Title')}}}));
  await other.addInitScript(() => { Object.defineProperty(navigator, 'languages', {get: () => ['hu']}); window.close = () => {}; });
  await other.goto(new URL('/signed-in.html', page.url()).href);
  await expect(other.locator('p')).toHaveText(text('hu', 'SignIn.WindowDone'));
});
