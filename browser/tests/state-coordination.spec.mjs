import {test,expect} from '@playwright/test';
import {host,edit,text,forceSave} from './host-fixture.mjs';

for(const kind of ['template','element','field'])for(const mode of ['create','edit'])for(const allowed of [false,true]) {
  test(`${kind} ${mode}: permission and unnamed initial state stay coordinated, allowed=${allowed}`,async({page})=>{
    const state=await host(page,kind,mode,allowed);
    const save=page.locator('#save');
    if(!allowed||mode==='create')await expect(save).toBeDisabled();else await expect(save).toBeEnabled();
    await edit(page,'');await edit(page,'',{setting:'name',shown:true,severity:'error'});await expect(save).toBeDisabled();
    await edit(page,'Named');
    if(!allowed){await expect(save).toBeDisabled();expect(state.writes).toHaveLength(0);return;}
    await save.click();await expect(page.locator('#state')).toHaveText('Saved');
    // The page stays in Designer, at the saved artifact's edit address.
    await expect(page).toHaveURL(new RegExp(`/${kind}s/edit/${state.savedId}$`));
    expect(state.writes).toHaveLength(1);expect(state.writes[0].etag).toBe(mode==='edit'?'"opened"':undefined);
    // The next save updates what the first stored, under the validator that write returned.
    await edit(page,'Renamed');await save.click();await expect(page.locator('#state')).toHaveText('Saved');
    expect(state.writes).toHaveLength(2);expect(state.writes[1].path).toMatch(new RegExp(`/${state.savedId}$`));
    expect(state.writes[1].etag).toBe('"next"');expect(state.writes[1].body['schema:name']).toBe('Renamed');
  });
}
for(const depth of [1,3,8])for(const severity of ['errors','warnings']) {
  test(`nested server ${severity} at depth ${depth} can be identified and corrected`,async({page})=>{
    const state=await host(page);
    const location='/properties/'+'Child/items/properties/'.repeat(depth)+'Link';
    state.failure={status:400,json:{message:'Validation failed',objects:{validationReport:{[severity]:[{location,message:'Invalid default IRI'}]}}}};
    await edit(page);await page.locator('#save').click();
    await expect(page.locator('#server-issues')).toContainText(location);
    await expect(page.locator('#server-issues')).toContainText('Invalid default IRI');
    if(severity==='errors')await expect(page.locator('#save')).toBeDisabled();else await expect(page.locator('#save')).toBeEnabled();
    await edit(page,'Corrected');await expect(page.locator('#server-issues')).toBeHidden();
    state.failure=null;await page.locator('#save').click();await expect(page.locator('#state')).toHaveText('Saved');
    expect(state.writes).toHaveLength(2);
  });
}
// The page never scrolls: a long field scrolls within the editor area, and a long list of findings within itself.
for(const kind of ['template','field'])test(`${kind}: the header and server findings stay in view however long either runs`,async({page})=>{
  await page.setViewportSize({width:1280,height:600});
  const state=await host(page,kind);
  const errors=Array.from({length:40},(_,i)=>({location:`/properties/Field${i}`,message:'Invalid default IRI'}));
  state.failure={status:400,json:{message:'Validation failed',objects:{validationReport:{errors}}}};
  await edit(page);await page.locator('#save').click();
  await page.locator('#server-issues summary').click();
  await expect(page.locator('#server-issues li')).toHaveCount(40);
  await page.locator('#editor > *').evaluate(designer=>{designer.style.display='block';designer.style.minHeight='3000px';});
  await page.mouse.move(640,580);await page.mouse.wheel(0,3000);
  if(kind==='field')await expect.poll(()=>page.locator('#editor').evaluate(editor=>editor.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(()=>[window.scrollY,document.documentElement.scrollHeight-innerHeight])).toEqual([0,0]);
  await expect(page.locator('header')).toBeInViewport({ratio:1});
  await expect(page.locator('#server-issues summary')).toBeInViewport({ratio:1});
  expect((await page.locator('#editor').boundingBox()).height).toBeGreaterThan(100);
});
for(const status of [403,412])test(`write ${status} keeps the edit and offers explicit reload`,async({page})=>{
  const state=await host(page);state.failure={status,json:{message:'Cannot save'}};
  await edit(page,'Unsaved');await page.locator('#save').click();await expect(page.locator('#save')).toBeDisabled();
  await page.locator('#reload').click();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await page.locator('#confirm-dialog button[value=cancel]').click();
  await expect(page.locator('#confirm-dialog')).not.toBeVisible();
  expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Unsaved');
  state.failure=null;
  await page.locator('#reload').click();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await page.locator('#confirm-dialog button[value=confirm]').click();
  await expect(page.locator('#state')).toHaveText('Unmodified');await expect(page.locator('#save')).toBeEnabled();expect(state.writes).toHaveLength(1);
});
for(const impact of [{},{canBeUpdated:'false'}])test(`invalid impact cannot open confirmation or write: ${JSON.stringify(impact)}`,async({page})=>{
  const state=await host(page);state.impact=impact;await edit(page);await page.locator('#save').click();
  await expect(page.locator('#message')).toContainText('valid update assessment');await expect(page.locator('#version-dialog')).not.toBeVisible();expect(state.writes).toHaveLength(0);
});

for(const kind of ['template','element','field'])for(const mode of ['create','edit'])test(`${kind} ${mode} keeps newer edits after a write starts`,async({page})=>{
  const state=await host(page,kind,mode);let release;
  state.holdWrite=new Promise(resolve=>{release=resolve;});
  await edit(page,'Submitted');await page.locator('#save').click();
  await expect.poll(()=>state.writes.length).toBe(1);
  // Inert controls stop new typing, but an already pending component operation may still finish.
  await edit(page,'Newer');state.holdWrite=null;release();
  await expect(page.locator('#message')).toContainText('Further changes remain');
  expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Newer');
  expect(await page.locator('#editor > *').evaluate(el=>el.inert)).toBe(false);
  expect(state.writes[0].body['schema:name']).toBe('Submitted');
  if(mode==='create'){
    await expect(page).toHaveURL(new RegExp(`/${kind}s/edit/${state.savedId}$`));
    await expect(page.locator('#save')).toBeDisabled();await expect(page.locator('#reload')).toBeVisible();
    await page.locator('#reload').click();
    await expect(page.locator('#confirm-dialog')).toBeVisible();
    await page.locator('#confirm-dialog button[value=cancel]').click();
    await expect(page.locator('#confirm-dialog')).not.toBeVisible();
    expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Newer');
  }else{
    await expect(page.locator('#save')).toBeEnabled();await page.locator('#save').click();
    await expect(page.locator('#state')).toHaveText('Saved');
    expect(state.writes).toHaveLength(2);expect(state.writes[1].etag).toBe('"next"');
    expect(state.writes[1].body['schema:name']).toBe('Newer');expect(state.writes[1].body['@id']).toBe('item');
  }
});
for(const reason of ['new-version','missing-validator','invalid-draft','unreadable-draft'])test(`post-write ${reason} preserves the open draft`,async({page})=>{
  const state=await host(page);let release;
  if(reason==='new-version'){state.impact={canBeUpdated:false};state.savedId='new-draft';}
  if(reason==='missing-validator')state.nextEtag=null;
  state.holdWrite=new Promise(resolve=>{release=resolve;});
  await edit(page,'Submitted');await page.locator('#save').click();
  if(reason==='new-version')await page.locator('#version-dialog button[value=confirm]').click();
  await expect.poll(()=>state.writes.length).toBe(1);
  if(reason==='invalid-draft')await edit(page,'Submitted',{source:'draft',setting:'default',shown:true});
  else if(reason==='unreadable-draft')await page.locator('#editor > *').evaluate(el=>Object.defineProperty(el,'currentArtifact',{get(){throw new Error('Unserializable draft');}}));
  else await edit(page,'Newer');
  release();await expect(page.locator('#message')).toContainText(reason==='missing-validator'?'use Check whether it saved':'Further changes remain');
  if(reason==='missing-validator'){
    await expect(page.locator('#check-save')).toBeVisible();
    expect(await page.locator('#editor > *').evaluate(el=>el.currentArtifact['schema:name'])).toBe('Newer');
  }
  await expect(page.locator('#save')).toBeDisabled();
  await expect(page.locator('#state')).not.toHaveText('Saving…');
  expect(await page.locator('#editor > *').evaluate(el=>el.inert)).toBe(false);
  if(reason==='new-version')await expect(page).toHaveURL(/\/templates\/edit\/new-draft/);
  if(reason==='new-version'||reason==='missing-validator')await expect(page.locator('#reload')).toBeVisible();
  expect(state.writes).toHaveLength(1);
});
for(const mode of ['create','edit'])test(`unidentified ${mode} acknowledgement cannot cause a duplicate save`,async({page})=>{
  const state=await host(page,'template',mode);state.savedId=null;
  await edit(page);await page.locator('#save').click();
  await expect(page.locator('#message')).toHaveText(text('en','Error.SaveUnconfirmed'));await expect(page.locator('#save')).toBeDisabled();
  await expect(page.locator('#reload')).toBeVisible({visible:mode==='edit'});
  // Whether it was stored is read from the server, never repeated.
  await expect(page.locator('#check-save')).toBeVisible();
  expect(state.writes).toHaveLength(1);
});

for(const kind of ['template','element','field'])for(const fault of ['unavailable','identity','validator'])test(`${kind} ${fault} load has an explicit recovery path`,async({page})=>{
  const initial=fault==='unavailable'?{brokenLoad:true}:fault==='identity'?{loadedId:'wrong'}:{loadedEtag:null};
  const state=await host(page,kind,'edit',true,initial);
  await expect(page.locator('#save')).toBeDisabled();await expect(page.locator('#reload')).toBeVisible();
  expect(state.writes).toHaveLength(0);
  state.brokenLoad=false;state.loadedId='item';state.loadedEtag='"recovered"';
  await page.locator('#reload').click();
  await expect(page.locator('#state')).toHaveText('Unmodified');await expect(page.locator('#save')).toBeEnabled();
});

// The designer refuses an artifact it cannot read, such as one whose child is stored under a reserved
// key. Reloading would read the same stored artifact, so the page says why and offers no reload.
for(const kind of ['template','element','field'])for(const language of ['en','hu'])test(`${kind} the designer cannot read says so in ${language} and offers no reload`,async({page})=>{
  const state=await host(page,kind,'edit',true,{unreadable:true,language});
  await expect(page.locator('#message')).toHaveText(text(language,'Error.Unreadable',{detail:'Child schema uses a reserved instance property name at /properties/@foo/'}));
  await expect(page.locator('#message')).toHaveAttribute('data-tone','error');
  await expect(page.locator('#save')).toBeDisabled();await expect(page.locator('#reload')).toBeHidden();
  expect(state.writes).toHaveLength(0);
});

for (const kind of ['template', 'element', 'field']) test(`${kind} read-only host permits inspection but cannot save`, async ({page}) => {
  const state = await host(page, kind, 'edit', false);
  const editor = page.locator('#editor > *');
  expect(await editor.evaluate(el => ({inert: el.inert, readOnly: el.readOnly}))).toEqual({inert:false, readOnly:true});
  await expect(page.locator('#save')).toBeDisabled();
  // Clicked directly, the handler refuses as well, without starting a save.
  const {before, after} = await forceSave(page);
  expect(after).toEqual(before);
  expect(state.writes).toHaveLength(0);
});

for (const kind of ['template','element','field']) for (const mode of (kind === 'template' ? ['create','edit','new-version'] : ['create','edit'])) {
  test(`${kind} ${mode} save retains open settings and selection`, async ({page}) => {
    const state=await host(page,kind,mode==='create'?'create':'edit');
    if(mode==='new-version'){state.impact={canBeUpdated:false};state.savedId='new-draft';}
    await edit(page,'Study');
    const view={tab:'Metadata',expanded:true,selection:'Value'};
    await page.locator('#editor > *').evaluate((el,view)=>{el.viewState=view;},view);
    await page.locator('#save').click();
    if(mode==='new-version')await page.locator('#version-dialog button[value="confirm"]').click();
    await expect(page.locator('#state')).toHaveText('Saved');
    expect(await page.locator('#editor > *').evaluate(el=>el.viewState)).toEqual(view);
    await edit(page,'Updated');
    await page.locator('#save').click();
    if(mode==='new-version')await page.locator('#version-dialog button[value="confirm"]').click();
    await expect(page.locator('#state')).toHaveText('Saved');
    expect(await page.locator('#editor > *').evaluate(el=>el.viewState)).toEqual(view);
  });
}
