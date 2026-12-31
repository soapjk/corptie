import { uiText } from '../../../bridge/locale'
import { useEffect, useRef, useState } from 'react'
import type { RepositoryOperation as Input, RepositoryResult as Output } from '../../../main/repository'
import type { DeliveryChoice, DeliveryReview } from '../../../main/localDelivery'
import type { Tree, Inventory } from '../../../bridge/management'
import { Modal, explain } from '../../ui/common'
import { label } from './Panel'

type Props = { local:boolean; scope:string; repository:string; tree:Tree; inventory:Inventory; refresh:()=>void }
const choices = { parent:uiText('目标版本', "Target"), source:uiText('来源版本', "Source"), merged:uiText('手动合并', "Merge manually") }
type JobResult = Extract<Output,{kind:'job'}>
type JobAction = (label:string, input:Input, detail?:string)=>React.ReactNode
function ConflictFiles({ result, action, cancel }: { result:JobResult; action:JobAction; cancel:()=>void }) {
  const {job} = result
  const review = job.collisionReview
  const editor = 'editor' in result ? result.editor : undefined
  const [text, setText] = useState(editor?.merged ?? editor?.parent ?? '')
  if (!review || job.status !== 'paused' || job.conflictResolution?.status === 'running') return null
  const {offset,total,selectedCount,draftRevision} = review
  const target = {jobId:job.id,fingerprint:job.planFingerprint, review:review.fingerprint, draftRevision,offset}
  if (editor) return <section>
    <strong>{editor.path}</strong>
    <label>{uiText("目标版本", "Target")}<textarea readOnly rows={5} value={editor.parent}/></label>
    <label>{uiText("来源版本", "Source")}<textarea readOnly rows={5} value={editor.source}/></label>
    <label>{uiText("合并结果", "Merge result")}<textarea rows={7} maxLength={131072} value={text} onChange={e=>setText(e.target.value)}/></label>
    <div className="session-tools">
      <button onClick={()=>setText(editor.parent)}>{uiText("使用目标文本", "Use target text")}</button>
      <button onClick={()=>setText(editor.source)}>{uiText("使用来源文本", "Use source text")}</button>
      <button onClick={cancel}>{uiText("放弃编辑", "Discard edits")}</button>
      {new TextEncoder().encode(text).length <= 131072
        ? action(uiText('保存合并草稿 · ', "Save merge draft · ")+editor.path,{op:'collisionSave',...target,file:{path:editor.path,choice:'merged',text},confirmed:true})
        : <span className="warning">{uiText("合并结果不能超过 128 KiB。", "Merge result must be at most 128 KiB.")}</span>}
    </div>
  </section>
  return <section>
    <strong>{uiText("同名文件 · 已选择", "Matching paths · Selected")} {selectedCount} / {total}</strong>
    <small>{uiText("选择会保存到作业草稿。应用全部选择后，主机将继续集成。", "Choices are saved as a job draft. Integration resumes after all choices are applied.")}</small>
    {review.differentFiles.map(path=>{
      const choice = Object.hasOwn(review.selections,path) ? review.selections[path] : undefined
      return <section key={path}>
        <strong>{path}</strong><small>{choice ? choices[choice] : uiText('未选择', "Not selected")}</small>
        <div className="session-tools">
          {(['parent','source'] as const).map(value=>action(uiText('保留', "Keep")+choices[value],
            {op:'collisionSave',...target,file:{path,choice:value},confirmed:true},path))}
          {action(uiText('对照并编辑', "Compare and edit"),{op:'collisionPage',...target,path})}
        </div>
      </section>
    })}
    <div className="session-tools">
      {offset > 0 && action(uiText('上一页', "Previous page"),{op:'collisionPage',...target,offset:offset-100})}
      {offset+100 < total && action(uiText('下一页', "Next page"),{op:'collisionPage',...target,offset:offset+100})}
      {selectedCount === total && action(uiText('应用全部 ', "Apply all ")+total+uiText(' 项选择并继续集成', " choices and resume integration"),{op:'collisionApply',...target,confirmed:true})}
    </div>
  </section>
}
type DocumentChoice = 'ignore'|'delete'
type Decisions = {path:string;action:DocumentChoice}[]
type LocalReview = Exclude<DeliveryReview,{mode:'push'}>
type FileDecision = Exclude<DeliveryChoice,{kind:'push'}>['decisions'][number]
const options = {ignore:uiText('保留并忽略', "Keep and ignore"),delete:uiText('删除文件', "Delete file"),artifact:uiText('归档并移除', "Archive and remove"),track:uiText('归档并跟踪', "Archive and track"),keep_ignore:uiText('保留忽略', "Keep ignored")}
export function DocumentReview(props:{
  files:NonNullable<JobResult['job']['commitPolicyBlocker']>['files']
  submit:(choices:Decisions,detail:string)=>React.ReactNode
} | {
  review:LocalReview
  submit:(choices:FileDecision[],projectId?:string)=>React.ReactNode
}) {
  const local='review' in props ? props.review : undefined
  const files='review' in props ? props.review.files : props.files
  const [selection,set] = useState(new Map<string,FileDecision['action']>())
  const [owner,choose] = useState(local?.owners.length===1 ? local.owners[0]?.projectId : undefined)
  const [offset,page] = useState(0)
  const decisions:FileDecision[]=[]
  let needsOwner=false
  const keys:FileDecision['action'][]=local?.mode==='residue' ? ['keep_ignore','track'] :
    local ? ['ignore','delete','artifact','track'] : ['ignore','delete']
  for (const file of files) {
    const key=keys.find(k=>k===(file.appliedAction ?? selection.get(file.path)))
    if (!key || !file.supportedActions.includes(key)) continue
    decisions.push({path:file.path,action:key})
    if (!file.appliedAction && (key==='artifact' || key==='track')) needsOwner=true
  }
  function submit() {
    if (decisions.length!==files.length || (needsOwner && !owner)) return null
    if ('review' in props) return props.submit(decisions,needsOwner?owner:undefined)
    const basic=decisions.filter((d):d is Decisions[number]=>d.action==='ignore'||d.action==='delete')
    const deleted=basic.filter(item=>item.action==='delete')
    return basic.length===files.length && props.submit(basic,uiText('忽略 ', "Ignore ")+(files.length-deleted.length)+uiText(' 项', " items")+
      (deleted.length ? uiText('，删除 ', ", delete ")+deleted.map(item=>'「'+item.path+'」').join('、') : ''))
  }
  if (!files.length) return local?.mode==='commit' ? submit() : null
  return <section>
    <strong>{uiText("文档处理 · 已选", "Documents · Selected")} {decisions.length} / {files.length}</strong>
    {local?.mode==='residue' ? <span>{uiText("保留忽略会提交 .gitignore。跟踪会归档当前版本并恢复到集成目标。", "Keeping ignored files commits .gitignore. Tracking archives this version and restores it to the integration target.")}</span> :
      <span>{uiText("忽略会写入 .gitignore。删除会移除原文件。", "Ignoring updates .gitignore. Deletion removes the original file.")}{local ?
        uiText('归档并移除会先保存交付物，再删除原文件。归档并跟踪只授权所列路径和版本。', "Archiving and removing saves the artifact before deleting the original. Tracking authorizes only the listed paths and versions.") :
        uiText('归档或跟踪文档需在有相应权限的主机上另行确认。', "Archiving or tracking requires separate confirmation on an authorized host.")}</span>}
    {local && local.mode!=='commit' && <p>{local.branch} → {local.destination ?? uiText('本次集成目标', "Integration target")} {uiText("· 跟踪授权覆盖本次计划的集成目标。", "· Tracking includes the targets of this integration plan.")}</p>}
    {files.slice(offset,offset+30).map(file=><div key={file.path}>
      <p>{file.path}</p>
      {'contentHash' in file && <small>SHA-256 · {String(file.contentHash)}</small>}
      {file.appliedAction ? <small>{uiText("主机已处理 ·", "Handled by host ·")} {options[file.appliedAction as FileDecision['action']] ?? file.appliedAction}</small> :
        <div className="segmented" role="group" aria-label={file.path}>
          {keys.map(key=>file.supportedActions.includes(key) &&
            <button key={key} type="button" aria-pressed={selection.get(file.path)===key}
              onClick={()=>set(new Map(selection).set(file.path,key))}>{options[key]}</button>)}
        </div>}
    </div>)}
    <div className="session-tools">
      {offset>0 && <button onClick={()=>page(offset-30)}>{uiText("上一页", "Previous page")}</button>}
      {offset+30<files.length && <button onClick={()=>page(offset+30)}>{uiText("下一页", "Next page")}</button>}
    </div>
    {needsOwner && local && <label>{uiText("交付物归属", "Artifact owner")}
      <select value={owner ?? ''} onChange={e=>choose(e.target.value || undefined)}>
        <option value="">{uiText("选择归属项目", "Select owning project")}</option>
        {local.owners.map(o=><option key={o.projectId} value={o.projectId}>{o.title}{o.sessionId && uiText(' · 会话 ', " · Session ")+o.sessionId}</option>)}
      </select>
    </label>}
    {files.length>500 ? <p role="alert">{uiText("文件过多，请在主机上分批处理。", "Too many files. Process smaller batches on the host.")}</p> : submit()}
  </section>
}

export function PushReview({summary:s,submit}:{summary:Extract<DeliveryReview,{mode:'push'}>['summary'];submit:()=>void}) {
  const [offset,page]=useState(0)
  return <section>
    <strong>GitHub · {s.login} · {s.repo}</strong>
    <span>{s.branch} → {s.remote}/{s.upstream}</span>
    <small>{s.base} → {s.head}</small>
    {s.commits.length ? <>
      <p>{uiText("共", "Total ")} {s.commits.length} {uiText("个已有提交。通过 gh 上传", " existing commits. Upload ")} {s.objectCount} {uiText("个对象，不包含未提交改动，不重启服务。", " objects with gh. Uncommitted changes are excluded. Services stay running.")}</p>
      {s.commits.slice(offset,offset+30).map(c=><span key={c.sha}>{c.sha.slice(0,12)} · {c.subject}</span>)}
      <div className="session-tools">
        {offset>0 && <button onClick={()=>page(offset-30)}>{uiText("上一页", "Previous page")}</button>}
        {offset+30<s.commits.length && <button onClick={()=>page(offset+30)}>{uiText("下一页", "Next page")}</button>}
        <button onClick={submit}>{uiText("确认推送范围…", "Review push…")}</button>
      </div>
    </> : <p>{uiText("本地与远端分支已同步。", "Local and remote branches are in sync.")}</p>}
  </section>
}

const jobs = { resume:uiText('退出回滚审阅并恢复', "Leave rollback review and resume"), retry:uiText('重试作业', "Retry job"), cancel:uiText('取消集成', "Cancel integration"), 'resolve-conflict':uiText('请求处理冲突', "Request conflict resolution") }
export function RepositoryActions({ local, scope, repository, tree, inventory, refresh }: Props) {
  const [open, show] = useState(false)
  const [output, set] = useState<Output>()
  const [confirm, ask] = useState<{ label:string; input:Input }>()
  const [busy, working] = useState(false)
  const [error, problem] = useState('')
  const [sources, select] = useState<string[]>([])
  const [message, edit] = useState('')
  const [decision, decide] = useState<'ignore'|'include'>()
  const [offset, page] = useState(0)
  const [changed, mark] = useState(false)
  const waiting = useRef(false)
  const alive = useRef(true)
  const target = { tree:tree.id, branch:tree.branchName ?? '', head:tree.headOid ?? '' }
  const canCommit = !!(target.branch && target.head && tree.dirty && !tree.managed && inventory.writable)
  const candidates = inventory.trees.filter(t => !t.managed && !t.maintenance && !t.isMain && t.id !== tree.id &&
    t.availability === 'available' && t.headOid && t.branchName)
  const latest = output?.kind === 'job' ? output.job.id : inventory.latestJob?.id
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  async function run(input:Input) {
    if (waiting.current) return
    waiting.current = true
    working(true)
    problem('')
    ask(undefined)
    show(true)
    try {
      const value = await window.desktop.repository(scope, repository, input)
      if (!alive.current || value.kind==='deliveryCancelled') return
      if ('confirmed' in input) mark(true)
      if (value.kind === 'generate') edit(value.message)
      else { set(value); page(0); decide(undefined) }
    } catch (e) {
      if ('confirmed' in input) { mark(true); if (input.op !== 'collisionSave') set(undefined) }
      problem(explain(e) + ('confirmed' in input ? uiText(' 请核对主机上的实际状态，未自动重试。', " Check the actual host state. No automatic retry was made.") : ''))
    } finally { working(false); waiting.current = false }
  }
  const job = output?.kind === 'job' || output?.kind === 'rollbackPreview' ? output.job : undefined
  useEffect(() => {
    if (!open || busy || confirm || error || !job || !['queued','running','cancellation_requested','replanning'].includes(job.status)) return
    const timer = setTimeout(() => void run({ op:'job', jobId:job.id }), 4000)
    return () => clearTimeout(timer)
  }, [open, job, busy, confirm, error])
  function close() {
    if (waiting.current) return
    show(false); ask(undefined); set(undefined); problem(''); select([])
    if (changed) { mark(false); refresh() }
  }
  const action = (title:string, input:Input, detail?:string) => <button type="button" key={title} onClick={() =>
    'confirmed' in input && input.op!=='applyDelivery' ? ask({ label:detail ? title+' · '+detail : title, input }) : void run(input)}>{title}</button>
  const files = action(uiText('文件变更', "File changes"), { op:'files', tree:tree.id })
  const plan = output?.kind === 'candidate' ? output.item.plan : job?.plan
  const commit = (decisions?:Decisions,detail?:string) => output?.kind==='review' && message.trim() &&
    (!output.info.requiresDecision || decision) && action(decision==='include' ? uiText('包含所列本地配置并提交', "Include listed configuration and commit") :
      decision==='ignore' ? uiText('写入忽略规则并提交其余改动', "Write ignore rules and commit other changes") : uiText('提交已审阅的改动', "Commit reviewed changes"),
      {op:'commit',...target,privateFilesDecision:decision,reviewId:output.info.reviewId,commitMessage:message,decisions,confirmed:true},detail)
  const delivery=output?.kind==='delivery' ? output.review : undefined
  const commitInfo=delivery?.mode==='commit' ? delivery.commit : output?.kind==='review' ? {...output.info,changes:output.files} : undefined
  const reviewJobFiles=(blockerId:string)=>local && job && action(uiText('核对归档与跟踪权限…', "Review archive and tracking permissions…"),{
    op:'reviewJobFiles',jobId:job.id,updatedAt:job.updatedAt,fingerprint:job.planFingerprint,blockerId})
  const jobTarget = job && {jobId:job.id,status:job.status,fingerprint:job.planFingerprint,updatedAt:job.updatedAt,confirmed:true as const}
  return <>
    <h3 className="subheading">{uiText("代码与交付", "Code and delivery")}</h3>
    <div className="session-tools">
      {files}
      {tree.branchName && action(uiText('分支比较', "Compare branches"), { op:'compare', branch:tree.branchName })}
      {canCommit && action(uiText('审阅并提交', "Review and commit"), local ? {op:'reviewCommit',...target} : {op:'review',...target})}
      {action(uiText('检查工作树', "Check worktree"), { op:'state', tree:tree.id })}
      {action(uiText('开发服务', "Development service"), { op:'service' })}
      {action(uiText('推送状态', "Push status"), { op:'pushStatus', tree:tree.id })}
      {latest && action(uiText('查看集成作业', "View integration job"), { op:'job', jobId:latest })}
      {!tree.managed && !!candidates.length && <button onClick={() => show(true)}>{uiText("集成到此分支…", "Integrate into this branch…")}</button>}
    </div>
    {open && <Modal close={close} label={uiText('工作树 · ', "Worktree · ") + (tree.branchName ?? tree.id)}>
      <div className="operation-panel"><fieldset disabled={busy || !!confirm}>
        <small>{uiText("当前提交", "Current commit")} {tree.headOid?.slice(0,12) ?? uiText('未知', "Unknown")}</small>
        {!output && !busy && !error && <>
          <strong>{uiText("选择要集成到", "Select source branches for ")} {tree.branchName} {uiText("的来源分支", " ")}</strong>
          {candidates.map(t => <button key={t.id} aria-pressed={sources.includes(t.id)}
            onClick={() => select(prev => prev.includes(t.id) ? prev.filter(v => v !== t.id) : [...prev,t.id])}>
            {sources.includes(t.id) ? '✓ ' : ''}{t.branchName} · {t.headOid?.slice(0,12)}</button>)}
          {!!sources.length && action(uiText('生成集成预览', "Preview integration"), { op:'candidate', operationType:'integrate', sourceWorktreeIds:sources, targetWorktreeId:tree.id })}
        </>}
        {output?.kind === 'files' && <>
          <b>{uiText("变更文件 ·", "Changed files ·")} {output.files.length}</b>
          {output.files.slice(offset,offset + 80).map(f => <button key={f.path}
            disabled={f.path.endsWith('/')} onClick={() => void run({ op:'diff', tree:tree.id, path:f.path })}>
            {f.status}　{f.original && f.original + ' → '}{f.path}</button>)}
          <div className="session-tools">{offset > 0 && <button onClick={() => page(offset-80)}>{uiText("上一页", "Previous page")}</button>}
            {offset+80 < output.files.length && <button onClick={() => page(offset+80)}>{uiText("下一页", "Next page")}</button>}</div>
        </>}
        {output?.kind === 'diff' && <>
          {files}
          {output.diff.kind && <p>{uiText("无法预览 ·", "Preview unavailable ·")} {output.diff.kind}</p>}
          {(['staged','working'] as const).map(k => {
            const diff = output.diff[k]
            return diff && <section key={k}><strong>{k === 'staged' ? uiText('已暂存', "Staged") : uiText('工作区', "Workspace")}</strong>
              <pre>{diff.text || uiText('没有文本变更', "No text changes")}</pre>{diff.truncated && <small>{uiText("内容已截断", "Truncated")}</small>}</section>
          })}
        </>}
        {output?.kind === 'compare' && output.rows.map(r => {
          const tip = { name:r.name, headOid:r.headOid }
          return <section key={r.name}><strong>{r.name} · {r.headOid.slice(0,12)}</strong>
            {r.comparison && <span>{uiText("相对", "Compared with")} {tree.branchName} {uiText("· 领先", "· Ahead")} {r.comparison.ahead} {uiText("· 落后", "· Behind")} {r.comparison.behind}</span>}
            {!r.attached && <div className="session-tools">
              {action(uiText('检出 ', "Check out ") + r.name, { op:'checkout', tip, confirmed:true })}
              {r.cleanup && action(uiText('删除已合并到 ', "Delete branch merged into ") + r.cleanup.name + uiText(' 的分支 ', " · ") + r.name, { op:'cleanup', tip, target:r.cleanup, confirmed:true })}
            </div>}</section>
        })}
        {commitInfo && <>
          <strong>{uiText("提交", "Commit")} {tree.branchName} {uiText("的工作区变更", " workspace changes")}</strong>
          <strong>{uiText("改动范围 ·", "Changes ·")} {commitInfo.changes.length} {uiText("项", " items")}</strong>
          {commitInfo.changes.slice(offset,offset+80).map(f => <small key={f.path}>{f.status}　{f.path}</small>)}
          <div className="session-tools">
            {offset > 0 && <button onClick={() => page(offset-80)}>{uiText("上一页", "Previous page")}</button>}
            {offset+80 < commitInfo.changes.length && <button onClick={() => page(offset+80)}>{uiText("下一页", "Next page")}</button>}
            {files}
          </div>
              {commitInfo.requiresDecision && <section><strong>{uiText("以下文件包含本地配置", "These files contain local settings")}</strong>
                {commitInfo.protectedPaths.map(p => <small key={p}>{p}</small>)}
                <div className="session-tools">
                  <button aria-pressed={decision === 'ignore'} onClick={() => decide('ignore')}>{uiText("加入 .gitignore", "Add to .gitignore")}</button>
                  {!commitInfo.localSymlinkPaths.length && <button aria-pressed={decision === 'include'}
                    onClick={() => decide('include')}>{uiText("本次一并提交", "Include this time")}</button>}
                </div>
              </section>}
              <textarea rows={4} maxLength={16000} aria-label={uiText("提交说明", "Commit message")} value={message} onChange={e => edit(e.target.value)}/>
              <div className="session-tools">{action(uiText('生成提交说明', "Generate commit message"), { op:'generate', ...target })}
                {output?.kind==='review' && !output.info.commitPolicyBlocker && commit()}
              </div>
              {output?.kind==='review' && output.info.commitPolicyBlocker && <DocumentReview key={output.info.reviewId} files={output.info.commitPolicyBlocker.files} submit={commit}/>}
        </>}
        {delivery && (delivery.mode==='push' ?
          <PushReview key={delivery.token} summary={delivery.summary} submit={()=>void run({
            op:'applyDelivery',token:delivery.token,choice:{kind:'push'},confirmed:true})}/> :
          <DocumentReview key={delivery.token} review={delivery} submit={(decisions:FileDecision[],projectId?:string)=>delivery.mode==='commit' ?
            message.trim() && (!delivery.commit.requiresDecision || decision) && action(delivery.files.length ? uiText('确认文档处理并提交…', "Confirm documents and commit…") : uiText('确认提交…', "Confirm commit…"),{
              op:'applyDelivery',token:delivery.token,confirmed:true,
              choice:{kind:'commit',message,privateFilesDecision:decision,decisions,projectId}}) :
            action(uiText('确认文档处理并继续集成…', "Confirm documents and resume integration…"),{op:'applyDelivery',token:delivery.token,confirmed:true,
              choice:{kind:delivery.mode,decisions,projectId}})}/>)}
        {output?.kind==='delivered' && <p role="status">{output.message}</p>}
        {output?.kind === 'state' && <>
          <span>{output.info.state} {output.info.code}</span>
          {output.info.code && action(uiText('修复本地状态', "Repair local state"), { op:'repair', tree:tree.id, confirmed:true })}
        </>}
        {output?.kind === 'service' && <>
          <strong>{uiText("仓库开发服务 ·", "Repository service ·")} {output.info.service.state}</strong>
          <p>{output.info.service.runningBranch} · {output.info.service.freshness}</p>
          {output.info.toolset.configured && output.info.toolset.compatible ? <div className="session-tools">
            {output.info.service.running ? <>
              {action(uiText('重启服务', "Restart service"), { op:'serviceAction', action:'restart', expected:output.info.service, confirmed:true },uiText('将中断当前服务并从仓库主目录重新构建，当前运行分支为 ', "Interrupt the service and rebuild from the main folder. Running branch ")+(output.info.service.runningBranch ?? uiText('未知', "Unknown")))}
              {action(uiText('停止服务', "Stop service"), { op:'serviceAction', action:'stop', expected:output.info.service, confirmed:true },uiText('将停止 ', "Stop ")+(output.info.service.runningBranch ?? uiText('仓库', "Repositories"))+uiText(' 的开发服务', " development service"))}
            </> : action(uiText('启动服务', "Start service"), { op:'serviceAction', action:'start', expected:output.info.service, confirmed:true },uiText('将从仓库主目录构建并启动开发服务', "Build and start from the main repository folder"))}
          </div> : <p>{uiText("需要配置兼容的开发工具。", "Configure compatible development tools first.")}</p>}
        </>}
        {output?.kind === 'pushStatus' && <p>{output.info?.available ? output.info.branch + uiText(' · 尚未推送 ', " · Unpushed ") + output.info.unpushedCommitCount + uiText(' 个提交', " commits") : uiText('当前工作树无法推送', "Push unavailable on this worktree")}</p>}
        {output?.kind==='pushStatus' && local && !tree.managed && target.head && target.branch &&
          action(uiText('用 gh 核对远端与待推提交…', "Check remote and commits with gh…"),{op:'reviewPush',...target})}
        {job && !(output?.kind === 'job' && 'editor' in output) && <>
          <strong>{label(job.status)} · {job.phase}</strong>
          <small>{job.updatedAt}</small>{job.errorSummary && <span className="warning">{job.errorSummary}</span>}
          <div className="session-tools">
            {action(uiText('更新进度', "Refresh progress"), { op:'job', jobId:job.id })}
            {job.status !== 'awaiting_confirmation' && job.plan.operationType !== 'sync' && job.availableActions?.some(a => a === 'cancel' || a === 'rollback') &&
              action(uiText('暂停作业并预览回滚影响', "Pause and preview rollback"),{op:'rollbackPreview',jobId:job.id,status:job.status,fingerprint:job.planFingerprint,confirmed:true})}
            {(Object.keys(jobs) as (keyof typeof jobs)[]).map(name => job.availableActions?.includes(
              name==='resolve-conflict' ? 'resolve_conflict_with_agent' : name) &&
              action(name === 'cancel' && job.status !== 'awaiting_confirmation' && job.plan.operationType !== 'sync'
                ? uiText('停止任务，保留已合并结果', "Stop task and keep merged changes")
                : job.phase==='outcome_unknown'  && name==='retry' ? uiText('核实合并结果后继续', "Verify merge result and resume") : jobs[name],
                {op:'jobAction',jobId:job.id,status:job.status,fingerprint:job.planFingerprint,updatedAt:job.updatedAt,
                  phase:job.phase,action:name,confirmed:true}))}
          </div>
        </>}
        {output?.kind==='job' && 'outcome' in output && <section>
          <strong>{uiText("上次操作结果未明", "Previous result unknown")}</strong>
          <span>{uiText("以下是主机当前的分支与提交。核实前请勿重复同步或合并。", "Current branches and commits on the host. Verify before repeating a sync or merge.")}</span>
          {output.outcome.map(tree=><p key={tree.id}>{tree.branch ?? tree.id} · {tree.head ?? uiText('提交未知', "Unknown commit")} · {
            tree.availability!=='available' ? uiText('状态不可用', "Status unavailable") : tree.dirty==null ? uiText('改动未知', "Unknown changes") : tree.dirty ? uiText('有本地改动', "Local changes") : uiText('无本地改动', "No local changes")}</p>)}
        </section>}
        {job && jobTarget && job.availableActions?.includes('resolve_commit_policy') &&
          (job.commitPolicyBlocker ? <>{reviewJobFiles(job.commitPolicyBlocker.id)}<DocumentReview key={job.commitPolicyBlocker.id+'/'+job.commitPolicyBlocker.version}
            files={job.commitPolicyBlocker.files} submit={(decisions:Decisions,detail:string)=>action(uiText('处理文档并继续集成', "Resolve documents and resume integration"),{
              op:'resolveDocuments',...jobTarget,blockerId:job.commitPolicyBlocker!.id,version:job.commitPolicyBlocker!.version,decisions
            },detail)}/></> : action(uiText('读取受阻文档清单', "Load blocked documents"),{op:'prepareDocuments',...jobTarget}))}
        {job && jobTarget && job.availableActions?.includes('resolve_commit_policy_residue') && job.commitPolicyResidue && <section>
          <strong>{uiText("待处理的忽略规则", "Pending ignore rules")}</strong>
          {reviewJobFiles(job.commitPolicyResidue.id)}
          {job.commitPolicyResidue.paths.map(p=><span key={p}>{p}</span>)}
          {job.commitPolicyResidue.supportedActions.includes('keep_ignore') && action(uiText('保留以上忽略规则，提交 .gitignore 并继续集成', "Keep rules, commit .gitignore and resume"),{
            op:'keepIgnored',...jobTarget,residueId:job.commitPolicyResidue.id,paths:job.commitPolicyResidue.paths})}
        </section>}
        {output?.kind === 'job' && <ConflictFiles result={output} action={action}
          key={'editor' in output ? 'edit:'+output.editor.path : 'files'} cancel={()=>set({kind:'job',job:output.job})}/>}
        {output?.kind === 'rollbackPreview' && <>
          <strong>{uiText("回滚范围", "Rollback scope")}</strong>
          {output.review.targets.map(t => <section key={t.worktreeId}>
            <strong>{t.branchName}</strong><small>{t.currentHead} → {t.baselineHead}</small>
            <span>{t.mode} {uiText("· 本次集成", "· Integrated ")} {t.ownedCommits.length} {uiText("项 · 其他提交", " · Other commits ")} {t.additionalCommits.length} {uiText("项", " items")}</span>
            {t.restoresLocalChanges && <small>{uiText("将恢复本次集成前保存的本地编辑。", "Local edits saved before integration will be restored.")}</small>}
            {t.changedFiles.map(path => <small key={path}>{path}</small>)}
          </section>)}
          {output.allowed ? action(uiText('将以上分支恢复到集成前的提交', "Restore the above branches to their pre-integration commits"),{op:'rollback',jobId:output.job.id,status:output.job.status,
            fingerprint:output.job.planFingerprint,reviewId:output.review.id,confirmed:true}) :
            <p className="warning">{uiText("无可安全回滚的完整范围。请核对工作区、提交历史和未决的 Git 操作。", "No complete safe rollback. Check the workspace, history and pending Git operations.")}</p>}
        </>}
        {plan && !(output?.kind === 'job' && output.job.collisionReview) && <>
          {plan.items.map(t => <section key={t.worktreeId}><strong>{t.branchName} · {t.statusSummary}</strong>
            {t.changedFiles.slice(0,30).map(file => <small key={file}>{file}</small>)}
            {t.changedFiles.length > 30 && <small>{uiText("共", "Total ")} {t.changedFiles.length} {uiText("项", " items")}</small>}</section>)}
          {plan.blockingRisks.map((r,i) => <p className="warning" key={i}>{r.message || r.code}</p>)}
          {output?.kind === 'candidate' && (output.item.noWorkRequired ? <p>{uiText("无需集成。", "No integration required.")}</p> :
            !plan.blockingRisks.length && action(uiText('确认按此计划集成到 ', "Confirm integration into ") + tree.branchName, {
              op:'integrate', operationType:'integrate', sourceWorktreeIds:output.item.sourceWorktreeIds,
              targetWorktreeId:tree.id, candidateId:output.item.id, candidateFingerprint:output.item.planFingerprint,
              idempotencyKey:crypto.randomUUID(), confirmed:true
            }))}
        </>}
        {output?.kind === 'done' && <p role="status">{uiText("主机已确认操作完成。", "Host confirmed completion.")}</p>}
      </fieldset>
      {busy && <p role="status">{uiText("正在读取主机结果…", "Waiting for host…")}</p>}
      {error && <p className="warning" role="alert">{error}</p>}
      {confirm ? <footer><strong>{confirm.label}？</strong><button onClick={() => ask(undefined)}>{uiText("取消", "Cancel")}</button>
        <button className="primary" onClick={() => void run(confirm.input)}>{uiText("确认", "Confirm")}</button></footer> :
        <footer>{error && job && <button disabled={busy} onClick={()=>void run({op:'job',jobId:job.id})}>{uiText("重新读取作业", "Reload job")}</button>}
          <button disabled={busy} onClick={close}>{uiText("完成", "Done")}</button></footer>}
      </div>
    </Modal>}
  </>
}
