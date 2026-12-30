import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { preferences, preferenceAction, type PreferenceAction } from '../src/main/preferences'

const host = {scope:'primary',name:'host',local:true,controlWrite:true,controls:true,
  demo:false,online:true,tasks:true,chat:true}
const token = randomUUID(), hash = 'a'.repeat(64)
function fixture(value:object) {
  const visits:{path:string;body?:object}[]=[]
  async function call(path:string,body?:object) {
    visits.push({path,body})
    return {schemaVersion:1,value}
  }
  const api={serverID:'server',call,put:call}
  const run=(action:PreferenceAction,pick?:()=>Promise<string|undefined>)=>
    preferences(api,host,host.scope,false,preferenceAction.parse(action),undefined,pick)
  return {visits,api,run}
}

test('package discovery and drafts are unavailable through other devices, read-only hosts and relays',async()=>{
  const {api,visits}=fixture({})
  const actions:PreferenceAction[]=[
    {op:'packageScan',kind:'skill'},
    {op:'packageInstall',token,kind:'mcp',confirmed:true},
    {op:'formDraft',formType:'project',requestId:token,prompt:'write',currentValues:{name:''}},
    {op:'botBinding',id:'bot',operation:'pair',target:null,revision:hash,confirmed:true}
  ]
  for(const action of actions){
    for(const state of [{local:false},{controlWrite:false},{readOnly:true},{online:false},{demo:true},{controls:false}])
      await assert.rejects(preferences(api,{...host,...state},host.scope,false,action),/CAPABILITY_UNSUPPORTED/)
    await assert.rejects(preferences(api,host,host.scope,true,action,'other'),/CAPABILITY_UNSUPPORTED/)
  }
  assert.equal(visits.length,0)
})

test('only a native directory choice reaches the installer and the path stays out of the renderer',async()=>{
  const scan={op:'packageScan',kind:'mcp'} as const
  const {run,visits}=fixture({kind:'mcp',token,source:'/private',candidates:[
    {name:'server',index:0,transport:'stdio',command:'private',env:{secret:'private'}}
  ]})
  assert.equal(preferenceAction.safeParse({...scan,source:'/other'}).success,false)
  assert.deepEqual(await run(scan,async()=>undefined),{})
  assert.equal(visits.length,0)
  const result=await run(scan,async()=>'/private')
  assert.deepEqual(visits,[{path:'settings/local/scan',body:{source:'/private',kind:'mcp'}}])
  assert.doesNotMatch(JSON.stringify(result),/private|secret/)
  assert.equal(result.scan?.candidates[0].transport,'stdio')
  await assert.rejects(fixture({kind:'mcp',token,candidates:[{name:'wrong',index:1}]}).run(scan,async()=>'/private'),/TARGET_CHANGED/)
})

test('package confirmations are typed and responses must match the displayed choice',async()=>{
  const input={op:'packageInstall',kind:'skill',token,confirmed:true} as const
  assert.equal(preferenceAction.safeParse({...input,confirmed:false}).success,false)
  assert.equal(preferenceAction.safeParse({...input,source:'redirect'}).success,false)
  await assert.rejects(fixture({kind:'mcp',token,id:'wrong'}).run(input))
  const {run,visits}=fixture({kind:'skill',token,id:'installed'})
  assert.deepEqual(await run(input),{saved:'installed'})
  assert.deepEqual(visits[0].body,{kind:'skill',token,confirmed:true})
  await assert.rejects(fixture({kind:'skill',token,index:2,name:'alpha',hash,update:false}).run({
    op:'packagePreview',index:0,token
  }),/TARGET_CHANGED/)
})

test('draft replies match the form and request and cannot introduce permissions',async()=>{
  const input={op:'formDraft',formType:'agent',requestId:token,prompt:'write',
    currentValues:{name:'Role',description:'',systemPrompt:''}} as const
  const reply={requestId:token,formType:'agent',fields:{...input.currentValues,systemPrompt:'help'}}
  assert.deepEqual((await fixture(reply).run(input)).draft,reply)
  for(const changed of [{requestId:randomUUID()},{formType:'project'},{fields:{name:'Other'}},
    {fields:{...reply.fields,skills:['all']}}])
    await assert.rejects(fixture({...reply,...changed}).run(input))
  assert.deepEqual(await fixture({requestId:token}).run({op:'cancelDraft',requestId:token}),{})
})

test('pairing codes are bound to one bot and expired receipts are refused',async()=>{
  const input={op:'botBinding',id:'bot',operation:'pair',target:null,revision:hash,confirmed:true} as const
  const code={id:'bot',code:'123456',expiresAt:new Date(Date.now()+60000).toISOString()}
  const value=await fixture({...code,secret:'private'}).run(input)
  assert.deepEqual(value.pairing,code)
  for (const changed of [{id:'another'},{expiresAt:new Date(0).toISOString()},{code:'abcd'}])
    await assert.rejects(fixture({...code,...changed}).run(input))
})

test('local assistant reads do not take a Session ID and only accept the requested reply',async()=>{
  const input={op:'localAssistant',requestId:token,content:'查记忆'} as const
  assert.equal(preferenceAction.safeParse({...input,sessionId:'work'}).success,false)
  await assert.rejects(fixture({requestId:randomUUID(),text:'wrong'}).run(input))
  const {run,visits}=fixture({requestId:token,text:'已查询',extra:'private'})
  assert.deepEqual(await run(input),{answer:'已查询'})
  assert.equal(visits[0].path,'settings/local/assistant')
})

test('maintenance refuses unrelated targets and malformed confirmations before changing a package',async()=>{
  const input={op:'packageMaintain',token,id:'selected',kind:'mcp',operation:'rollback',targetRevision:1,confirmed:true} as const
  const {visits,run}=fixture({...input,id:'other'})
  assert.equal(preferenceAction.safeParse({...input,confirmed:false}).success,false)
  await assert.rejects(run({...input,targetRevision:null}),/INVALID_INPUT/)
  await assert.rejects(run({...input,kind:'skill'}),/INVALID_INPUT/)
  assert.equal(visits.length,0)
  await assert.rejects(run(input),/TARGET_CHANGED/)
  assert.equal(visits.length,1)
})

test('gateway configuration validates the local target, clears unexpected fields and never returns credential details',async()=>{
  const {run,visits,api}=fixture({id:'new',enabled:false,appSecret:'PRIVATE'})
  const source={kind:'credentials',brand:'feishu',appId:'cli_new',appSecret:'PRIVATE'} as const
  const create={op:'botCreate',revision:hash,source,confirmed:true} as const
  assert.equal(preferenceAction.safeParse({...create,source:{...source,appSecret:'value\nother'}}).success,false)
  assert.equal(preferenceAction.safeParse({...create,source:{kind:'profile',revision:hash,profile:'unreviewed'}}).success,false)
  await assert.rejects(preferences(api,{...host,local:false},host.scope,false,create),/CAPABILITY_UNSUPPORTED/)
  await assert.rejects(preferences(api,host,host.scope,true,create),/CAPABILITY_UNSUPPORTED/)
  assert.equal(visits.length,0)
  assert.deepEqual(await run(create),{saved:'new'})
  assert.equal(visits[0].path,'settings/local/bot-create')
  const broken={...api,call:async()=>{throw Error('cli error PRIVATE')}}
  await assert.rejects(preferences(broken,host,host.scope,false,create),{message:'FEISHU_SETUP_UNCONFIRMED'})
  const options=await fixture({revision:hash,profiles:[{name:'one',revision:hash,brand:'lark',credential:'PRIVATE'}]}).run({op:'botOptions'})
  assert.doesNotMatch(JSON.stringify(options),/PRIVATE/)
})

test('gateway folders use native selection and refuse a stale list or a forged path',async()=>{
  const paths=['C:/existing']
  const input={op:'addGatewayFolder',revision:hash} as const
  const folder='D:/新项目'
  const requests:unknown[]=[]
  const call=async(path:string,body?:unknown)=>{
    if(!body)return {schemaVersion:1,value:{trustedWorkspaceCount:1,bots:[],folders:{paths,revision:hash}}}
    assert.equal(path,'settings/local/gateway-folder')
    requests.push(body)
    return {schemaVersion:1,value:{paths:[folder],revision:'c'.repeat(64)}}
  }
  const api={call,put:call,serverID:'server'}
  assert.equal(preferenceAction.safeParse({...input,path:folder}).success,false)
  await assert.rejects(preferences(api,host,host.scope,false,{...input,revision:'b'.repeat(64)}),/TARGET_CHANGED/)
  await preferences(api,host,host.scope,false,input,undefined,async()=>undefined)
  assert.equal(requests.length,0)
  await preferences(api,host,host.scope,false,input,undefined,async()=>folder)
  await preferences(api,host,host.scope,false,{op:'removeGatewayFolder',index:0,revision:hash,confirmed:true})
  assert.deepEqual(requests,[{operation:'add',revision:hash,confirmed:true,path:folder},{operation:'remove',revision:hash,confirmed:true,index:0}])
})

test('direct MCP programs must come from a current native choice and remote actions cannot install or rotate',async()=>{
  const req={op:'mcpRegister',source:{transport:'stdio',args:['a b']},name:'test',credentials:[{name:'TOKEN',value:'private'}],
    requestId:token,confirmed:true} as const
  const input=preferenceAction.parse(req)
  assert.equal(preferenceAction.safeParse({...req,source:{...req.source,command:'D:\\fake.exe'}}).success,false)
  const {api,visits,run}=fixture({id:'one',requestId:token,needsAuth:false,command:'not public',headers:{token:'private'}})
  for(const action of [input,preferenceAction.parse({op:'mcpCredentials',id:'server',token,confirmed:true,credentials:req.credentials}),
    preferenceAction.parse({op:'botCredentials',id:'bot',revision:hash,confirmed:true,appSecret:'private'})]) {
    for(const update of [{local:false},{controlWrite:false},{online:false},{readOnly:true}])
      await assert.rejects(preferences(api,{...host,...update},host.scope,false,action),/CAPABILITY_UNSUPPORTED/)
    await assert.rejects(preferences(api,host,host.scope,true,action,'remote'),/CAPABILITY_UNSUPPORTED/)
  }
  assert.deepEqual(await run(input,async()=>undefined),{})
  await assert.rejects(run(input,async()=>'D:\\script.bat'),/TARGET_CHANGED/)
  await assert.rejects(run(input,async()=>'\\\\host\\share\\test.exe'),/TARGET_CHANGED/)
  assert.equal(visits.length,0)
  assert.deepEqual(await run(input,async()=>'D:\\Demo App\\server.exe'),{saved:'one',needsAuth:false})
  assert.equal(visits[0].path,'settings/local/mcp-register')
  assert.deepEqual((visits[0].body as {source:object}).source,{...req.source,command:'D:\\Demo App\\server.exe'})
  await assert.rejects(run(input,async()=>{api.serverID='stale';return 'D:\\Demo App\\server.exe'}),/TARGET_CHANGED/)
  assert.equal(visits.length,1)
})

test('local credential changes refuse stale identities and return no secret fields',async()=>{
  const credentials=[{name:'Authorization',value:'Bearer private'}]
  const input={op:'mcpCredentials',id:'server',confirmed:true,credentials,token} as const
  const bot={op:'botCredentials',id:'bot',confirmed:true,revision:hash,appSecret:'private'} as const
  assert.equal(preferenceAction.safeParse({...input,credentials:[{name:'Key',value:'new\nline'}]}).success,false)
  assert.equal(preferenceAction.safeParse({...bot,appId:'changed'}).success,false)
  await assert.rejects(fixture({id:'other',token}).run(input),/TARGET_CHANGED/)
  await assert.rejects(fixture({id:'server',token:randomUUID()}).run(input))
  await assert.rejects(fixture({id:'other',cleanupPending:false}).run(bot),/TARGET_CHANGED/)
  assert.deepEqual(await fixture({id:'server',token,credentials}).run(input),{saved:'server'})
  assert.deepEqual(await fixture({id:'bot',cleanupPending:true,secret:'hidden'}).run(bot),{saved:'bot',cleanupPending:true})
  await assert.rejects(fixture({}).run({op:'packageInstall',kind:'skill',token,confirmed:true,credentials}),/INVALID_INPUT/)
  const selection={op:'packageInstall',kind:'mcp',token,confirmed:true,credentials} as const
  const {run,visits}=fixture({id:'one',token,kind:'mcp',credentials})
  assert.deepEqual(await run(selection),{saved:'one'})
  assert.deepEqual(visits[0].body,{token,kind:'mcp',confirmed:true,credentials})
})
