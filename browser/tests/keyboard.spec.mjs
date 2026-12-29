import {test, expect} from '@playwright/test';
import {host, edit, text} from './host-fixture.mjs';

const COMMAND = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';
const newVersion = {impact: {canBeUpdated: false, numberOfInstances: 3, oldVersion: '0.0.1'}, savedId: 'new-draft'};
/** Give the stand-in designer a box in its own tree, as the real one has. */
const addBox = page => page.locator('#editor > *').evaluate(designer => {
  const root = designer.shadowRoot ?? designer.attachShadow({mode: 'open'});
  root.innerHTML = '<input id="box">';root.getElementById('box').focus();
});
const boxFocused = page => page.locator('#editor > *').evaluate(designer => designer.shadowRoot?.activeElement?.id === 'box');

test('the version question starts on Keep editing, so Enter keeps the work', async ({page}) => {
  const state = await host(page, 'template', 'edit', true, newVersion);
  await edit(page, 'Unsaved work');
  await page.locator('#save').click();
  await expect(page.locator('#version-dialog button[value=cancel]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#version-dialog')).toBeHidden();
  await expect(page.locator('#message')).toHaveText(text('en', 'Message.ChangesKept'));
  expect(await page.locator('#editor > *').evaluate(designer => designer.currentArtifact['schema:name'])).toBe('Unsaved work');
  await expect(page.locator('#state')).toHaveText('Modified');
  expect(state.writes).toHaveLength(0);
});

test('Save keeps the keyboard', async ({page}) => {
  await host(page);
  await edit(page);
  await page.locator('#save').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#state')).toHaveText('Saved');
  await expect(page.locator('#save')).toBeFocused();
});

test('the save shortcut saves and leaves the keyboard where it was', async ({page}) => {
  const state = await host(page);
  await addBox(page);await edit(page);
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#state')).toHaveText('Saved');
  expect(state.writes).toHaveLength(1);
  expect(await boxFocused(page)).toBe(true);
});

test('the save shortcut commits what is being typed', async ({page}) => {
  const state = await host(page);
  await addBox(page);
  await page.locator('#editor > *').evaluate(designer => designer.shadowRoot.getElementById('box').addEventListener('change', event => {
    designer.currentArtifact['schema:name'] = event.target.value;designer.dispatchEvent(new CustomEvent('artifactChange'));
  }));
  await page.keyboard.type('Typed');
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#state')).toHaveText('Saved');
  expect(state.writes[0].body['schema:name']).toBe('Typed');
});

test('the save shortcut says why nothing was saved until it can be', async ({page}) => {
  const state = await host(page, 'template', 'create');
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#message')).toHaveText(text('en', 'Error.NameRequired.template'));
  await edit(page, 'Named', {severity: 'error', shown: true});
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#message')).toHaveText(text('en', 'Header.SaveBlocked'));
  await edit(page, 'Named');
  await expect(page.locator('#message')).toHaveText('');
  expect(state.writes).toHaveLength(0);
});

for (const [label, open] of [
  ['the page', () => document.getElementById('confirm-dialog').showModal()],
  ['the designer', () => {
    const root = document.querySelector('#editor > *').shadowRoot;const dialog = document.createElement('dialog');root.append(dialog);dialog.showModal();
  }],
]) test(`the save shortcut does nothing behind a dialog of ${label}`, async ({page}) => {
  const state = await host(page);
  await addBox(page);await edit(page);
  await page.evaluate(open);
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#state')).toHaveText('Modified');
  expect(state.writes).toHaveLength(0);
});

test('a read-only artifact ignores the save shortcut', async ({page}) => {
  const state = await host(page, 'template', 'edit', false);
  const notice = await page.locator('#message').textContent();
  await page.keyboard.press(COMMAND);
  await expect(page.locator('#message')).toHaveText(notice);
  expect(state.writes).toHaveLength(0);
});

for (const kind of ['template', 'element', 'field'])
  test(`the ${kind} tab follows the artifact name while its heading identifies the designer`, async ({page}) => {
    await host(page, kind);
    const title = text('en', `Page.Titles.${kind}`);
    const heading = page.getByRole('heading', {level: 1});
    const headingText = text('en', `Header.Title.${kind}`);
    await expect(page).toHaveTitle(`Opened – ${title}`);
    await expect(heading).toHaveText(headingText);
    await edit(page, 'Renamed');
    await expect(page).toHaveTitle(`Renamed – ${title}`);
    await expect(heading).toHaveText(headingText);
    await edit(page, '   ');
    await expect(page).toHaveTitle(title);
    await expect(heading).toHaveText(headingText);
  });
