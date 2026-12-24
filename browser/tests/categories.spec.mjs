import {test,expect} from '@playwright/test';
import {host,ORIGIN} from './host-fixture.mjs';

// The Categories tab is the designer's own and its suites cover it. The page's part is the source it
// hands each designer: which artifact it reads, what it sends, and that no change counts as an edit.
const category=(id,name,capabilities,children=[])=>({'@id':id,'schema:name':name,children,currentUserPermissions:{capabilities}});
const ROOT=[{'@id':'root','schema:name':'CEDAR'}];
const COLLECTIONS={template:'templates',element:'template-elements',field:'template-fields'};
// Called once the page is open, as the route added last answers first and the host's answers every address.
async function categories(page,collection,{refuse=false}={}) {
  const has=new Set(['studies']),sent=[];
  await page.route(`${ORIGIN}/api/categories/tree`,route=>route.fulfill({json:category('root','CEDAR',['readCategory'],[
    category('studies','Studies',['readCategory','attachCategory','detachCategory']),
    category('trials','Trials',['readCategory','attachCategory','detachCategory']),
    category('closed','Closed',['readCategory']),
  ])}));
  const report=()=>({currentUserPermissions:{capabilities:['updateResource']},categories:[...has].map(id=>[...ROOT,{'@id':id,'schema:name':id[0].toUpperCase()+id.slice(1)}])});
  await page.route(`${ORIGIN}/api/${collection}/*/report`,route=>route.fulfill({json:report()}));
  await page.route(`${ORIGIN}/api/command/*-categories`,route=>{
    const body=route.request().postDataJSON(),name=new URL(route.request().url()).pathname.split('/').pop();
    sent.push({name,body});
    if(refuse)return route.fulfill({status:403,json:{message:'Forbidden'}});
    for(const id of body.categoryIds)if(name==='attach-categories')has.add(id);else has.delete(id);
    return route.fulfill({json:{}});
  });
  return sent;
}
const ask=(page,what,...args)=>page.locator('#editor > *').evaluate((designer,{what,args})=>
  designer.categorySource[what](...args).then(value=>({value}),error=>({message:error.message})),{what,args});

for(const [kind,collection] of Object.entries(COLLECTIONS))
  test(`${kind}: the page gives the designer the stored artifact's categories and saves each change at once`,async({page})=>{
    const state=await host(page,kind);
    const sent=await categories(page,collection);
    const {value}=await ask(page,'load','item',{});
    expect(value).toEqual({attached:[{id:'studies',label:'Studies',removable:true}],available:[{id:'trials',label:'Trials'}],editable:true});
    expect((await ask(page,'add','item','trials')).value.attached.map(({label})=>label)).toEqual(['Studies','Trials']);
    expect((await ask(page,'remove','item','studies')).value.attached.map(({label})=>label)).toEqual(['Trials']);
    expect(sent).toEqual([
      {name:'attach-categories',body:{artifactId:'item',categoryIds:['trials']}},
      {name:'detach-categories',body:{artifactId:'item',categoryIds:['studies']}},
    ]);
    await expect(page.locator('#state')).toHaveText('Unmodified');
    expect(state.writes).toEqual([]);
  });

test('an artifact not stored yet has no categories to change',async({page})=>{
  await host(page,'template','create');
  const sent=await categories(page,'templates');
  expect(await ask(page,'load','https://repo.designer.test/templates/11111111-1111-4111-8111-111111111111',{})).toEqual({value:null});
  expect(sent).toEqual([]);
});

test('a refused change says why in the page\'s language',async({page})=>{
  await host(page,'template');
  await categories(page,'templates',{refuse:true});
  expect((await ask(page,'add','item','trials')).message).toBe('You do not have permission to change this category on this artifact.');
});
