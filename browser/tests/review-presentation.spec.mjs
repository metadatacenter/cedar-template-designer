import {test, expect} from '@playwright/test';
import model from 'cedar-model-typescript-library';
import {host, text} from './host-fixture.mjs';

const {CedarBuilders, CedarWriters} = model;
const item = '5f0d8c3e-2b7a-4c1e-9d6f-3a8b7c2e1f40';
function artifact(withElement = false) {
  let template = CedarBuilders.templateBuilder().withSchemaName('Study').withDescription('Study schema').build();
  const field = CedarBuilders.textFieldBuilder().withSchemaName('Value').withDescription('Value schema').build();
  template = template.withChild(field, field.createDeploymentBuilder('Value').withIri('urn:test:value').build());
  if (withElement) {
    const element = CedarBuilders.templateElementBuilder().withSchemaName('Section').withDescription('Section schema').build();
    template = template.withChild(element, element.createDeploymentBuilder('Section').withIri('urn:test:section').build());
  }
  const value = CedarWriters.json().getStrict().getWriterForArtifact(template).getAsJsonNode(template);
  value['@id'] = `https://repo.designer.test/templates/${item}`;
  return value;
}

for (const language of ['en', 'hu']) {
  test(`server findings identify their inclusion in the real Designer summary (${language})`, async ({page}, info) => {
    await page.setViewportSize({width: 375, height: 667});
    const server = await host(page, 'template', 'edit', true, {shared: true, language, item, loadedArtifact: artifact()});
    await expect(page.locator('#server-issues')).toBeHidden();
    server.failure = {status: 400, json: {objects: {validationReport: {errors: [{location: '/schema:description', message: 'Describe this study before saving it.'}]}}}};
    await page.locator('#save').click();
    await expect(page.locator('#server-issues-title')).toHaveText(
      text(language, 'Message.ServerFindingsOne', {count: 1}) + ' ' + text(language, 'Message.ServerFindingsIncluded'));
    await expect(page.locator('app-validation-summary')).toBeVisible();
    await page.locator('#server-issues summary').click();
    await expect(page.locator('#server-issues-list')).toContainText('/schema:description: Describe this study before saving it.');
    await expect(page.locator('#save')).toBeDisabled();
    await page.screenshot({path: info.outputPath('shared-validation.png')});
  });
}

test.describe('touch validation feedback', () => {
  test.use({hasTouch: true, viewport: {width: 375, height: 667}});
  test.skip(({browserName}) => browserName === 'firefox', 'Touch profiles use Chromium and WebKit');
  test('a failed Save tap leaves the failure message unobscured', async ({page}, info) => {
    const server = await host(page, 'template', 'edit', true, {shared: true, item, loadedArtifact: artifact()});
    server.failure = {status: 400, json: {objects: {validationReport: {errors: [
      {location: '/schema:description', message: 'Describe this study before saving it.'},
    ]}}}};
    await page.locator('#save').tap();
    await expect(page.locator('#save')).toBeDisabled();
    await expect(page.locator('#message')).toContainText('Your edits have been kept');
    await expect(page.getByRole('tooltip')).toBeHidden();
    await expect(page.locator('app-validation-summary')).toBeVisible();
    await page.screenshot({path: info.outputPath('touch-save-failure.png')});
  });
});

for (const kind of ['template', 'element', 'field']) {
  test(`short 400%-zoom viewport scrolls the whole page for ${kind} authoring`, async ({page}) => {
    await page.setViewportSize({width: 360, height: 180});
    const loaded = kind === 'template' ? artifact() : undefined;
    await host(page, kind, kind === 'template' ? 'edit' : 'create', true, {
      shared: true,
      language: 'en',
      ...(loaded ? {item, loadedArtifact: loaded} : {}),
    });
    const metrics = await page.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      editorHeight: Math.round(document.querySelector('#editor')?.getBoundingClientRect().height ?? 0),
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    expect(metrics.editorHeight).toBeGreaterThan(100);
  });
}
