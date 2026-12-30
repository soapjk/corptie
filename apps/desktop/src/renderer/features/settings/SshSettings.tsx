import { uiText } from '../../../bridge/locale'
import {useEffect,useRef,useState} from 'react'
import type {SshRequest,SshReply,SavedSsh} from '../../../main/desktopSsh'
import {explain} from '../../ui/common'
import {useDevices} from '../console/Devices'

type Inspection=Extract<SshReply,{kind:'inspection'}>
type Backend=Extract<SshReply,{kind:'backend'}>
const states:Record<string,string>={
  running:uiText('运行中', "Running"),service_offline:uiText('服务已停止', "Service stopped"),available:uiText('可升级', "Upgrade available"),completed:uiText('升级完成', "Upgrade complete"),cancelled:uiText('已取消', "Cancelled"),
  waiting_for_idle:uiText('等待远端任务结束', "Waiting for remote tasks"),checking_result:uiText('核对结果', "Check result"),reconciling:uiText('结果待核实，请重新检查主机', "Result unconfirmed. Check the host again"),
  transferring:uiText('正在传输', "Transferring"),verifying:uiText('正在校验', "Verifying"),activating:uiText('正在启用', "Activating"),cancelling:uiText('正在取消', "Canceling"),
  requires_adoption:uiText('需要在远端接管原有安装', "Adopt the existing installation on the remote host first"),not_installed:uiText('远端尚未安装后端', "No backend installed on remote host"),release_unavailable:uiText('签名发布源暂不可用', "Signed release source unavailable"),
  cancel_unavailable:uiText('当前阶段不可取消', "Cannot cancel at this stage"),invalid_signature:uiText('签名无效，已停止', "Stopped due to invalid signature"),inspection_changed:uiText('检查已过期，请重新检查', "Check expired. Inspect again"),
  failed:uiText('操作失败', "Operation failed"),rolled_back:uiText('已回退', "Rolled back"),recovery_required:uiText('需要在远端恢复服务', "Recovery required on remote host"),service_mismatch:uiText('远端服务身份不匹配', "Remote service identity mismatch"),
  ssh_unavailable:uiText('无法连接 SSH 服务', "SSH unavailable"),launcher_unsupported:uiText('远端启动程序不支持此操作', "Remote launcher does not support this action"),in_progress:uiText('升级进行中', "Upgrading"),
  unsupported_platform:uiText('远端系统不受支持', "Remote platform unsupported"),up_to_date:uiText('已是最新版本', "Latest version installed")
}
const ref=(row:SavedSsh)=>({connectionId:row.connectionId,hostIdentity:row.hostIdentity})
export function SshSettings({scope}:{scope:string}) {
  const {refresh}=useDevices()
  const [visible,show]=useState(false)
  const [catalog,setCatalog]=useState<Extract<SshReply,{kind:'list'}>>()
  const [selected,select]=useState('')
  const [source,edit]=useState('')
  const [label,rename]=useState('')
  const [review,setReview]=useState<Inspection>()
  const [fingerprint,pick]=useState('')
  const [tested,test]=useState(false)
  const [root,setRoot]=useState('')
  const [backend,status]=useState<Backend>()
  const [notice,tell]=useState('')
  const [error,fail]=useState('')
  const [busy,working]=useState(false)
  const active=useRef(true)
  const pending=useRef(false)
  const row=catalog?.connections.find(c=>c.connectionId===selected)
  useEffect(()=>{active.current=true;return ()=>{active.current=false}},[])
  function reset() {
    setReview(undefined); pick(''); test(false); status(undefined); setRoot(''); tell(''); fail('')
  }
  async function run(input:SshRequest) {
    if (pending.current) return
    working(true); pending.current=true; fail(''); tell('')
    try {
      const result=await window.desktop.ssh(scope,input)
      if (!active.current || result.kind==='cancelled') return
      if (result.kind==='inspection') {
        setReview(result);pick(result.keys[0].fingerprint);test(false);rename(result.target.hostname)
      } else if(result.kind==='tested') {
        test(true);tell(result.serviceDetected?uiText('SSH 已连接，检测到 Corptie 服务。', "SSH connected. Corptie service detected."):uiText('SSH 已连接，尚未检测到 Corptie 服务。', "SSH connected. Corptie service not detected."))
      } else if(result.kind==='list') {
        setCatalog(result); reset()
      } else if(result.kind==='workspace') {
        tell(uiText('已检查 ', "Checked ")+result.rootPath+' · '+result.count+uiText(' 个工作树。登记目录不会创建会话。', " worktrees. Registering a folder does not create sessions."))
      } else if(result.kind==='backend') {
        status(result)
      } else {
        if(result.kind==='opened' || result.kind==='disconnected') refresh()
        const next=await window.desktop.ssh(scope,{op:'list'})
        if(!active.current || next.kind!=='list')return
        reset();setCatalog(next)
        if(result.kind==='saved') { select(result.connection.connectionId);edit('');tell(uiText('连接已保存。', "Connection saved.")) }
        if(result.kind==='removed') { select('');tell(uiText('已移除连接。', "Connection removed.")) }
        if(result.kind==='opened') tell(uiText('已连接，可在设备选择器中使用。', "Connected. Available in the device selector."))
        if(result.kind==='disconnected') tell(uiText('工作区已断开。', "Workspace disconnected."))
      }
    } catch(e) {
      if(active.current) fail(explain(e)+('confirmed' in input ? uiText(' 请刷新核对状态，操作不会自动重试。', " Refresh to confirm status. No automatic retry."):''))
    } finally { pending.current=false; if(active.current)working(false) }
  }
  useEffect(()=>{
    if(!visible || !row || error || !backend?.active || !backend.operationId) return
    const operationId=backend.operationId
    const timer=setTimeout(()=>void run({op:'watch',...ref(row),operationId}),1200)
    return ()=>clearTimeout(timer)
  },[visible,backend,row,error])
  return <>
    <h3 className="subheading">{uiText("SSH 远程工作区", "SSH workspaces")}</h3>
    <div className="group">
      <section><div><strong>{uiText("从本机连接其他主机", "Connect to other hosts")}</strong><span>{uiText("使用 Windows OpenSSH。仅在你指定的主机上测试和授权。", "Use Windows OpenSSH to test and authorize only the hosts you specify.")}</span></div>
        <button disabled={busy} onClick={()=>{show(!visible);if(!visible)void run({op:'list'})}}>{visible?uiText('收起', "Collapse"):uiText('管理连接', "Manage connections")}</button>
      </section>
      {visible && <>
        <section><label>{uiText("已保存的连接", "Saved connections")}
          <select disabled={busy} value={selected} onChange={e=>{select(e.target.value);reset()}}>
            <option value="">{uiText("添加连接", "Add connection")}</option>
            {catalog?.connections.map(c=><option key={c.connectionId} value={c.connectionId}>{c.label} · {c.hostAlias}</option>)}
          </select>
        </label><button disabled={busy} onClick={()=>void run({op:'list'})}>{uiText("刷新", "Refresh")}</button></section>
        {row ? <>
          <section><div><strong>{row.label} · {row.hostAlias}</strong><span>{row.hostIdentity}</span></div>
            {row.hostId ? <button disabled={busy} onClick={()=>void run({op:'disconnect',...ref(row),hostId:row.hostId!,confirmed:true})}>
              {uiText("断开工作区…", "Disconnect workspace…")}</button> : <>
              <button disabled={busy} onClick={()=>void run({op:'open',...ref(row),confirmed:true})}>{uiText("连接工作区…", "Connect workspace…")}</button>
              <button disabled={busy} onClick={()=>void run({op:'remove',...ref(row),confirmed:true})}>{uiText("移除…", "Remove…")}</button>
            </>}
          </section>
          <section><div><strong>{uiText("远端后端", "Remote backend")}</strong>
            {backend && <span role="status">{states[backend.state] ?? backend.state}
              {backend.progress!=null && ' · '+backend.progress+'%'}
              {backend.current && ' · '+backend.current.version}{backend.target && ' → '+backend.target.version}
              {backend.blockers?.map(b=>' · '+b.kind+' × '+b.count).join('')}</span>}
          </div>
            <button disabled={busy || backend?.active} onClick={()=>void run({op:'status',...ref(row)})}>{uiText("检查服务", "Check service")}</button>
            <button disabled={busy || backend?.active} onClick={()=>void run({op:'check',...ref(row)})}>{uiText("检查升级", "Check for updates")}</button>
            {backend?.inspectionId && backend.state==='service_offline' &&
              <button disabled={busy} onClick={()=>void run({op:'start',...ref(row),inspectionId:backend.inspectionId!,confirmed:true})}>{uiText("启动…", "Start…")}</button>}
            {backend?.inspectionId && backend.state==='available' &&
              <button disabled={busy} onClick={()=>void run({op:'upgrade',...ref(row),inspectionId:backend.inspectionId!,
                operationId:crypto.randomUUID(),confirmed:true})}>{uiText("升级…", "Upgrade…")}</button>}
            {(row.operationId || backend?.operationId) && !backend?.active &&
              <button disabled={busy} onClick={()=>void run({op:'watch',...ref(row),operationId:(backend?.operationId ?? row.operationId)!})}>{uiText("核对升级结果", "Check upgrade result")}</button>}
            {backend?.active && backend.operationId &&
              <button disabled={busy} onClick={()=>void run({op:'cancel',...ref(row),operationId:backend.operationId!,confirmed:true})}>{uiText("取消升级…", "Cancel upgrade…")}</button>}
          </section>
          <section><div><label>{uiText("远端仓库目录", "Remote repository folder")}<input value={root} disabled={busy} placeholder="/home/user/project" onChange={e=>setRoot(e.target.value)}/></label>
            <span>{uiText("适用于远端 POSIX 路径。会保存目录绑定并检查工作树。", "Enter a remote POSIX path. This saves the folder binding and inspects worktrees.")}</span></div>
            <button disabled={busy || !root.startsWith('/')} onClick={()=>void run({op:'workspace',...ref(row),rootPath:root,confirmed:true})}>{uiText("登记并检查…", "Register and inspect…")}</button>
          </section>
        </> : <>
          <section><div><label>{uiText("SSH 别名或连接命令", "SSH alias or connection command")}
            <input disabled={busy} value={source} list="ssh-aliases" placeholder="ssh user@host"
              onChange={e=>{edit(e.target.value); reset()}}/></label>
            <datalist id="ssh-aliases">{catalog?.aliases.map(alias=><option key={alias} value={alias}/>)}</datalist>
            <span>{uiText("请勿填写密码或私钥内容。密钥路径请使用正斜杠。", "Do not enter passwords or private key contents. Use forward slashes for key paths.")}</span></div>
            <button disabled={busy || !source.trim()} onClick={()=>void run({op:'inspect',source})}>{uiText("读取指纹", "Read fingerprints")}</button>
          </section>
          {review && <section><div>
            <strong>{review.target.user}@{review.target.hostname}:{review.target.port}</strong>
            <span>{review.scanned?uiText('首次读取，必须通过可信渠道核对指纹。', "First contact. Verify the fingerprint through a trusted channel."):uiText('已从本机信任记录读取。', "Read from local trust records.")}</span>
            {review.keys.map(k=><button key={k.fingerprint} disabled={busy} aria-pressed={fingerprint===k.fingerprint}
              onClick={()=>{pick(k.fingerprint);test(false);tell('')}}>{k.algorithm} · {k.fingerprint}</button>)}
            <label>{uiText("连接名称", "Connection name")}<input value={label} disabled={busy} maxLength={200} onChange={e=>rename(e.target.value)}/></label>
          </div>
            <button disabled={busy} onClick={()=>void run({op:'test',source,target:review.target,fingerprint,confirmed:true})}>{uiText("测试连接…", "Test connection…")}</button>
            {tested && <button disabled={busy || !label.trim()} onClick={()=>void run({op:'save',source,target:review.target,
              fingerprint,label,confirmed:true})}>{uiText("保存连接…", "Save connection…")}</button>}
          </section>}
        </>}
        {busy && <p role="status">{uiText("正在读取主机结果…", "Waiting for host…")}</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </>}
    </div>
  </>
}
