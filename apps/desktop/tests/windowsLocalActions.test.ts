import {CredentialInputs,takeCredentials} from '../src/renderer/features/settings/McpCredentials'
import {ComparisonSettings,comparisonTool} from '../src/renderer/features/settings/Reading'
import {LocalPackage,BotBindings} from '../src/renderer/features/settings/LocalTools'
import assert from 'node:assert/strict'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import test from 'node:test'
import {SessionActions,WorkspaceRecovery} from '../src/renderer/features/conversation/SessionActions'
import {AddGatewayBot,GatewayFolders} from '../src/renderer/features/settings/LocalTools'

test('the shared session panel offers recovery only on authorized hosts and keeps history read-only',()=>{
  const panel=(recovery:boolean)=>renderToStaticMarkup(createElement(SessionActions,
    {id:'session:one',permissions:false,worker:false,local:false,history:true,recovery}))
  assert.match(panel(true),/历史工作区/)
  assert.match(panel(true),/恢复工作区/)
  assert.doesNotMatch(panel(false),/恢复工作区/)
  const state={sessionId:'runtime',logicalSessionId:'session:one',routingVersion:1,schemaVersion:1 as const,
    originalPath:'D:/项目',originalBranchName:'previous',canRebuild:false,orphaned:false,token:null,worktrees:[]}
  const confirm=()=>assert.fail('rendering cannot accept a choice')
  const healthy=renderToStaticMarkup(createElement(WorkspaceRecovery,{state,confirm}))
  assert.match(healthy,/工作区可用/)
  assert.doesNotMatch(healthy,/button/)
  const disabled=renderToStaticMarkup(createElement(WorkspaceRecovery,{state:{...state,orphaned:true},confirm}))
  assert.match(disabled,/没有可用的恢复操作/)
  assert.doesNotMatch(disabled,/button/)
  const tree={worktreeId:'other',path:'D:/项目 2',branchName:'fix',isMain:false}
  const broken=renderToStaticMarkup(createElement(WorkspaceRecovery,{state:{...state,orphaned:true,
    token:'local-only',canRebuild:true,worktrees:[tree]},confirm}))
  assert.match(broken,/重建工作区/)
  assert.match(broken,/切换到此工作树/)
  assert.match(broken,/项目 2/)
  assert.doesNotMatch(broken,/local-only/)
})

test('only the installed local owner can open bot setup and each trusted folder has its own removal label',()=>{
  const host={scope:'owner',name:'host',local:true,controlWrite:true,controls:true,
    demo:false,online:true,tasks:true,chat:true}
  const refresh=()=>assert.fail('rendering cannot save')
  const button=(props:Partial<typeof host>)=>renderToStaticMarkup(createElement(AddGatewayBot,{refresh,host:{...host,...props}}))
  assert.match(button({}),/添加飞书机器人/)
  for (const changes of [{online:false},{demo:true},{controlWrite:false},{local:false}])assert.equal(button(changes),'')
  const folders={paths:['D:/first','E:/第二个'],revision:'secret-revision'}
  const markup=renderToStaticMarkup(createElement(GatewayFolders,{host,folders,refresh}))
  assert.match(markup,/移除信任 D:\/first/)
  assert.match(markup,/移除信任 E:\/第二个/)
  assert.doesNotMatch(markup,/secret-revision/)
})

test('MCP and bot editors use the same local controls and never show previous values',()=>{
  const host={scope:'owner',name:'local',online:true,local:true,controlWrite:true,controls:true,demo:false,tasks:true,chat:true}
  const refresh=()=>assert.fail('rendering cannot save')
  const add=(local:boolean)=>renderToStaticMarkup(createElement(LocalPackage,{host:{...host,local},kind:'mcp',refresh}))
  assert.match(add(true),/添加 MCP 服务/)
  assert.equal(add(false),'')
  const bot={id:'bot',name:'demo',enabled:false,running:false,connected:false,pairing:{needsSetup:false,assignmentId:null,
    bindings:[],revision:'a'.repeat(64),rotation:'managed' as const}}
  assert.match(renderToStaticMarkup(createElement(BotBindings,{bot,host,refresh})),/更换应用凭据/)
  assert.equal(renderToStaticMarkup(createElement(BotBindings,{bot,host:{...host,local:false},refresh})),'')
  const fields=renderToStaticMarkup(createElement(CredentialInputs,{fields:{names:['Authorization'],transport:'sse',
    origin:'https://service.test'},fixed:true}))
  assert.match(fields,/Authorization/)
  assert.match(fields,/type="password"/)
  assert.doesNotMatch(fields,/添加请求头/)
  const secret={value:'private',dataset:{secret:'0'}}
  const inputs={querySelectorAll:()=>[secret],querySelector:()=>({value:' Authorization '})}
  assert.deepEqual(takeCredentials(inputs as unknown as HTMLFormElement),[{name:'Authorization',value:'private'}])
  assert.equal(secret.value,'')
})

test('comparison preference falls back to a fixed tool and renders only supported choices',()=>{
  const initial=Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  try {
    for(const [saved,expected] of [['command.exe','vscode'],['beyond-compare','beyond-compare']]) {
      Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>saved}})
      assert.equal(comparisonTool(),expected)
      const markup=renderToStaticMarkup(createElement(ComparisonSettings))
      assert.match(markup,/Visual Studio Code/)
      assert.match(markup,/Beyond Compare/)
      assert.equal(markup.match(/aria-pressed="true"/g)?.length,1)
      assert.doesNotMatch(markup,/command.exe/)
    }
  }finally{
    if(initial)Object.defineProperty(globalThis,'localStorage',initial)
    else Reflect.deleteProperty(globalThis,'localStorage')
  }
})
