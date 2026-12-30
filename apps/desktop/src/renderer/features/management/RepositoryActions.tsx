import { useEffect, useRef, useState } from 'react'
import type { RepositoryOperation as Input, RepositoryResult as Output } from '../../../main/repository'
import type { Tree, Inventory } from '../../../bridge/management'
import { Modal, explain } from '../../ui/common'
import { label } from './Panel'

type Props = { scope:string; repository:string; tree:Tree; inventory:Inventory; refresh:()=>void }
const choices = { parent:'目标版本', source:'来源版本', merged:'手动合并' }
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
    <label>目标版本<textarea readOnly rows={5} value={editor.parent}/></label>
    <label>来源版本<textarea readOnly rows={5} value={editor.source}/></label>
    <label>合并结果<textarea rows={7} maxLength={131072} value={text} onChange={e=>setText(e.target.value)}/></label>
    <div className="session-tools">
      <button onClick={()=>setText(editor.parent)}>使用目标文本</button>
      <button onClick={()=>setText(editor.source)}>使用来源文本</button>
      <button onClick={cancel}>放弃编辑</button>
      {new TextEncoder().encode(text).length <= 131072
        ? action('保存合并草稿 · '+editor.path,{op:'collisionSave',...target,file:{path:editor.path,choice:'merged',text},confirmed:true})
        : <span className="warning">合并结果不能超过 128 KiB。</span>}
    </div>
  </section>
  return <section>
    <strong>同名文件 · 已选择 {selectedCount} / {total}</strong>
    <small>选择会保存到作业草稿。应用全部选择后，主机将继续集成。</small>
    {review.differentFiles.map(path=>{
      const choice = Object.hasOwn(review.selections,path) ? review.selections[path] : undefined
      return <section key={path}>
        <strong>{path}</strong><small>{choice ? choices[choice] : '未选择'}</small>
        <div className="session-tools">
          {(['parent','source'] as const).map(value=>action('保留'+choices[value],
            {op:'collisionSave',...target,file:{path,choice:value},confirmed:true},path))}
          {action('对照并编辑',{op:'collisionPage',...target,path})}
        </div>
      </section>
    })}
    <div className="session-tools">
      {offset > 0 && action('上一页',{op:'collisionPage',...target,offset:offset-100})}
      {offset+100 < total && action('下一页',{op:'collisionPage',...target,offset:offset+100})}
      {selectedCount === total && action('应用全部 '+total+' 项选择并继续集成',{op:'collisionApply',...target,confirmed:true})}
    </div>
  </section>
}
type DocumentChoice = 'ignore'|'delete'
type Decisions = {path:string;action:DocumentChoice}[]
function DocumentReview({files,submit}:{
  files:NonNullable<JobResult['job']['commitPolicyBlocker']>['files']
  submit:(choices:Decisions,detail:string)=>React.ReactNode
}) {
  const [selection,set] = useState(new Map<string,DocumentChoice>())
  const [offset,page] = useState(0)
  const choices = files.flatMap(file=>{
    const action = file.appliedAction ?? selection.get(file.path)
    return (action==='ignore' || action==='delete') && file.supportedActions.includes(action) ? [{path:file.path,action}] : []
  }) as Decisions
  const deleted = choices.filter(item=>item.action==='delete')
  return <section>
    <strong>文档处理 · 已选 {choices.length} / {files.length}</strong>
    <span>忽略会写入 .gitignore。删除会移除原文件。归档或跟踪文档需在有相应权限的主机上另行确认。</span>
    {files.slice(offset,offset+30).map(file=><div key={file.path}>
      <p>{file.path}</p>
      {file.appliedAction ? <small>主机已处理 · {file.appliedAction}</small> :
        <div className="segmented" role="group" aria-label={file.path}>
          {(['ignore','delete'] as const).map(key=>file.supportedActions.includes(key) &&
            <button key={key} type="button" aria-pressed={selection.get(file.path)===key}
              onClick={()=>set(new Map(selection).set(file.path,key))}>{key==='ignore'?'保留并忽略':'删除文件'}</button>)}
        </div>}
    </div>)}
    <div className="session-tools">
      {offset>0 && <button onClick={()=>page(offset-30)}>上一页</button>}
      {offset+30<files.length && <button onClick={()=>page(offset+30)}>下一页</button>}
    </div>
    {files.length>500 ? <p role="alert">文件过多，请在主机上分批处理。</p> :
      files.length>0 && choices.length===files.length && submit(choices,
        '忽略 '+(files.length-deleted.length)+' 项'+(deleted.length ? '，删除 '+deleted.map(item=>'「'+item.path+'」').join('、') : ''))}
  </section>
}

const jobs = { resume:'退出回滚审阅并恢复', retry:'重试作业', cancel:'取消集成', 'resolve-conflict':'请求处理冲突' }
export function RepositoryActions({ scope, repository, tree, inventory, refresh }: Props) {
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
      if (!alive.current) return
      if ('confirmed' in input) mark(true)
      if (value.kind === 'generate') edit(value.message)
      else { set(value); page(0); decide(undefined) }
    } catch (e) {
      if ('confirmed' in input) { mark(true); if (input.op !== 'collisionSave') set(undefined) }
      problem(explain(e) + ('confirmed' in input ? ' 请核对主机上的实际状态，未自动重试。' : ''))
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
    'confirmed' in input ? ask({ label:detail ? title+' · '+detail : title, input }) : void run(input)}>{title}</button>
  const files = action('文件变更', { op:'files', tree:tree.id })
  const plan = output?.kind === 'candidate' ? output.item.plan : job?.plan
  const commit = (decisions?:Decisions,detail?:string) => output?.kind==='review' && message.trim() &&
    (!output.info.requiresDecision || decision) && action(decision==='include' ? '包含所列本地配置并提交' :
      decision==='ignore' ? '写入忽略规则并提交其余改动' : '提交已审阅的改动',
      {op:'commit',...target,privateFilesDecision:decision,reviewId:output.info.reviewId,commitMessage:message,decisions,confirmed:true},detail)
  const jobTarget = job && {jobId:job.id,status:job.status,fingerprint:job.planFingerprint,updatedAt:job.updatedAt,confirmed:true as const}
  return <>
    <h3 className="subheading">代码与交付</h3>
    <div className="session-tools">
      {files}
      {tree.branchName && action('分支比较', { op:'compare', branch:tree.branchName })}
      {canCommit && action('审阅并提交', { op:'review', ...target })}
      {action('检查工作树', { op:'state', tree:tree.id })}
      {action('开发服务', { op:'service' })}
      {action('推送状态', { op:'pushStatus', tree:tree.id })}
      {latest && action('查看集成作业', { op:'job', jobId:latest })}
      {!tree.managed && !!candidates.length && <button onClick={() => show(true)}>集成到此分支…</button>}
    </div>
    {open && <Modal close={close} label={'工作树 · ' + (tree.branchName ?? tree.id)}>
      <div className="operation-panel"><fieldset disabled={busy || !!confirm}>
        <small>当前提交 {tree.headOid?.slice(0,12) ?? '未知'}</small>
        {!output && !busy && !error && <>
          <strong>选择要集成到 {tree.branchName} 的来源分支</strong>
          {candidates.map(t => <button key={t.id} aria-pressed={sources.includes(t.id)}
            onClick={() => select(prev => prev.includes(t.id) ? prev.filter(v => v !== t.id) : [...prev,t.id])}>
            {sources.includes(t.id) ? '✓ ' : ''}{t.branchName} · {t.headOid?.slice(0,12)}</button>)}
          {!!sources.length && action('生成集成预览', { op:'candidate', operationType:'integrate', sourceWorktreeIds:sources, targetWorktreeId:tree.id })}
        </>}
        {output?.kind === 'files' && <>
          <b>变更文件 · {output.files.length}</b>
          {output.files.slice(offset,offset + 80).map(f => <button key={f.path}
            disabled={f.path.endsWith('/')} onClick={() => void run({ op:'diff', tree:tree.id, path:f.path })}>
            {f.status}　{f.original && f.original + ' → '}{f.path}</button>)}
          <div className="session-tools">{offset > 0 && <button onClick={() => page(offset-80)}>上一页</button>}
            {offset+80 < output.files.length && <button onClick={() => page(offset+80)}>下一页</button>}</div>
        </>}
        {output?.kind === 'diff' && <>
          {files}
          {output.diff.kind && <p>无法预览 · {output.diff.kind}</p>}
          {(['staged','working'] as const).map(k => {
            const diff = output.diff[k]
            return diff && <section key={k}><strong>{k === 'staged' ? '已暂存' : '工作区'}</strong>
              <pre>{diff.text || '没有文本变更'}</pre>{diff.truncated && <small>内容已截断</small>}</section>
          })}
        </>}
        {output?.kind === 'compare' && output.rows.map(r => {
          const tip = { name:r.name, headOid:r.headOid }
          return <section key={r.name}><strong>{r.name} · {r.headOid.slice(0,12)}</strong>
            {r.comparison && <span>相对 {tree.branchName} · 领先 {r.comparison.ahead} · 落后 {r.comparison.behind}</span>}
            {!r.attached && <div className="session-tools">
              {action('检出 ' + r.name, { op:'checkout', tip, confirmed:true })}
              {r.cleanup && action('删除已合并到 ' + r.cleanup.name + ' 的分支 ' + r.name, { op:'cleanup', tip, target:r.cleanup, confirmed:true })}
            </div>}</section>
        })}
        {output?.kind === 'review' && <>
          <strong>提交 {tree.branchName} 的工作区变更</strong>
          <strong>改动范围 · {output.files.length} 项</strong>
          {output.files.slice(offset,offset+80).map(f => <small key={f.path}>{f.status}　{f.path}</small>)}
          <div className="session-tools">
            {offset > 0 && <button onClick={() => page(offset-80)}>上一页</button>}
            {offset+80 < output.files.length && <button onClick={() => page(offset+80)}>下一页</button>}
            {files}
          </div>
              {output.info.requiresDecision && <section><strong>以下文件包含本地配置</strong>
                {output.info.protectedPaths.map(p => <small key={p}>{p}</small>)}
                <div className="session-tools">
                  <button aria-pressed={decision === 'ignore'} onClick={() => decide('ignore')}>加入 .gitignore</button>
                  {!output.info.localSymlinkPaths.length && <button aria-pressed={decision === 'include'}
                    onClick={() => decide('include')}>本次一并提交</button>}
                </div>
              </section>}
              <textarea rows={4} maxLength={16000} aria-label="提交说明" value={message} onChange={e => edit(e.target.value)}/>
              <div className="session-tools">{action('生成提交说明', { op:'generate', ...target })}
                {!output.info.commitPolicyBlocker && commit()}
              </div>
              {output.info.commitPolicyBlocker && <DocumentReview key={output.info.reviewId} files={output.info.commitPolicyBlocker.files} submit={commit}/>}
        </>}
        {output?.kind === 'state' && <>
          <span>{output.info.state} {output.info.code}</span>
          {output.info.code && action('修复本地状态', { op:'repair', tree:tree.id, confirmed:true })}
        </>}
        {output?.kind === 'service' && <>
          <strong>仓库开发服务 · {output.info.service.state}</strong>
          <p>{output.info.service.runningBranch} · {output.info.service.freshness}</p>
          {output.info.toolset.configured && output.info.toolset.compatible ? <div className="session-tools">
            {output.info.service.running ? <>
              {action('重启服务', { op:'serviceAction', action:'restart', confirmed:true })}
              {action('停止服务', { op:'serviceAction', action:'stop', confirmed:true })}
            </> : action('启动服务', { op:'serviceAction', action:'start', confirmed:true })}
          </div> : <p>需要配置兼容的开发工具。</p>}
        </>}
        {output?.kind === 'pushStatus' && <p>{output.info?.available ? output.info.branch + ' · 尚未推送 ' + output.info.unpushedCommitCount + ' 个提交' : '当前工作树无法推送'}</p>}
        {job && !(output?.kind === 'job' && 'editor' in output) && <>
          <strong>{label(job.status)} · {job.phase}</strong>
          <small>{job.updatedAt}</small>{job.errorSummary && <span className="warning">{job.errorSummary}</span>}
          <div className="session-tools">
            {action('更新进度', { op:'job', jobId:job.id })}
            {job.status !== 'awaiting_confirmation' && job.availableActions?.some(a => a === 'cancel' || a === 'rollback') &&
              action('暂停作业并预览回滚影响',{op:'rollbackPreview',jobId:job.id,status:job.status,fingerprint:job.planFingerprint,confirmed:true})}
            {(Object.keys(jobs) as (keyof typeof jobs)[]).map(name => job.availableActions?.includes(
              name==='resolve-conflict' ? 'resolve_conflict_with_agent' : name) &&
              action(job.phase==='outcome_unknown' && name==='retry' ? '核实合并结果后继续' : jobs[name],
                {op:'jobAction',jobId:job.id,status:job.status,fingerprint:job.planFingerprint,updatedAt:job.updatedAt,
                  phase:job.phase,action:name,confirmed:true}))}
          </div>
        </>}
        {output?.kind==='job' && 'outcome' in output && <section>
          <strong>上次操作结果未明</strong>
          <span>以下是主机当前的分支与提交。核实前请勿重复同步或合并。</span>
          {output.outcome.map(tree=><p key={tree.id}>{tree.branch ?? tree.id} · {tree.head ?? '提交未知'} · {
            tree.availability!=='available' ? '状态不可用' : tree.dirty==null ? '改动未知' : tree.dirty ? '有本地改动' : '无本地改动'}</p>)}
        </section>}
        {job && jobTarget && job.availableActions?.includes('resolve_commit_policy') &&
          (job.commitPolicyBlocker ? <DocumentReview key={job.commitPolicyBlocker.id+'/'+job.commitPolicyBlocker.version}
            files={job.commitPolicyBlocker.files} submit={(decisions,detail)=>action('处理文档并继续集成',{
              op:'resolveDocuments',...jobTarget,blockerId:job.commitPolicyBlocker!.id,version:job.commitPolicyBlocker!.version,decisions
            },detail)}/> : action('读取受阻文档清单',{op:'prepareDocuments',...jobTarget}))}
        {job && jobTarget && job.availableActions?.includes('resolve_commit_policy_residue') && job.commitPolicyResidue && <section>
          <strong>待处理的忽略规则</strong>
          {job.commitPolicyResidue.paths.map(p=><span key={p}>{p}</span>)}
          {job.commitPolicyResidue.supportedActions.includes('keep_ignore') && action('保留以上忽略规则，提交 .gitignore 并继续集成',{
            op:'keepIgnored',...jobTarget,residueId:job.commitPolicyResidue.id,paths:job.commitPolicyResidue.paths})}
        </section>}
        {output?.kind === 'job' && <ConflictFiles result={output} action={action}
          key={'editor' in output ? 'edit:'+output.editor.path : 'files'} cancel={()=>set({kind:'job',job:output.job})}/>}
        {output?.kind === 'rollbackPreview' && <>
          <strong>回滚范围</strong>
          {output.review.targets.map(t => <section key={t.worktreeId}>
            <strong>{t.branchName}</strong><small>{t.currentHead} → {t.baselineHead}</small>
            <span>{t.mode} · 本次集成 {t.ownedCommits.length} 项 · 其他提交 {t.additionalCommits.length} 项</span>
            {t.restoresLocalChanges && <small>将恢复本次集成前保存的本地编辑。</small>}
            {t.changedFiles.map(path => <small key={path}>{path}</small>)}
          </section>)}
          {output.allowed ? action('将以上分支恢复到集成前的提交',{op:'rollback',jobId:output.job.id,status:output.job.status,
            fingerprint:output.job.planFingerprint,reviewId:output.review.id,confirmed:true}) :
            <p className="warning">无可安全回滚的完整范围。请核对工作区、提交历史和未决的 Git 操作。</p>}
        </>}
        {plan && !(output?.kind === 'job' && output.job.collisionReview) && <>
          {plan.items.map(t => <section key={t.worktreeId}><strong>{t.branchName} · {t.statusSummary}</strong>
            {t.changedFiles.slice(0,30).map(file => <small key={file}>{file}</small>)}
            {t.changedFiles.length > 30 && <small>共 {t.changedFiles.length} 项</small>}</section>)}
          {plan.blockingRisks.map((r,i) => <p className="warning" key={i}>{r.message || r.code}</p>)}
          {output?.kind === 'candidate' && (output.item.noWorkRequired ? <p>无需集成。</p> :
            !plan.blockingRisks.length && action('确认按此计划集成到 ' + tree.branchName, {
              op:'integrate', operationType:'integrate', sourceWorktreeIds:output.item.sourceWorktreeIds,
              targetWorktreeId:tree.id, candidateId:output.item.id, candidateFingerprint:output.item.planFingerprint,
              idempotencyKey:crypto.randomUUID(), confirmed:true
            }))}
        </>}
        {output?.kind === 'done' && <p role="status">主机已确认操作完成。</p>}
      </fieldset>
      {busy && <p role="status">正在读取主机结果…</p>}
      {error && <p className="warning" role="alert">{error}</p>}
      {confirm ? <footer><strong>{confirm.label}？</strong><button onClick={() => ask(undefined)}>取消</button>
        <button className="primary" onClick={() => void run(confirm.input)}>确认</button></footer> :
        <footer>{error && job && <button disabled={busy} onClick={()=>void run({op:'job',jobId:job.id})}>重新读取作业</button>}
          <button disabled={busy} onClick={close}>完成</button></footer>}
      </div>
    </Modal>}
  </>
}
