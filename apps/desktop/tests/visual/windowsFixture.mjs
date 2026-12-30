// In-memory presentation samples only. There is no transport to a user device.
import {defaults} from '../../src/main/desktopEvents.ts'
export function windowsFixture(host) {
  const childId = 'session:demo-child'
  const child = {workerSessionId:childId,parentWorkerSessionId:'session:corptie-0',title:'检查离线同步',canPreviewArtifacts:true}
  const mail = {messageId:'demo:one',state:'pending',sourceType:'channel',preview:'请复核最新提交。',read:false,
    canHandle:true,createdAt:'2026-12-30 09:30'}
  const memory = {id:'memory:test',version:3,content:'每次提交前先确认当前分支。',kind:'procedure',
    ownerType:'global',ownerId:'user:local',reviewable:false,trustLevel:'trusted',sourceType:'user'}
  const stamp = 'a'.repeat(64)
  let pending
  const only = scope=>{if(scope!==host.scope)throw Error('TARGET_CHANGED')}
  return {
    sharing:()=>({enabled:false,roots:[]}),
    codex:()=>({enabled:false,accounts:[],pending:false}),
    behavior:()=>({value:{...defaults,notifications:true},tray:true,shortcutRegistered:false,supported:true}),
    mute:()=>false,
    preferences(scope,input) {
      only(scope)
      switch(input.op) {
        case 'memory':return {memory:{items:input.status === 'revoked' ?
          [{...memory,id:'memory:off',revoked:true,content:'已停用的旧流程'}] :
          [memory,{...memory,id:'memory:two',content:'提交前还要检查暂存范围。'}],nextCursor:null}}
        case 'memoryHistory':return {audit:{id:memory.id,version:memory.version,history:[
          {id:'audit:one',action:'update',createdAt:'2026-12-30T09:15:00Z',previousContent:'先确认分支。'}]}}
        default:throw Error('NOT_SUPPORTED')
      }
    },
    projectDirectory(input,scope) {
      if (scope !== 'second') throw Error('TARGET_CHANGED')
      const root = 'D:/团队 资料'
      if (input.op === 'roots') return {kind:'roots',roots:[root]}
      if (input.op === 'browse' && input.path === root) return {kind:'directory',page:{path:root,parent:null,directories:['研发组','文档']}}
      if (input.op === 'browse' && input.path === root+'/研发组') return {kind:'directory',page:{path:input.path,parent:root,directories:[]}}
      if (input.op === 'create' && !pending && input.path === root+'/研发组' && input.confirmed === true) {
        pending = input
        return {kind:'unknown'}
      }
      if (input.op === 'receipt' && input.requestId === pending?.requestId && input.name === pending.name)
        return {kind:'created',project:{id:'fixture-project',name:pending.name}}
      throw Error('INVALID_INPUT')
    },
    projectAction(id,input,scope) {
      only(scope)
      if(input.op==='read')return {kind:'info',info:{project:{id,name:'Corptie',tags:['桌面端'],description:'桌面与移动端的会话同步',
        maintenanceBranch:'main'},actions:{edit:{available:true},repairLocalState:{available:true}}}}
      if(input.op==='cleanup')return {kind:'preview',page:{items:input.target ?
        [{...input.target,workerSessionId:input.target.logicalSessionId,title:'输入框交互细节',archived:true,state:'eligible',stamp}] :
        [{sessionId:'task:a',logicalSessionId:'session:a',workerSessionId:'session:a',title:'旧版按钮样式',state:'eligible',stamp},
         {sessionId:'task:b',logicalSessionId:'session:b',workerSessionId:'session:b',title:'远程设备配对',state:'retained',reason:'SESSION_BUSY'}]}}
      throw Error('NOT_SUPPORTED')
    },
    contextAction(id,input) {
      if (!id.startsWith(host.scope+'/') || input.op !== 'read') throw Error('TARGET_CHANGED')
      return {kind:'context',before:{logicalSessionId:'session:corptie-0',resolvedSessionId:'corptie-0',routingVersion:5},
        active:'codex',local:true,providers:[{id:'codex',name:'Codex',available:true},{id:'other',name:'测试引擎',available:true},
          {id:'limited',name:'另一引擎',available:false}],
        references:[{referenceId:'ref:1',ownerSessionId:'corptie-0',targetType:'localFile',status:'available',enabled:true,
          updatedAt:'2026-12-30T01:00:00Z',displayName:'工作台原型.png'}]}
    },
    sessionAction(id,input) {
      if (!id.startsWith(host.scope+'/')) throw Error('TARGET_CHANGED')
      switch(input.op) {
        case 'task':return {kind:'task',info:{workerSession:{title:'整理工作台布局',autoTitleEnabled:false,coordinationEnabled:true},
          actions:{edit:{available:true},restart:{available:true},delete:{available:true}}}}
        case 'plan':return {kind:'plan',info:{writesAllowed:true,checklist:{planId:'demo',revision:6,
          continuation:{mode:'fixed',state:'paused_user',generation:4,canPause:false,canResume:true},
          steps:[{stepId:'one',text:'盘点会话入口',status:'completed',reason:'已核对工作台与归档。'},
            {stepId:'two',text:'验证设备重新连接',status:'inProgress',condition:'断开后恢复原来的会话。'}]}}}
        case 'mailbox':return {kind:'mailbox',filter:input.filter||'pending',sourceType:input.sourceType,
          page:{messages:!input.sourceType || input.sourceType==='channel'?[mail]:[],unread:1,pending:1,writable:true,paused:false}}
        case 'mailDetail':return {kind:'mailDetail',message:{...mail,body:'请复核最新提交，确认后回复。'}}
        case 'children':return {kind:'children',page:{workerSessions:[{id:childId,title:child.title,lifecycleState:'done'}]}}
        case 'delivery':return {kind:'delivery',info:child}
        case 'prepareDelivery':return {kind:'deliveryPreview',title:child.title,childId,requestId:input.requestId,
          files:{deliverables:[],counts:{deliver:0,purge:0,retain:2,legacy:0}},expiresAt:'2026-12-30T17:00:00Z'}
        default:throw Error('NOT_SUPPORTED')
      }
    }
  }
}
