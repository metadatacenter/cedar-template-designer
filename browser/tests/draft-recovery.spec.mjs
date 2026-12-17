import {test, expect} from '@playwright/test';
import {host, edit, text} from './host-fixture.mjs';

for(const severity of ['errors','warnings'])test(`restoring a rejected draft retains server ${severity}`,async({page})=>{
  const server=await host(page);await edit(page,'Rejected name');
  server.failure={status:400,json:{objects:{validationReport:{[severity]:[{location:'/schema:name',message:'Review the name'}]}}}};
  await page.locator('#save').click();await expect(page.locator('#server-issues')).toBeVisible();
  page.on('dialog',dialog=>dialog.accept());await page.reload();await page.locator('#restore-draft').click();
  await expect(page.locator('#server-issues')).toBeVisible();await page.locator('#server-issues summary').click();
  await expect(page.locator('#server-issues-list')).toContainText('Review the name');
  if(severity==='errors')await expect(page.locator('#save')).toBeDisabled();
  else await expect(page.locator('#save')).toBeEnabled();
  expect(server.writes).toHaveLength(1);
  await edit(page,'Corrected name');await expect(page.locator('#server-issues')).toBeHidden();
  server.failure=null;await page.locator('#save').click();await expect(page.locator('#state')).toHaveText('Saved');
  expect(server.writes).toHaveLength(2);
});

for (const kind of ['template', 'element', 'field']) {
  for (const status of [null, 401, 403, 412, 503]) {
    test(`${kind} draft survives reload after ${status ?? 'editing'}`, async ({page}) => {
      const server = await host(page, kind);
      await expect(page.locator('#download-draft, #import-draft')).toHaveCount(0);
      await edit(page, 'Retained author work');
      if (status) {
        server.failure = {status, json:{message:'Refused'}};
        await page.locator('#save').click();
        // An access refusal can be lifted by Recheck access, so it blocks saving without asking for a reload.
        await expect(page.locator('#state')).toHaveText(text('en',status===503?'State.SaveUnconfirmed':status===412?'State.ReloadRequired':'State.SavingBlocked'));
      }
      await expect(page.locator('#download-draft, #import-draft')).toHaveCount(0);
      const writesBeforeReload = server.writes.length;
      page.on('dialog', dialog => dialog.accept());
      await page.reload();
      await expect(page.locator('#draft-offer')).toBeVisible();
      await expect(page.locator('#save')).toBeDisabled();
      // The designer is inert until the choice, so the editor itself is the keyboard's way to scroll it.
      await expect(page.locator('#editor')).toHaveAttribute('tabindex', '0');
      await page.locator('#restore-draft').click();
      await expect(page.locator('#draft-offer')).toBeHidden();
      await expect(page.locator('#editor')).not.toHaveAttribute('tabindex');
      expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Retained author work');
      // The restored notice names only the recovery control shown: Check whether it saved after a lost
      // answer, Recheck access and Sign in again after a refusal, which the restore also offers for a conflict.
      const restored = !status ? 'Draft.Restored' : status === 503 ? 'Draft.RestoredCheckSave' : 'Draft.RestoredRecheckAccess';
      await expect(page.locator('#message')).toHaveText(text('en', restored));
      if (status === 503) {
        await expect(page.locator('#recheck-access')).toBeHidden();
        await expect(page.locator('#message')).not.toContainText(text('en', 'Header.RecheckAccess'));
        await expect(page.locator('#state')).toHaveText(text('en', 'State.SaveUnconfirmed'));
      } else if (status) {
        await expect(page.locator('#check-save')).toBeHidden();
        await expect(page.locator('#message')).not.toContainText(text('en', 'Header.CheckSave'));
        await expect(page.locator('#state')).toHaveText(text('en', 'State.SavingBlocked'));
      }
      if (status) await expect(page.locator('#save')).toBeDisabled();
      else await expect(page.locator('#save')).toBeEnabled();
      if ([401,403,503].includes(status)) {
        server.failure = null;
        await page.locator(status===503?'#check-save':'#recheck-access').click();
        await expect(page.locator('#save')).toBeEnabled();
      }
      await expect(page.locator('#download-draft, #import-draft')).toHaveCount(0);
      expect(server.writes).toHaveLength(writesBeforeReload);
    });
  }
}
test('an uncertain create stays guarded after reload and cannot be discarded into a duplicate', async ({page}) => {
  const server = await host(page,'template','create');
  await expect(page.locator('#download-draft, #import-draft')).toHaveCount(0);
  await edit(page); server.failure='network';
  await page.locator('#save').click();
  await expect(page.locator('#state')).toHaveText(text('en','State.SaveUnconfirmed'));
  page.on('dialog',dialog=>dialog.accept()); await page.reload();
  await expect(page.locator('#draft-offer')).toBeVisible();
  await expect(page.locator('#check-save')).toBeHidden();
  await page.locator('#discard-draft').click();
  await expect(page.locator('#message')).toHaveText(text('en','Draft.UnknownCreate'));
  await expect(page.locator('#draft-offer')).toBeVisible();
  await page.locator('#restore-draft').click();
  await expect(page.locator('#message')).toHaveText(text('en','Draft.RestoredCheckSave'));
  await expect(page.locator('#save')).toBeDisabled();
  await expect(page.locator('#reload')).toBeHidden();
  await expect(page.locator('#check-save')).toBeVisible();
  expect(server.writes).toHaveLength(1);
});
test('a retained draft can be opened read-only while the artifact read is unavailable', async ({page}) => {
  const server = await host(page); await edit(page,'Offline draft');
  server.brokenLoad=true;
  page.on('dialog',dialog=>dialog.accept()); await page.reload();
  await expect(page.locator('#draft-offer')).toBeVisible();
  await page.locator('#restore-draft').click();
  await expect(page.locator('#editor')).toBeVisible();
  expect(await page.locator('#editor > *').evaluate(el=>[el.currentArtifact['schema:name'],el.readOnly])).toEqual(['Offline draft',true]);
  await expect(page.locator('#save')).toBeDisabled();
});
test('sign-in retains the draft first and storage failure keeps the author on the page',async({page})=>{
  const server=await host(page);await edit(page,'Keep through sign-in');
  server.failure={status:401,json:{message:'Expired'}};await page.locator('#save').click();
  const signIn=page.locator('#sign-in-again');await expect(signIn).toBeVisible();await signIn.click();
  expect(await page.evaluate(()=>window.signInCalls)).toBe(1);
  expect(await page.evaluate(()=>Object.values(sessionStorage).some(raw=>raw.includes('Keep through sign-in')))).toBe(true);
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw new Error('Full')}});
  await signIn.click();await expect(page.locator('#draft-storage-error')).toBeVisible();
  expect(await page.evaluate(()=>window.signInCalls)).toBe(1);
});
test('confirmed creation with failed readback retains its draft under the new identity',async({page})=>{
  const server=await host(page,'template','create');await edit(page,'Created but not reopened');
  const unavailable=route=>route.request().method()==='GET'?route.fulfill({status:503,json:{message:'Unavailable'}}):route.fallback();
  await page.route('**/api/templates/*',unavailable);
  await page.locator('#save').click();await expect(page.locator('#state')).toHaveText('Reload required');
  await expect(page).toHaveURL(new RegExp(`templates/edit/${server.savedId}$`));
  page.on('dialog',dialog=>dialog.accept());await page.reload();
  await expect(page.locator('#draft-offer')).toBeVisible();await page.locator('#restore-draft').click();
  expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Created but not reopened');
  await expect(page.locator('#save')).toBeDisabled();expect(server.writes).toHaveLength(1);
});
for(const status of [401,403])test(`a definitively refused create can be restored after access returns (${status})`,async({page})=>{
  const server=await host(page,'template','create');await edit(page,'Refused create');
  server.failure={status,json:{message:'Refused'}};await page.locator('#save').click();
  await expect(page.locator('#sign-in-again')).toBeVisible();server.failure=null;
  page.on('dialog',dialog=>dialog.accept());await page.reload();await page.locator('#restore-draft').click();
  await expect(page.locator('#save')).toBeEnabled();await page.locator('#save').click();await expect(page.locator('#state')).toHaveText('Saved');
});
test('restoration waits until the fresh opening read settles',async({page})=>{
  await host(page);await edit(page,'Draft while opening');
  let release;const gate=new Promise(resolve=>{release=resolve});
  await page.route('**/api/templates/item/report',async route=>{await gate;await route.fulfill({json:{currentUserPermissions:{capabilities:['updateResource']}}})});
  page.on('dialog',dialog=>dialog.accept());await page.reload({waitUntil:'domcontentloaded'});
  const component=page.locator('#editor > *');await component.waitFor({state:'attached'});
  await component.evaluate(el=>el.dispatchEvent(new CustomEvent('artifactChange')));
  await expect(page.locator('#draft-offer')).toBeVisible();await expect(page.locator('#restore-draft')).toBeDisabled();
  release();await expect(page.locator('#restore-draft')).toBeEnabled();await page.locator('#restore-draft').click();
  expect(await component.evaluate(el=>el.currentArtifact['schema:name'])).toBe('Draft while opening');
});

for(const dependency of ['profile','manifest','component','artifact','report'])test(`retained work survives ${dependency} failure and opening retry`,async({page})=>{
  const server=await host(page);await edit(page,'Retained through '+dependency);
  server.openingFailure={request:dependency,answer:route=>route.fulfill({status:503,json:{message:'Unavailable'}})};
  page.on('dialog',dialog=>dialog.accept());await page.reload();
  await expect(page.locator('#state')).toHaveText('Unable to load');
  await expect(page.locator('#draft-offer')).toBeVisible();
  expect(await page.evaluate(()=>Object.values(sessionStorage).some(raw=>raw.includes('Retained through')))).toBe(true);
  server.openingFailure=null;await page.locator('#reload').click();
  await expect(page.locator('#draft-offer')).toBeVisible();await page.locator('#restore-draft').click();
  expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Retained through '+dependency);
  expect(server.writes).toHaveLength(0);
});

// A new field's type chooser covers the whole page. While a retained draft is offered it waits, so the
// offer stays reachable; discarding the draft opens it as on a fresh page.
for (const choice of ['restore', 'discard']) test(`a new field's retained draft can be ${choice === 'restore' ? 'restored' : 'discarded'} after reload`, async ({page}) => {
  await host(page, 'field', 'create');
  await expect(page.locator('.chooser')).toBeVisible();
  await edit(page, 'Retained new field');
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  await expect(page.locator('#draft-offer')).toBeVisible();
  await expect(page.locator('#restore-draft')).toBeEnabled();
  await expect(page.locator('.chooser')).toHaveCount(0);
  if (choice === 'restore') {
    await page.locator('#restore-draft').click();
    await expect(page.locator('#draft-offer')).toBeHidden();
    expect(await page.locator('#editor > *').evaluate(el => el.currentArtifact['schema:name'])).toBe('Retained new field');
    await expect(page.locator('.chooser')).toHaveCount(0);
  } else {
    await page.locator('#discard-draft').click();
    await expect(page.locator('#confirm-dialog')).toBeVisible();
    await page.locator('#confirm-dialog button[value=confirm]').click();
    await expect(page.locator('#draft-offer')).toBeHidden();
    await expect(page.locator('.chooser')).toBeVisible();
  }
});
test('a new artifact leaves no create draft once its address changes, even while it is read back',async({page})=>{
  const server=await host(page,'template','create');const created=page.url();await edit(page,'Created and reopened');
  let release,heldRead=false;const held=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/templates/*',async route=>{
    const request=route.request();
    if(request.method()==='GET'&&server.savedId&&request.url().endsWith('/'+server.savedId)&&!heldRead){heldRead=true;await held;}
    return route.fallback().catch(()=>{});
  });
  await page.locator('#save').click();
  await expect.poll(()=>heldRead).toBe(true);
  await expect(page).toHaveURL(new RegExp(`templates/edit/${server.savedId}$`));
  // A reload in this window opens the saved address; the create journal must not survive it.
  const scopes=await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('cedar.designer.draft:'))
    .map(key=>JSON.parse(key.slice('cedar.designer.draft:'.length))));
  expect(scopes.filter(([, , , id])=>!id)).toEqual([]);
  release();await expect(page.locator('#state')).toHaveText('Saved');
  await page.reload();await expect(page.locator('#state')).toHaveText('Unmodified');
  await expect(page.locator('#draft-offer')).toBeHidden();
  await page.goto(created);await expect(page.locator('#state')).toHaveText('Unmodified');
  await expect(page.locator('#draft-offer')).toBeHidden();
  expect(server.writes).toHaveLength(1);
});

// While a retained draft is offered, Recheck access is not shown, so the read-only notice does not tell
// the person to use it. Discarding the draft shows the control, and the notice names it again.
for (const mode of ['edit','create']) test(`a read-only ${mode} names Recheck access only once the retained draft is discarded`, async ({page}) => {
  const server = await host(page,'template',mode);
  await edit(page,'Retained before access changed');
  server.allowed = false;
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  await expect(page.locator('#draft-offer')).toBeVisible();
  await expect(page.locator('#state')).toHaveText(text('en','State.ReadOnly'));
  await expect(page.locator('#recheck-access')).toBeHidden();
  await expect(page.locator('#message')).toHaveText(text('en',mode==='edit'?'Message.ReadOnlyAskOwner':'Message.ReadOnlyFolderAskOwner'));
  await expect(page.locator('#message')).not.toContainText(text('en','Header.RecheckAccess'));
  await page.locator('#discard-draft').click();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await page.locator('#confirm-dialog button[value=confirm]').click();
  await expect(page.locator('#draft-offer')).toBeHidden();
  await expect(page.locator('#recheck-access')).toBeVisible();
  await expect(page.locator('#message')).toHaveText(text('en',mode==='edit'?'Message.ReadOnly':'Message.ReadOnlyFolder'));
});

// Restoring the draft keeps saving blocked. An existing artifact offers Recheck access and Sign in
// again, and its status does not ask for a reload. A new artifact has no stored access to recheck, so
// only Sign in again is named.
for (const mode of ['edit','create']) test(`a draft restored into a read-only ${mode} names only the controls shown`, async ({page}) => {
  const server = await host(page,'template',mode);
  await edit(page,'Retained before access changed');
  server.allowed = false;
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  await page.locator('#restore-draft').click();
  await expect(page.locator('#draft-offer')).toBeHidden();
  await expect(page.locator('#save')).toBeDisabled();
  await expect(page.locator('#sign-in-again')).toBeVisible();
  await expect(page.locator('#check-save')).toBeHidden();
  await expect(page.locator('#message')).not.toContainText(text('en','Header.CheckSave'));
  if (mode === 'edit') {
    await expect(page.locator('#recheck-access')).toBeVisible();
    await expect(page.locator('#message')).toHaveText(text('en','Draft.RestoredRecheckAccess'));
    await expect(page.locator('#state')).toHaveText(text('en','State.SavingBlocked'));
  } else {
    await expect(page.locator('#recheck-access')).toBeHidden();
    await expect(page.locator('#message')).toHaveText(text('en','Draft.RestoredSignIn'));
    await expect(page.locator('#message')).not.toContainText(text('en','Header.RecheckAccess'));
  }
  expect(server.writes).toHaveLength(0);
});
