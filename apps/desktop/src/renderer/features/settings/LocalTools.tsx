import { uiText } from '../../../bridge/locale'
import { AddMcp, CredentialInputs, takeCredentials } from './McpCredentials'
import { useEffect, useRef, useState } from 'react'
import type { Host } from '../../../bridge/api'
import type { PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { Modal, Status, explain, useLoad } from '../../ui/common'

type Scan = NonNullable<PreferenceReply['scan']>
type Preview = NonNullable<PreferenceReply['preview']>
type Bot = NonNullable<PreferenceReply['gateway']>['bots'][number]
type Binding = Extract<PreferenceAction,{op:'botBinding'}>

export function LocalPackage({host,kind,refresh}:{host?:Host;kind:Scan['kind'];refresh:()=>void}) {
  const [open,show] = useState(false)
  if (!host?.local || host.demo || host.readOnly || !host.online || !host.controls || !host.controlWrite) return null
  const name = kind==='skill'?uiText('本机技能', "Local Skills"):uiText('本机 MCP 包', "Local MCP packages")
  return <>
    {kind==='mcp' && <AddMcp key={host.scope} scope={host.scope} refresh={refresh}/>}
    <button type="button" onClick={()=>show(true)}>{uiText("添加或更新", "Add or update")}{name}</button>
    {open && <PackageDialog key={host.scope} scope={host.scope} name={name} kind={kind}
      close={()=>show(false)} refresh={refresh}/>}
  </>
}

function PackageDialog({name,scope,kind,close,refresh}:{
  name:string;scope:string;kind:Scan['kind'];close:()=>void;refresh:()=>void
}) {
  const [scan,scanned] = useState<Scan>()
  const [review,reviewed] = useState<Preview>()
  const [pending,status] = useState('')
  const [error,fail] = useState('')
  const [done,finish] = useState(false)
  const [offset,page] = useState(0)
  const locked=useRef(false)
  const alive=useRef(false)
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[])
  async function run(index?:number,form?:HTMLFormElement) {
    if (locked.current) return
    locked.current=true
    fail('')
    status(review?uiText('正在校验并安装…', "Verifying and installing…"):index===undefined?uiText('请选择来源目录，正在等待扫描结果…', "Choose source folder. Waiting for scan…"):uiText('正在核对安装版本…', "Checking installed version…"))
    try {
      if (review) {
        if (!form) throw Error('INVALID_INPUT')
        const credentials=takeCredentials(form)
        const result=await window.desktop.preferences(scope,{op:'packageInstall',kind,token:review.token,confirmed:true,
          ...(credentials.length && {credentials})})
        if(!alive.current) return
        if(!result.saved) throw Error('TARGET_CHANGED')
        finish(true)
        reviewed(undefined)
      } else if (index!==undefined && scan) {
        const {preview}=await window.desktop.preferences(scope,{op:'packagePreview',token:scan.token,index})
        if (!preview || preview.kind!==kind || preview.name!==scan.candidates[index].name) throw Error('TARGET_CHANGED')
        if(alive.current) reviewed(preview)
      } else {
        const result=await window.desktop.preferences(scope,{op:'packageScan',kind})
        if(alive.current && result.scan) {scanned(result.scan);page(0)}
      }
    } catch(e) {
      if(review) {reviewed(undefined);scanned(undefined)}
      fail(explain(e)+(review?uiText(' 请先核对安装列表，确认结果后再重新扫描。', " Check installed items before scanning again."):''))
    } finally {locked.current=false;status('')}
  }
  const exit=()=>{ if(!locked.current){close();if(done || error)refresh()} }
  return <Modal label={name} close={exit}><div className="operation-panel">
    {done ? <p role="status">{uiText("安装完成。角色关联和会话授权需单独设置。", "Installed. Role assignments and session permissions are separate.")}</p> :
      <form onSubmit={e=>{e.preventDefault();if(review)void run(undefined,e.currentTarget)}}><fieldset disabled={!!pending}>
      {!review ? <>
        <span>{uiText("从可信的本机目录扫描。扫描不会安装或启用候选项。", "Scan a trusted local folder without installing or enabling candidates.")}</span>
        <button type="button" onClick={()=>void run()}>{uiText("选择目录", "Select folder")}</button>
        {scan?.candidates.slice(offset,offset+30).map(item=><button type="button" key={item.index}
          onClick={()=>void run(item.index)}>{item.name} · {item.transport ?? (item.location || uiText('根目录', "Roots"))}
          {item.requiresConfiguration && uiText(' · 需要填写凭据', " · Credentials required")}</button>)}
        <footer>
          {offset>0 && <button type="button" onClick={()=>page(offset-30)}>{uiText("上一页", "Previous page")}</button>}
          {scan && offset+30<scan.candidates.length && <button type="button" onClick={()=>page(offset+30)}>{uiText("下一页", "Next page")}</button>}
        </footer>
      </> : <>
        <strong>{review.update?uiText('更新', "Update"):uiText('安装', "Install")}「{review.name}」</strong>
        <small>SHA-256 · {review.hash}</small>
        {kind==='mcp' && <p className="warning">{uiText("验证服务会启动包内程序或连接包指定的服务。仅安装你信任的来源。", "Verification runs bundled code or connects to the specified service. Only install trusted sources.")}</p>}
        {review.fields && <CredentialInputs key={review.token} fields={review.fields} fixed/>}
        <footer><button type="button" onClick={()=>reviewed(undefined)}>{uiText("返回选择", "Back to selection")}</button>
          <button type="submit" className="primary">{review.update?uiText('确认更新', "Confirm update"):uiText('确认安装', "Confirm installation")}</button></footer>
      </>}
    </fieldset></form>}
    {pending && <span role="status">{pending}</span>}
    {error && <span role="alert" className="warning">{error}</span>}
    <footer><button disabled={!!pending} onClick={exit}>{done?uiText('完成', "Done"):uiText('关闭', "Close")}</button></footer>
  </div></Modal>
}

export function GatewayFolders({host,folders,refresh}:{
  host:Host;folders:NonNullable<NonNullable<PreferenceReply['gateway']>['folders']>;refresh:()=>void
}) {
  const [remove,ask]=useState<number>()
  const [busy,setBusy]=useState(false)
  const [error,fail]=useState('')
  const locked=useRef(false)
  const {revision,paths}=folders
  async function change(index?:number) {
    if(locked.current)return
    locked.current=true
    setBusy(true);ask(undefined);fail('')
    try {
      const reply=await window.desktop.preferences(host.scope,index===undefined ?
        {op:'addGatewayFolder',revision} : {op:'removeGatewayFolder',revision,index,confirmed:true})
      if(reply.saved)refresh()
    } catch(err){fail(explain(err))}
    finally {locked.current=false;setBusy(false)}
  }
  return <>
    <h3 className="subheading">{uiText("受信工作区 ·", "Trusted workspace ·")} {paths.length}</h3>
    <div className="group">
      {paths.map((path,i)=><section key={path}>
        <span className="clip" title={path}>{path}</span>
        <button disabled={busy} aria-label={uiText('移除信任 ', "Remove trust ")+path} onClick={()=>ask(i)}>{uiText("移除信任", "Remove trust")}</button>
      </section>)}
      <section><button disabled={busy} onClick={()=>void change()}>{uiText("选择本机目录…", "Choose local folder…")}</button></section>
    </div>
    {error && <p role="alert">{error} <button onClick={refresh}>{uiText("刷新", "Refresh")}</button></p>}
    {remove!==undefined && <Modal label={uiText("移除工作区信任", "Remove workspace trust")} close={()=>ask(undefined)}>
      <div className="operation-panel">
        <span title={paths[remove]}>{paths[remove]}</span>
        <p>{uiText("移除后，机器人不能再从工作区列表选择此目录创建会话。现有会话和目录中的文件保留。", "The bot can no longer select this folder for new sessions. Existing sessions and files remain.")}</p>
        <footer><button onClick={()=>ask(undefined)}>{uiText("取消", "Cancel")}</button>
          <button onClick={()=>void change(remove)}>{uiText("确认移除", "Confirm removal")}</button></footer>
      </div>
    </Modal>}
  </>
}

export function AddGatewayBot({host,refresh}:{host:Host;refresh:()=>void}) {
  const [open,show]=useState(false)
  if (!host.local || host.demo || host.readOnly || !host.online || !host.controls || !host.controlWrite) return null
  return <>
    <button type="button" onClick={()=>show(true)}>{uiText("添加飞书机器人", "Add Feishu bot")}</button>
    {open && <GatewayDialog scope={host.scope} close={()=>show(false)} refresh={refresh}/>}
  </>
}

function GatewayDialog({scope,close,refresh}:{scope:string;close:()=>void;refresh:()=>void}) {
  const [version,load]=useState(0)
  const [busy,setBusy]=useState(false)
  const [notice,notify]=useState('')
  const [method,choose]=useState<'profile'|'credentials'>('profile')
  const [brand,select]=useState<'feishu'|'lark'>('feishu')
  const locked=useRef(false)
  const {value,error}=useLoad(()=>window.desktop.preferences(scope,{op:'botOptions'}),scope+'/'+version)
  const options=value?.botOptions
  const dismiss=()=>{if(!locked.current)close()}
  function retry(){if(!locked.current){notify('');load(v=>v+1)}}
  async function submit(form:HTMLFormElement) {
    if (!options || locked.current || notice) return
    const fields=new FormData(form)
    const source=method==='profile' ?
      {kind:method,revision:String(fields.get('profile'))} as const :
      {kind:method,brand,appId:String(fields.get('appId')).trim(),appSecret:String(fields.get('appSecret'))} as const
    // The secret is never React state. Clear the native field before awaiting IPC.
    form.reset()
    locked.current=true
    setBusy(true)
    try {
      const reply=await window.desktop.preferences(scope,{op:'botCreate',source,revision:options.revision,confirmed:true})
      if (!reply.saved) throw Error('FEISHU_SETUP_UNCONFIRMED')
      close()
      refresh()
    } catch(err){notify(explain(err))}
    finally {locked.current=false;setBusy(false)}
  }
  return <Modal label={uiText("添加飞书机器人", "Add Feishu bot")} close={dismiss}>
    {!options ? <Status error={error} retry={retry}/> :
      <form className="operation-panel" autoComplete="off" onSubmit={event=>{event.preventDefault();void submit(event.currentTarget)}}>
        <fieldset disabled={busy || !!notice}>
          <div className="segmented">
            <button type="button" aria-pressed={method==='profile'} onClick={()=>choose('profile')}>{uiText("现有 CLI 配置", "Existing CLI profile")}</button>
            <button type="button" aria-pressed={method==='credentials'} onClick={()=>choose('credentials')}>{uiText("应用凭据", "App credentials")}</button>
          </div>
          {method==='profile' ? options.profiles.length ? <label>{uiText("本机配置", "Local configuration")}
            <select name="profile" required>{options.profiles.map(p=><option key={p.revision} value={p.revision}>
              {p.name} · {p.brand==='lark'?'Lark':uiText('飞书', "Feishu")}
            </option>)}</select>
          </label> : <p>{uiText("没有可添加的本机配置。请先确认应用是否已经登记，或改用应用凭据。", "No local profiles available. Check if this app is already registered or use app credentials.")}</p> : <>
            <div className="segmented">
              <button type="button" aria-pressed={brand==='feishu'} onClick={()=>select('feishu')}>{uiText("飞书", "Feishu")}</button>
              <button type="button" aria-pressed={brand==='lark'} onClick={()=>select('lark')}>Lark</button>
            </div>
            <label>App ID<input name="appId" required maxLength={128} autoComplete="off" spellCheck={false}/></label>
            <label>App Secret<input name="appSecret" required maxLength={1024} type="password" autoComplete="new-password"/></label>
            <small>{uiText("凭据交给本机 lark-cli 创建配置，提交后清空输入框。", "Local lark-cli uses the credentials to create a profile. The form clears after submission.")}</small>
          </>}
          <p>{uiText("新机器人默认停用。启用后可生成一次性配对码。", "New bots start disabled. Enable to generate a one-time pairing code.")}</p>
        </fieldset>
        {notice && <p role="alert">{notice}</p>}
        <footer><button type="button" disabled={busy} onClick={dismiss}>{uiText("取消", "Cancel")}</button>
          <button type="button" disabled={busy} onClick={retry}>{uiText("刷新本机配置", "Refresh local profiles")}</button>
          <button type="submit" className="primary" disabled={busy || !!notice || (method==='profile' && !options.profiles.length)}>
            {busy?uiText('正在添加…', "Adding…"):uiText('确认添加', "Confirm addition")}
          </button></footer>
      </form>}
  </Modal>
}

export function BotBindings({bot,host,refresh}:{bot:Bot;host:Host;refresh:()=>void}) {
  const [intent,ask]=useState<{label:string;input:Binding}>()
  const [pairing,pair]=useState<PreferenceReply['pairing']>()
  const [error,fail]=useState('')
  const [busy,disable]=useState(false)
  const locked=useRef(false)
  const info=bot.pairing
  useEffect(()=>{
    if(!pairing) return
    const clear=()=>pair(undefined)
    const hide=()=>{if(document.hidden)clear()}
    const timer=setTimeout(clear,Math.max(0,Date.parse(pairing.expiresAt)-Date.now()))
    document.addEventListener('visibilitychange',hide)
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',hide)}
  },[pairing])
  if(!host.local || !host.controlWrite || !info) return null
  const action=(label:string,operation:Binding['operation'],target:string|null)=>
    <button type="button" disabled={busy} onClick={()=>{pair(undefined);ask({label,input:{
      op:'botBinding',id:bot.id,operation,target,revision:info.revision,confirmed:true}})}}>{label}</button>
  async function apply(input:Binding) {
    if(locked.current)return
    locked.current=true
    disable(true);fail('');ask(undefined)
    try {
      const data=await window.desktop.preferences(host.scope,input)
      if(data.pairing)pair(data.pairing)
      else if(data.saved===bot.id)refresh()
      else throw Error('TARGET_CHANGED')
    } catch(e) {fail(explain(e)+uiText(' 请刷新后核对机器人状态。', " Refresh to verify bot status."))}
    finally {locked.current=false;disable(false)}
  }
  return <div>
    {info.rotation && <BotCredentials scope={host.scope} bot={bot} mode={info.rotation} revision={info.revision} refresh={refresh}/>}
    {info.needsSetup && <small role="status">{uiText("卡片交互尚未配置", "Card interactions not configured")}</small>}
    {bot.connected && bot.enabled && action(uiText('生成一次性配对码', "Generate one-time code"),'pair',null)}
    {info.assignmentId && action(uiText('释放已分配的会话', "Release assigned session"),'release',info.assignmentId)}
    {info.bindings.map(binding=><div key={binding.id}>
      <small>{uiText("配对于", "Paired with ")} {new Date(binding.verifiedAt).toLocaleString()} · {binding.id.slice(-6)}</small>
      {action(uiText('解除配对', "Unpair"),'unbind',binding.id)}
    </div>)}
    {intent && <Modal label={intent.label} close={()=>ask(undefined)}><div className="operation-panel">
      <strong>{bot.name}</strong>
      <span>{intent.input.operation==='pair'?uiText('仅向你信任的飞书用户提供此码。生成新码会作废旧码。', "Share this code only with trusted Feishu users. A new code invalidates the old one."):
        intent.input.operation==='release'?uiText('解除本次会话分配，保留配对和会话内容。', "Release this session assignment while retaining pairing and session content."):uiText('立即撤销该配对及其会话分配。', "Revoke this pairing and its session assignments immediately.")}</span>
      {intent.input.target && <small>{uiText("目标编号 ·", "Target ID ·")} {intent.input.target}</small>}
      <footer><button onClick={()=>ask(undefined)}>{uiText("取消", "Cancel")}</button>
        <button className="primary" onClick={()=>void apply(intent.input)}>{uiText("确认", "Confirm")}</button></footer>
    </div></Modal>}
    {pairing && <Modal label={uiText('配对 · ', "Pairing · ")+bot.name} close={()=>pair(undefined)}><div className="operation-panel">
      <strong>{pairing.code}</strong><span>{uiText("有效期至", "Valid until")} {new Date(pairing.expiresAt).toLocaleTimeString()}</span>
      <footer><button onClick={()=>pair(undefined)}>{uiText("隐藏", "Hide")}</button></footer>
    </div></Modal>}
    {error && <p role="alert">{error}</p>}
  </div>
}

type Installation=NonNullable<PreferenceReply['installation']>
type Operation=NonNullable<PreferenceReply['maintenance']>['operation']
const installationStatus={available:uiText('可用', "Available"),unavailable:uiText('不可用', "Unavailable"),unknown:uiText('尚未检测', "Not tested"),authentication_required:uiText('需要凭据', "Credentials required")}
const buttons={check:uiText('检测工具', "Check tools"),remove:uiText('移除安装', "Remove installation"),rollback:uiText('回退版本', "Roll back version")}

export function InstallationDetails({host,id,kind,refresh}:{
  host:Host;id:string;kind:Scan['kind'];refresh:()=>void
}) {
  const [open,show]=useState(false)
  if(!host.local || !host.online || host.demo || host.readOnly || !host.controlWrite || !host.controls)return null
  return <>
    <button type="button" onClick={()=>show(true)}>{uiText("安装详情", "Installation details")}</button>
    {open && <InstallationDialog key={host.scope+id} {...{id,kind,refresh}} scope={host.scope} close={()=>show(false)}/>}
  </>
}

function InstallationDialog({scope,id,kind,refresh,close}:{
  scope:string;id:string;kind:Scan['kind'];refresh:()=>void;close:()=>void
}) {
  const [entry,show]=useState<Installation>()
  const [editing,edit]=useState(false)
  const [review,ask]=useState<{operation:Operation;targetRevision:number|null}>()
  const [error,fail]=useState('')
  const [done,finish]=useState('')
  const [busy,wait]=useState(false)
  const lock=useRef(false)
  useEffect(()=>{
    let alive=true
    void window.desktop.preferences(scope,{op:'packageInspect',kind,id}).then(result=>{
      if(!result.installation)throw Error('TARGET_CHANGED')
      if(alive)show(result.installation)
    }).catch(e=>{if(alive)fail(explain(e))})
    return ()=>{alive=false}
  },[scope,id,kind])
  const exit=()=>{
    if(lock.current)return
    close()
    if(done || error) refresh()
  }
  async function submit() {
    if(!review || !entry || lock.current)return
    lock.current=true
    wait(true)
    try {
      const {maintenance}=await window.desktop.preferences(scope,{
        op:'packageMaintain',id,kind,token:entry.token,confirmed:true,...review})
      if(!maintenance)throw Error('TARGET_CHANGED')
      finish(maintenance.operation==='check' ? (maintenance.available?uiText('已检测，服务可用。', "Check passed. Service available."):uiText('服务尚不可用，请核对主机配置。', "Service unavailable. Check host settings.")) :
        buttons[maintenance.operation]+uiText('已完成。', "Completed.")+(maintenance.cleanupPending?uiText('部分文件或凭据仍待主机清理。', "Some files or credentials still need host cleanup."):''))
    }catch(e){fail(explain(e)+uiText(' 请重新核对主机上的安装状态。', " Check installation status on the host."))}
    finally {lock.current=false;wait(false)}
  }
  async function replace(form:HTMLFormElement) {
    if (!entry || lock.current)return
    lock.current=true
    wait(true)
    try {
      const credentials=takeCredentials(form)
      const reply=await window.desktop.preferences(scope,{op:'mcpCredentials',token:entry.token,id,confirmed:true,credentials})
      if(reply.saved!==id)throw Error('TARGET_CHANGED')
      finish(uiText('已更新服务凭据并重新检测。角色和会话的授权保持不变。', "Credentials updated and retested. Role and session permissions unchanged."))
    }catch(e){fail(explain(e)+uiText(' 请重新核对主机上的安装状态。', " Check installation status on the host."))}
    finally{lock.current=false;wait(false)}
  }
  const request=(operation:Operation,targetRevision:number|null=null)=>(
    <button type="button" onClick={()=>ask({operation,targetRevision})}>{buttons[operation]}{targetRevision!==null && ' '+targetRevision}</button>
  )
  const server=entry?.server
  return <Modal label={uiText("安装详情", "Installation details")} close={exit}><div className="operation-panel">
    {done ? <p role="status">{done}</p> : error ? <p role="alert">{error}</p> : !entry ?
      <p role="status">{uiText("读取安装状态…", "Reading installation status…")}</p> : <>
      <strong>{entry.name}</strong>
      <span>{uiText("关联角色 ·", "Linked roles ·")} {entry.roleCount}{entry.roles.length>0 && '（'+entry.roles.join('、')+(entry.roles.length<entry.roleCount?'…':'')+'）'}</span>
      {entry.activeSessions>0 && <p role="status">{entry.activeSessions} {uiText("个活跃会话正在使用，暂时不能移除。", " active sessions are using this. Removal unavailable.")}</p>}
      {server && <>
        <span>{uiText("配置版本", "Configuration version")} {server.version} · {installationStatus[server.status]} {uiText("· 最近发现", "· Last found ")} {server.toolCount} {uiText("个工具", " tools")}</span>
        {server.checkedAt && <small>{uiText("上次检测于", "Last checked ")} {new Date(server.checkedAt).toLocaleString()}</small>}
        <span>{uiText("托管副本", "Managed copies")} {entry.managedCopies} {uiText("个 · 凭据引用", " · Credential references ")} {entry.credentialCount} {uiText("项", " items")}</span>
        <small>{uiText("检测仅确认服务状态。具体调用权限由主机和会话控制。", "Checks confirm service status only. Host and session permissions govern tool calls.")}</small>
        {server.builtin && <small>{uiText("内置服务仅支持停用。", "Built-in services can only be disabled.")}</small>}
      </>}
      {editing && server?.credentials ? <form onSubmit={e=>{e.preventDefault();void replace(e.currentTarget)}}>
        <fieldset disabled={busy}>
          <CredentialInputs fields={server.credentials} required/>
          <p className="warning">{uiText("将用新凭据启动已登记的程序或连接服务，检测通过后替换原凭据。", "Start the registered program or connect with new credentials. Replace the old credentials after a successful check.")}</p>
          <footer><button type="button" onClick={()=>edit(false)}>{uiText("取消", "Cancel")}</button>
            <button type="submit">{busy?uiText('检测中…', "Checking…"):uiText('确认更新凭据', "Confirm credential update")}</button></footer>
        </fieldset>
      </form> : review ? <>
        <strong>{uiText("确认", "Confirm")}{buttons[review.operation]}{review.targetRevision!==null && ' '+review.targetRevision}</strong>
        <p className="warning">{review.operation==='remove'
          ? uiText('将解除上述角色关联，移除登记并清理受管资源，保留原始来源。操作无法撤销。', "This permanently removes registration, the above role assignments and managed resources. The original source is preserved.")
          : (review.operation==='rollback'?uiText('将切换安装版本并按主机规则恢复凭据，影响使用此服务的会话。', "Switch the installed version and restore credentials under host policy. This affects sessions using the service."):'')+
            uiText('验证会启动已安装的程序或连接指定服务，请确认来源可信。', "Verification runs the installed program or connects to the service. Verify the source first.")}</p>
        <footer><button disabled={busy} onClick={()=>ask(undefined)}>{uiText("取消", "Cancel")}</button>
          <button disabled={busy} onClick={()=>void submit()}>{busy?uiText('处理中…', "Processing…"):uiText('确认', "Confirm")+buttons[review.operation]}</button></footer>
      </> : <>
        {entry.versions.map(v=><div key={v.revision}>
          <small>{new Date(v.retainedAt).toLocaleString()} · {v.usesCredentials?uiText('含凭据引用 · ', "Credential references · "):''}SHA-256 {v.hash}</small>
          {request('rollback',v.revision)}
        </div>)}
        {entry.events.length>0 && <details><summary>{uiText("最近运行记录", "Recent runs")}</summary>
          {entry.events.map((event,index)=><p key={index}>{new Date(event.createdAt).toLocaleString()} ·
            {event.stage==='tool-call'?uiText(' 调用工具', " Call tool"):uiText(' 获取工具', " Fetch tools")} · {event.status==='success'?uiText('成功', "Success"):uiText('失败', "Failed")}</p>)}
        </details>}
        <footer>{server?.credentials && <button type="button" onClick={()=>edit(true)}>{uiText("更新凭据", "Update credentials")}</button>}
          {server && request('check')}{entry.removable && request('remove')}</footer>
      </>}
    </>}
    <footer><button disabled={busy} onClick={exit}>{uiText("关闭", "Close")}</button></footer>
  </div></Modal>
}

function BotCredentials({scope,bot,mode,revision,refresh}:{
  scope:string;bot:Bot;mode:'external'|'managed';revision:string;refresh:()=>void
}) {
  const [open,show]=useState(false)
  const [busy,wait]=useState(false)
  const [done,finish]=useState('')
  const [error,fail]=useState('')
  const lock=useRef(false)
  const close=()=>{if(!lock.current){show(false);if(done || error)refresh()}}
  async function update(form:HTMLFormElement) {
    if(lock.current)return
    lock.current=true
    wait(true)
    const input=form.querySelector('input')!
    const appSecret=input.value
    input.value=''
    try {
      const reply=await window.desktop.preferences(scope,{op:'botCredentials',id:bot.id,revision,appSecret,confirmed:true})
      if(reply.saved!==bot.id)throw Error('TARGET_CHANGED')
      finish(uiText('已核对身份并更新凭据。机器人仍然停用。', "Identity verified and credentials updated. The bot remains disabled.")+(reply.cleanupPending?uiText('旧受管配置仍待清理。', "Previous managed configuration awaiting cleanup."):''))
    } catch(e) {fail(explain(e))}
    finally {lock.current=false;wait(false)}
  }
  return <>
    <button type="button" onClick={()=>{finish('');fail('');show(true)}}>{uiText("更换应用凭据", "Replace app credentials")}</button>
    {open && <Modal label={uiText("更换应用凭据", "Replace app credentials")} close={close}>
      <form className="operation-panel" autoComplete="off" onSubmit={e=>{e.preventDefault();if(!done && !error)void update(e.currentTarget)}}>
        <strong>{bot.name}</strong>
        {error||done ? <p role={error?'alert':'status'}>{error||done}</p> : <>
          <p>{uiText("只更换同一应用的密钥。通过本机 lark-cli 向飞书或 Lark 核对身份，保留当前配对和会话。", "Only replace the secret for this app. Local lark-cli checks the identity with Feishu or Lark. Pairings and sessions remain.")}</p>
          <small>{mode==='managed'?uiText('成功后将清理原受管配置。', "The old managed profile will be removed on success."):uiText('新配置由 Corptie 管理，保留原有的外部 CLI 配置。', "Corptie manages the new profile. External CLI profiles remain.")}</small>
          <label>{uiText("新 App Secret", "New App Secret")}<input type="password" disabled={busy} autoComplete="new-password" required maxLength={1024}/></label>
        </>}
        <footer><button type="button" disabled={busy} onClick={close}>{done||error?uiText('关闭', "Close"):uiText('取消', "Cancel")}</button>
          {!done && !error && <button type="submit" disabled={busy}>{busy?uiText('正在核对身份…', "Verifying identity…"):uiText('确认更换', "Confirm change")}</button>}</footer>
      </form>
    </Modal>}
  </>
}
