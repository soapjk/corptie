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
  const name = kind==='skill'?'本机技能':'本机 MCP 包'
  return <>
    {kind==='mcp' && <AddMcp key={host.scope} scope={host.scope} refresh={refresh}/>}
    <button type="button" onClick={()=>show(true)}>添加或更新{name}</button>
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
    status(review?'正在校验并安装…':index===undefined?'请选择来源目录，正在等待扫描结果…':'正在核对安装版本…')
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
      fail(explain(e)+(review?' 请先核对安装列表，确认结果后再重新扫描。':''))
    } finally {locked.current=false;status('')}
  }
  const exit=()=>{ if(!locked.current){close();if(done || error)refresh()} }
  return <Modal label={name} close={exit}><div className="operation-panel">
    {done ? <p role="status">安装完成。角色关联和会话授权需单独设置。</p> :
      <form onSubmit={e=>{e.preventDefault();if(review)void run(undefined,e.currentTarget)}}><fieldset disabled={!!pending}>
      {!review ? <>
        <span>从可信的本机目录扫描。扫描不会安装或启用候选项。</span>
        <button type="button" onClick={()=>void run()}>选择目录</button>
        {scan?.candidates.slice(offset,offset+30).map(item=><button type="button" key={item.index}
          onClick={()=>void run(item.index)}>{item.name} · {item.transport ?? (item.location || '根目录')}
          {item.requiresConfiguration && ' · 需要填写凭据'}</button>)}
        <footer>
          {offset>0 && <button type="button" onClick={()=>page(offset-30)}>上一页</button>}
          {scan && offset+30<scan.candidates.length && <button type="button" onClick={()=>page(offset+30)}>下一页</button>}
        </footer>
      </> : <>
        <strong>{review.update?'更新':'安装'}「{review.name}」</strong>
        <small>SHA-256 · {review.hash}</small>
        {kind==='mcp' && <p className="warning">验证服务会启动包内程序或连接包指定的服务。仅安装你信任的来源。</p>}
        {review.fields && <CredentialInputs key={review.token} fields={review.fields} fixed/>}
        <footer><button type="button" onClick={()=>reviewed(undefined)}>返回选择</button>
          <button type="submit" className="primary">{review.update?'确认更新':'确认安装'}</button></footer>
      </>}
    </fieldset></form>}
    {pending && <span role="status">{pending}</span>}
    {error && <span role="alert" className="warning">{error}</span>}
    <footer><button disabled={!!pending} onClick={exit}>{done?'完成':'关闭'}</button></footer>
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
    <h3 className="subheading">受信工作区 · {paths.length}</h3>
    <div className="group">
      {paths.map((path,i)=><section key={path}>
        <span className="clip" title={path}>{path}</span>
        <button disabled={busy} aria-label={'移除信任 '+path} onClick={()=>ask(i)}>移除信任</button>
      </section>)}
      <section><button disabled={busy} onClick={()=>void change()}>选择本机目录…</button></section>
    </div>
    {error && <p role="alert">{error} <button onClick={refresh}>刷新</button></p>}
    {remove!==undefined && <Modal label="移除工作区信任" close={()=>ask(undefined)}>
      <div className="operation-panel">
        <span title={paths[remove]}>{paths[remove]}</span>
        <p>移除后，机器人不能再从工作区列表选择此目录创建会话。现有会话和目录中的文件保留。</p>
        <footer><button onClick={()=>ask(undefined)}>取消</button>
          <button onClick={()=>void change(remove)}>确认移除</button></footer>
      </div>
    </Modal>}
  </>
}

export function AddGatewayBot({host,refresh}:{host:Host;refresh:()=>void}) {
  const [open,show]=useState(false)
  if (!host.local || host.demo || host.readOnly || !host.online || !host.controls || !host.controlWrite) return null
  return <>
    <button type="button" onClick={()=>show(true)}>添加飞书机器人</button>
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
  return <Modal label="添加飞书机器人" close={dismiss}>
    {!options ? <Status error={error} retry={retry}/> :
      <form className="operation-panel" autoComplete="off" onSubmit={event=>{event.preventDefault();void submit(event.currentTarget)}}>
        <fieldset disabled={busy || !!notice}>
          <div className="segmented">
            <button type="button" aria-pressed={method==='profile'} onClick={()=>choose('profile')}>现有 CLI 配置</button>
            <button type="button" aria-pressed={method==='credentials'} onClick={()=>choose('credentials')}>应用凭据</button>
          </div>
          {method==='profile' ? options.profiles.length ? <label>本机配置
            <select name="profile" required>{options.profiles.map(p=><option key={p.revision} value={p.revision}>
              {p.name} · {p.brand==='lark'?'Lark':'飞书'}
            </option>)}</select>
          </label> : <p>没有可添加的本机配置。请先确认应用是否已经登记，或改用应用凭据。</p> : <>
            <div className="segmented">
              <button type="button" aria-pressed={brand==='feishu'} onClick={()=>select('feishu')}>飞书</button>
              <button type="button" aria-pressed={brand==='lark'} onClick={()=>select('lark')}>Lark</button>
            </div>
            <label>App ID<input name="appId" required maxLength={128} autoComplete="off" spellCheck={false}/></label>
            <label>App Secret<input name="appSecret" required maxLength={1024} type="password" autoComplete="new-password"/></label>
            <small>凭据交给本机 lark-cli 创建配置，提交后清空输入框。</small>
          </>}
          <p>新机器人默认停用。启用后可生成一次性配对码。</p>
        </fieldset>
        {notice && <p role="alert">{notice}</p>}
        <footer><button type="button" disabled={busy} onClick={dismiss}>取消</button>
          <button type="button" disabled={busy} onClick={retry}>刷新本机配置</button>
          <button type="submit" className="primary" disabled={busy || !!notice || (method==='profile' && !options.profiles.length)}>
            {busy?'正在添加…':'确认添加'}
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
    } catch(e) {fail(explain(e)+' 请刷新后核对机器人状态。')}
    finally {locked.current=false;disable(false)}
  }
  return <div>
    {info.rotation && <BotCredentials scope={host.scope} bot={bot} mode={info.rotation} revision={info.revision} refresh={refresh}/>}
    {info.needsSetup && <small role="status">卡片交互尚未配置</small>}
    {bot.connected && bot.enabled && action('生成一次性配对码','pair',null)}
    {info.assignmentId && action('释放已分配的会话','release',info.assignmentId)}
    {info.bindings.map(binding=><div key={binding.id}>
      <small>配对于 {new Date(binding.verifiedAt).toLocaleString()} · {binding.id.slice(-6)}</small>
      {action('解除配对','unbind',binding.id)}
    </div>)}
    {intent && <Modal label={intent.label} close={()=>ask(undefined)}><div className="operation-panel">
      <strong>{bot.name}</strong>
      <span>{intent.input.operation==='pair'?'仅向你信任的飞书用户提供此码。生成新码会作废旧码。':
        intent.input.operation==='release'?'解除本次会话分配，保留配对和会话内容。':'立即撤销该配对及其会话分配。'}</span>
      {intent.input.target && <small>目标编号 · {intent.input.target}</small>}
      <footer><button onClick={()=>ask(undefined)}>取消</button>
        <button className="primary" onClick={()=>void apply(intent.input)}>确认</button></footer>
    </div></Modal>}
    {pairing && <Modal label={'配对 · '+bot.name} close={()=>pair(undefined)}><div className="operation-panel">
      <strong>{pairing.code}</strong><span>有效期至 {new Date(pairing.expiresAt).toLocaleTimeString()}</span>
      <footer><button onClick={()=>pair(undefined)}>隐藏</button></footer>
    </div></Modal>}
    {error && <p role="alert">{error}</p>}
  </div>
}

type Installation=NonNullable<PreferenceReply['installation']>
type Operation=NonNullable<PreferenceReply['maintenance']>['operation']
const installationStatus={available:'可用',unavailable:'不可用',unknown:'尚未检测',authentication_required:'需要凭据'}
const buttons={check:'检测工具',remove:'移除安装',rollback:'回退版本'}

export function InstallationDetails({host,id,kind,refresh}:{
  host:Host;id:string;kind:Scan['kind'];refresh:()=>void
}) {
  const [open,show]=useState(false)
  if(!host.local || !host.online || host.demo || host.readOnly || !host.controlWrite || !host.controls)return null
  return <>
    <button type="button" onClick={()=>show(true)}>安装详情</button>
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
      finish(maintenance.operation==='check' ? (maintenance.available?'已检测，服务可用。':'服务尚不可用，请核对主机配置。') :
        buttons[maintenance.operation]+'已完成。'+(maintenance.cleanupPending?'部分文件或凭据仍待主机清理。':''))
    }catch(e){fail(explain(e)+' 请重新核对主机上的安装状态。')}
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
      finish('已更新服务凭据并重新检测。角色和会话的授权保持不变。')
    }catch(e){fail(explain(e)+' 请重新核对主机上的安装状态。')}
    finally{lock.current=false;wait(false)}
  }
  const request=(operation:Operation,targetRevision:number|null=null)=>(
    <button type="button" onClick={()=>ask({operation,targetRevision})}>{buttons[operation]}{targetRevision!==null && ' '+targetRevision}</button>
  )
  const server=entry?.server
  return <Modal label="安装详情" close={exit}><div className="operation-panel">
    {done ? <p role="status">{done}</p> : error ? <p role="alert">{error}</p> : !entry ?
      <p role="status">读取安装状态…</p> : <>
      <strong>{entry.name}</strong>
      <span>关联角色 · {entry.roleCount}{entry.roles.length>0 && '（'+entry.roles.join('、')+(entry.roles.length<entry.roleCount?'…':'')+'）'}</span>
      {entry.activeSessions>0 && <p role="status">{entry.activeSessions} 个活跃会话正在使用，暂时不能移除。</p>}
      {server && <>
        <span>配置版本 {server.version} · {installationStatus[server.status]} · 最近发现 {server.toolCount} 个工具</span>
        {server.checkedAt && <small>上次检测于 {new Date(server.checkedAt).toLocaleString()}</small>}
        <span>托管副本 {entry.managedCopies} 个 · 凭据引用 {entry.credentialCount} 项</span>
        <small>检测仅确认服务状态。具体调用权限由主机和会话控制。</small>
        {server.builtin && <small>内置服务仅支持停用。</small>}
      </>}
      {editing && server?.credentials ? <form onSubmit={e=>{e.preventDefault();void replace(e.currentTarget)}}>
        <fieldset disabled={busy}>
          <CredentialInputs fields={server.credentials} required/>
          <p className="warning">将用新凭据启动已登记的程序或连接服务，检测通过后替换原凭据。</p>
          <footer><button type="button" onClick={()=>edit(false)}>取消</button>
            <button type="submit">{busy?'检测中…':'确认更新凭据'}</button></footer>
        </fieldset>
      </form> : review ? <>
        <strong>确认{buttons[review.operation]}{review.targetRevision!==null && ' '+review.targetRevision}</strong>
        <p className="warning">{review.operation==='remove'
          ? '将解除上述角色关联，移除登记并清理受管资源，保留原始来源。操作无法撤销。'
          : (review.operation==='rollback'?'将切换安装版本并按主机规则恢复凭据，影响使用此服务的会话。':'')+
            '验证会启动已安装的程序或连接指定服务，请确认来源可信。'}</p>
        <footer><button disabled={busy} onClick={()=>ask(undefined)}>取消</button>
          <button disabled={busy} onClick={()=>void submit()}>{busy?'处理中…':'确认'+buttons[review.operation]}</button></footer>
      </> : <>
        {entry.versions.map(v=><div key={v.revision}>
          <small>{new Date(v.retainedAt).toLocaleString()} · {v.usesCredentials?'含凭据引用 · ':''}SHA-256 {v.hash}</small>
          {request('rollback',v.revision)}
        </div>)}
        {entry.events.length>0 && <details><summary>最近运行记录</summary>
          {entry.events.map((event,index)=><p key={index}>{new Date(event.createdAt).toLocaleString()} ·
            {event.stage==='tool-call'?' 调用工具':' 获取工具'} · {event.status==='success'?'成功':'失败'}</p>)}
        </details>}
        <footer>{server?.credentials && <button type="button" onClick={()=>edit(true)}>更新凭据</button>}
          {server && request('check')}{entry.removable && request('remove')}</footer>
      </>}
    </>}
    <footer><button disabled={busy} onClick={exit}>关闭</button></footer>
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
      finish('已核对身份并更新凭据。机器人仍然停用。'+(reply.cleanupPending?'旧受管配置仍待清理。':''))
    } catch(e) {fail(explain(e))}
    finally {lock.current=false;wait(false)}
  }
  return <>
    <button type="button" onClick={()=>{finish('');fail('');show(true)}}>更换应用凭据</button>
    {open && <Modal label="更换应用凭据" close={close}>
      <form className="operation-panel" autoComplete="off" onSubmit={e=>{e.preventDefault();if(!done && !error)void update(e.currentTarget)}}>
        <strong>{bot.name}</strong>
        {error||done ? <p role={error?'alert':'status'}>{error||done}</p> : <>
          <p>只更换同一应用的密钥。通过本机 lark-cli 向飞书或 Lark 核对身份，保留当前配对和会话。</p>
          <small>{mode==='managed'?'成功后将清理原受管配置。':'新配置由 Corptie 管理，保留原有的外部 CLI 配置。'}</small>
          <label>新 App Secret<input type="password" disabled={busy} autoComplete="new-password" required maxLength={1024}/></label>
        </>}
        <footer><button type="button" disabled={busy} onClick={close}>{done||error?'关闭':'取消'}</button>
          {!done && !error && <button type="submit" disabled={busy}>{busy?'正在核对身份…':'确认更换'}</button>}</footer>
      </form>
    </Modal>}
  </>
}
