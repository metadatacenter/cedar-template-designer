import {test, expect} from '@playwright/test';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import model from 'cedar-model-typescript-library';
import {host} from './host-fixture.mjs';

// These cases run the real designer rather than the stand-in, because the link from a server finding
// to its control depends on the designer mapping the finding and on when the host reads its report.
const {CedarBuilders, CedarWriters} = model;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BUNDLE = resolve(ROOT, process.env.CEDAR_CED_BUNDLE ?? 'node_modules/cedar-embeddable-designer/cedar-embeddable-designer.js');
const ITEM = '5f0d8c3e-2b7a-4c1e-9d6f-3a8b7c2e1f40';
const MESSAGE = 'Review this retained draft';

function artifact(kind) {
  const builder = kind === 'template' ? CedarBuilders.templateBuilder() : kind === 'element' ? CedarBuilders.templateElementBuilder() : CedarBuilders.textFieldBuilder();
  const value = builder.withSchemaName('Study').withDescription('Study schema').build();
  const source = CedarWriters.json().getStrict().getWriterForArtifact(value).getAsJsonNode(value);
  source['@id'] = `https://repo.designer.test/${kind === 'template' ? 'templates' : kind === 'element' ? 'template-elements' : 'template-fields'}/${ITEM}`;
  return source;
}
// A standalone field shows its description on the Presentation tab.
async function description(page, kind) {
  await page.locator('#editor > *').waitFor();
  if (kind === 'field') await page.getByRole('tab', {name: 'Presentation', exact: true}).click();
  return page.getByPlaceholder(kind === 'field' ? 'Field description' : 'Add description...', {exact: true}).first();
}

for (const kind of ['template', 'element', 'field']) test(`a restored ${kind} draft offers its server finding as a link to the rejected control`, async ({page}) => {
  const server = await host(page, kind, 'edit', true, {designerBundle: BUNDLE, loadedArtifact: artifact(kind), item: ITEM});
  await (await description(page, kind)).fill('Rejected draft');
  server.failure = {status: 400, json: {objects: {validationReport: {errors: [{location: '/schema:description', message: MESSAGE}]}}}};
  await page.locator('#save').click();
  await expect(page.locator('#server-issues')).toBeVisible();
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  await page.locator('#restore-draft').click();
  const input = await description(page, kind);
  await expect(input).toHaveValue('Rejected draft');
  await page.locator('#server-issues summary').click();
  await page.locator('#server-issues-list').getByRole('button', {name: new RegExp(MESSAGE)}).click();
  await expect(input).toBeFocused();
  expect(server.writes).toHaveLength(1);
});
