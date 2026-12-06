import {test,expect} from '@playwright/test';
import {host,edit,text} from './host-fixture.mjs';

// The host checks every save payload with CED's own validateArtifact() method and stages no separate
// schema-validation fallback script. An outdated designer without validateArtifact() is refused cleanly.
test('a designer checks every save payload through validateArtifact without fetching a separate validator',async({page})=>{
  const state=await host(page,'template','edit',true);
  const save=page.locator('#save');
  await edit(page,'Checked');await save.click();await expect(page.locator('#state')).toHaveText('Saved');
  expect(state.writes).toHaveLength(1);
  expect(state.validatorRequests??0).toBe(0);
  expect(await page.evaluate(()=>window.__designerValidations??0)).toBeGreaterThan(0);
});

test('an outdated designer without validateArtifact is refused instead of importing a fallback validator',async({page})=>{
  const state=await host(page,'template','edit',true,{designerValidates:false,brokenLoad:false});
  await expect(page.locator('#state')).toHaveText(text('en','State.LoadFailed'));
  await expect(page.locator('#message')).toContainText(text('en','Error.OutdatedBundle'));
  expect(state.validatorRequests??0).toBe(0);
});
