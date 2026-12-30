import { SandboxOptions, policies, permission, sandboxes } from '../../ui/SessionPermissions'
import { useRef, useState, type ReactNode } from 'react'
import { GitFork } from 'lucide-react'
import type { SessionOperation, SessionResult } from '../../../main/sessionOperations'
import { explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { ArtifactButton } from './SessionFiles'
import { label } from '../../ui/status'

const sources = {channel:'频道',automation:'自动化',background:'后台任务',system:'系统'}
const sourceName = (key:string) => Object.hasOwn(sources,key) ? sources[key as keyof typeof sources] : key
const reclamationStates = new Map(Object.entries({not_started:'未启动',reclaimed:'已回收',purge_pending:'待清理',
  blocked:'回收受阻',existing_operation:'已有回收作业',request_only:'等待处理回收请求',no_reclamation_request:'尚未申请回收'}))
const mailFilters = { pending:'待处理', abnormal:'异常', all:'全部' }
const titles = { permissions:'权限与审批', workspaceHistory:'历史工作区', workspaceRecovery:'恢复工作区', mailbox:'会话信箱', channels:'协作频道', queue: '消息队列', task: '任务管理', plan: '执行清单', budgets: '验证预算', children:'子任务', deliveries: '子任务交付', acceptance:'集成验收', deletion: '删除预检' }
type Page = keyof typeof titles
const stepLabels = { pending: '待处理', inProgress: '进行中', completed: '已完成', blocked: '受阻' }
type State = keyof typeof stepLabels

export function SessionActions({ id, worker, local, recovery, history, permissions, children }: { recovery:boolean; permissions:boolean; history:boolean; id: string; worker: boolean; local:boolean; children?:ReactNode }) {
  const [page, select] = useState<Page>()
  const available: Page[] = worker ? ['queue','task','plan','budgets','children','deliveries','acceptance'] : ['queue']
  if (permissions) available.push('permissions')
  if (history) available.push('workspaceHistory')
  if (recovery) available.push('workspaceRecovery')
  if (local) available.push('mailbox','channels')
  return <section><h3>会话操作</h3><div className="session-tools">{available.map(key =>
    <button key={key} onClick={() => select(key)}>{titles[key]}</button>)}{children}</div>
    {page && <ActionPanel key={id} id={id} page={page} close={() => select(undefined)}/>}
  </section>
}

function ActionPanel({ id, page, close }: { id: string; page: Page; close: () => void }) {
  const [mailPage, remember] = useState<Extract<SessionOperation,{op:'mailbox'}>>({op:'mailbox'})
  const [query, load] = useState<SessionOperation>({ op: page })
  const [version, bump] = useState(0)
  const [busy, working] = useState(false)
  const [message, note] = useState('')
  const [reason, edit] = useState('')
  const [amendment,amend] = useState<{target:string;text:string}>()
  const [confirmation, ask] = useState<{ label: string; action: SessionOperation }>()
  const [approval, preview] = useState<Extract<SessionResult,{kind:'approval'}>['details']>()
  const [deliveryReview, display] = useState<Extract<SessionResult,{kind:'deliveryPreview'}>>()
  const [acknowledged, acknowledge] = useState(false)
  const [title, rename] = useState('')
  const locked = useRef(false)
  const { value, error } = useLoad(() => window.desktop.sessionAction(id, query), JSON.stringify([id, query, version]))
  const reload = () => { bump(v => v + 1); ask(undefined); preview(undefined); display(undefined); acknowledge(false) }
  const plan = value?.kind === 'plan' ? value.info.checklist : null
  const target = value?.kind === 'task' ? value.info : undefined
  const del = value?.kind === 'deletion' ? value.info : null
  async function apply(action: SessionOperation) {
    if (locked.current) return
    locked.current = true
    working(true)
    note('')
    try {
      const result = await window.desktop.sessionAction(id, action)
      if (result.kind === 'deliveryPreview') {
        display(result)
        rename('')
        return
      }
      if (result.kind==='workspaceRecoveryReceipt') {
        note(result.outcome==='waiting' ? '当前回复结束后切换工作区。' : '主机已确认当前会话的工作区可用。')
        return
      }
      if (result.kind === 'revisionReceipt') {
        amend(undefined)
        note('已受理修改意见，派发编号 '+result.dispatchId+'。请在子任务中查看执行进度。')
        return
      }
      if (result.kind === 'deliveryReceipt') {
        note('主机已受理交付，操作编号 ' + result.operationId + '。交付结果和集成验收请分别核对。')
        load({op:'deliveries'})
        return
      }
      if (result.kind === 'approval') { preview(result.details); return }
      if (result.kind === 'snapshot') {
        note('已捕获快照 ' + result.item.snapshotId + ' · ' + result.item.parentHeadOid + '。快照不代表已通过测试。')
        return
      }
      edit('')
      if (action.op === 'delete') { close(); return }
      note('主机已确认，已重新读取。')
      if (action.op === 'setPermissions') note('已保存。新权限从下一轮开始使用。')
      if (action.op === 'mailAction') load(mailPage)
      if (action.op === 'pause') load({ op: 'queue' })
    } catch (e) { note(explain(e) + ' 请核对刷新后的状态。') }
    finally { locked.current = false; working(false); if (action.op !== 'prepareApproval' && action.op !== 'prepareDelivery') reload() }
  }
  const change = (label: string, action: SessionOperation) => <button type="button" onClick={() => ask({ label, action })}>{label}</button>
  return <Modal label={del ? titles.deletion : titles[page]} close={() => { if (!busy) close() }}>
    <div className="operation-panel">
      {!value ? <Status error={error} retry={reload}/> : <fieldset disabled={busy || !!confirmation}>
        {value.kind==='permissions' && <PermissionEditor key={version} current={value.current}
          confirm={(label,action)=>ask({label,action})}/>}
        {value.kind==='workspaceRecovery' && <WorkspaceRecovery state={value.state}
          confirm={(label,action)=>ask({label,action})}/>}
        {value.kind==='workspaceList' && <>
          <strong>历史工作区 · 只读</strong>
          <span>查看保留的消息，不会切换当前会话的工作区。</span>
          {!value.rows.length && <p>暂无历史工作区</p>}
          {value.rows.map(row=><button key={row.bindingId} onClick={()=>load({op:'workspaceHistory',binding:row.bindingId})}>
            {row.branchName || '未关联分支'} · {row.providerId} · {row.createdAt}
            {row.availability && row.availability!=='available' && ' · 目录不可用'}
          </button>)}
          {value.before && <button onClick={()=>load({op:'workspaceHistory',before:value.before!})}>更早的工作区</button>}
          {query.op==='workspaceHistory' && query.before && <button onClick={()=>load({op:'workspaceHistory'})}>返回最近工作区</button>}
        </>}
        {value.kind==='workspaceHistory' && <>
          <div className="session-tools">
            <button onClick={()=>load({op:'workspaceHistory'})}>返回工作区列表</button>
            {value.before && <button onClick={()=>load({op:'workspaceHistory',binding:value.binding,before:value.before!})}>更早的消息</button>}
            {query.op==='workspaceHistory' && query.before && <button onClick={()=>load({op:'workspaceHistory',binding:value.binding})}>最近的消息</button>}
          </div>
          <strong>只读记录 · {value.items.length} 条</strong>
          {!value.items.length && <p>此工作区没有可查看的消息。</p>}
          {value.items.map(item=><section key={item.id}>
            <small>{item.type==='userMessage' ? '用户' : item.type==='agentMessage' ? '助手' : item.tool?.name || label(item.type)} · {item.createdAt}</small>
            {item.withdrawn ? <span>消息已撤回</span> : <>
              {item.text && <pre>{item.text}</pre>}
              {item.tool && <span>{label(item.tool.status)}</span>}
              {item.tool?.result && <pre>{item.tool.result}</pre>}
              {item.plan?.explanation && <p>{item.plan.explanation}</p>}
              {item.steps?.map((step,i)=><p key={i}>{label(step.status)} · {step.text} {step.reason}</p>)}
              {item.files>0 && <span>附件 {item.files} 项</span>}
            </>}
          </section>)}
        </>}
        {value.kind === 'queue' && <>
          <h3>{value.page.paused ? '已暂停' : '自动投递中'} · {value.page.count} 条</h3>
          {change(value.page.paused ? '恢复投递' : '暂停投递',
            { op: 'pause', paused: !value.page.paused, generation: value.page.generation })}
          {value.page.items.map(item => <section key={item.operationId}>{item.text}
            {!!item.imageCount && <small> · 图片 {item.imageCount} 张</small>}</section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
        {target && <>
          <h3>{target.workerSession.title}</h3>
          {target.actions.edit.available && target.workerSession.mainAgentId !== undefined &&
            <EditTask key={version} target={target} change={change}/>}
          {target.actions.restart.available ? change('重启任务会话', { op: 'restart', confirmed: true, requestId: crypto.randomUUID() }) :
            <span className="caption">当前状态不允许重启 · {target.actions.restart.reason}</span>}
          {target.actions.edit.available && target.workerSession.autoTitleEnabled != null &&
            change(target.workerSession.autoTitleEnabled ? '停用自动命名，保留当前名称' : '恢复自动命名', {
              op:'autoTitle',expectedTitle:target.workerSession.title,confirmed:true,
              enabled:!target.workerSession.autoTitleEnabled,requestId:crypto.randomUUID()
            })}
          {target.actions.edit.available && target.workerSession.coordinationEnabled != null &&
            change(target.workerSession.coordinationEnabled ? '关闭协作' : '开启协作', {
              op: 'coordination', confirmed: true, enabled: !target.workerSession.coordinationEnabled, requestId: crypto.randomUUID()
            })}
          {target.actions.delete.available && <button onClick={() => load({ op: 'deletion' })}>查看删除影响…</button>}
        </>}
        {del && <>
          <p>关联会话 {del.associatedSessionCount} 个 · 子任务 {del.childWorkerSessionIds.length} 个 · 交付物 {del.artifacts.length} 个</p>
          {del.worktree && <span>分支 {del.worktree.branchName} · {del.worktree.dirty ? '有未提交的改动' : '工作区干净'}</span>}
          {[...del.blockers,...del.risks].map((r,i) => <p className="warning" key={i}>{r.message || r.code}</p>)}
          {del.status === 'safe' && del.selection && !del.blockers.length && !del.risks.length ? <>
            <label>输入完整任务名称以删除，保留工作树和交付物<input value={title} onChange={e => rename(e.target.value)}/></label>
            {title.trim() && change('确认删除「' + title.trim() + '」', { op: 'delete', requestId: crypto.randomUUID(), confirmed: true, title: title.trim(), selection: del.selection })}
          </> : <p className="warning">未通过安全预检，不能删除。</p>}
          <button onClick={() => load({ op: 'task' })}>返回任务</button>
        </>}
        {value.kind === 'plan' && (!plan ? <p>暂无执行清单。</p> : <>
          <h3>{plan.fixed || plan.continuation?.mode === 'fixed' ? '固定清单' : plan.continuation?.mode === 'goal' ? '目标清单' : '执行清单'} · 第 {plan.revision} 版 {plan.closed && ' · 已关闭'}</h3>
          {plan.continuation && <section>
            <strong>自动接续 · {label(plan.continuation.state)}</strong>
            <small>{plan.continuation.reason ?? label(plan.continuation.pauseReason)}</small>
            {value.info.writesAllowed && !plan.closed && <div className="session-tools">
              {plan.continuation.canPause && change('暂停自动接续',{op:'continuation',action:'pause',planId:plan.planId,
                expectedRevision:plan.revision,generation:plan.continuation.generation,operationId:crypto.randomUUID(),confirmed:true})}
              {plan.continuation.canResume && change('恢复自动接续',{op:'continuation',action:'resume',planId:plan.planId,
                expectedRevision:plan.revision,generation:plan.continuation.generation,operationId:crypto.randomUUID(),confirmed:true})}
            </div>}
          </section>}
          {value.info.writesAllowed && !plan.closed && <label>本次状态变更说明<input maxLength={2000} value={reason} onChange={e => edit(e.target.value)}/></label>}
          {plan.steps.map((item,i) => <section key={item.stepId}><strong>{i + 1}. {item.text}</strong>
            {item.condition && <p>{item.condition}</p>}{item.reason && <small>{item.reason}</small>}
            {value.info.writesAllowed && !plan.closed ? <div className="session-tools">
              {(Object.keys(stepLabels) as State[]).map(status => <button key={status}
                aria-pressed={status === item.status} disabled={status === item.status}
                onClick={() => void apply({ op: 'step', planId: plan.planId, expectedRevision: plan.revision,
                  operationId: crypto.randomUUID(), itemId: item.stepId, status, reason })}>{stepLabels[status]}</button>)}
            </div> : <span>{stepLabels[item.status as State] ?? item.status}</span>}</section>)}
        </>)}
        {value.kind === 'budgets' && <>
          {!value.budgets.length && <p>暂无验证记录。</p>}
          {value.budgets.map(item => <section key={item.instructionId}>
            <strong>{!item.enabled ? '未启用上限' : item.stopped ? '已停止' : item.paused ? '已暂停' : item.running ? '验证中' : '可用'}</strong>
            <span>已使用 {item.used} · 剩余 {item.remaining ?? '不限'}</span>
            {item.pauseReason && <small>{label(item.pauseReason)}</small>}
            {item.runs.map(r => <small key={r.executionId}>{r.executionId} · {label(r.status)}</small>)}
            {item.instructionId === value.owner && item.sessionId === value.owner && item.workerSessionId === value.owner ?
              item.enabled && !item.stopped && <div className="session-tools">
                {item.paused && change('增加一次验证', { op:'budget', action:'extend', revision:item.revision,
                  instructionId:item.instructionId, requestId:crypto.randomUUID(), confirmed:true })}
                {change('停止验证', { op:'budget', action:'stop', revision:item.revision,
                  instructionId:item.instructionId, requestId:crypto.randomUUID(), confirmed:true })}
              </div> : <span>关联记录 · 只读</span>}
          </section>)}
        </>}
        {value.kind === 'mailbox' && <>
          <strong>{value.page.pending} 条待处理 · {value.page.unread} 条未读 · {value.page.paused ? '已暂停' : '正常接收'}</strong>
          <div className="session-tools">
            {(['pending','abnormal','all'] as const).map(f => <button key={f} aria-pressed={value.filter === f}
              onClick={() => load({op:'mailbox',filter:f,sourceType:value.sourceType})}>{mailFilters[f]}</button>)}
            {value.page.writable && change(value.page.paused ? '恢复自动投递' : '暂停自动投递',
              {op:'mailPause',before:value.page.paused,paused:!value.page.paused,confirmed:true})}
          </div>
          <div className="session-tools" role="group" aria-label="消息来源">
            <button aria-pressed={!value.sourceType} onClick={() => load({op:'mailbox',filter:value.filter})}>全部来源</button>
            {(Object.keys(sources) as (keyof typeof sources)[]).map(sourceType => <button key={sourceType}
              aria-pressed={value.sourceType === sourceType} onClick={() => load({op:'mailbox',filter:value.filter,sourceType})}>{sources[sourceType]}</button>)}
          </div>
          {!value.page.messages.length && <p>此筛选下没有消息。</p>}
          {value.page.messages.map(m => <section key={m.messageId}>
            <small>{m.read ? '已读' : '未读'} · {sourceName(m.sourceType)} · {m.state === 'pending' ? '待处理' : label(m.state)} · {m.createdAt}</small>
            <p>{m.preview}</p>
            <button onClick={() => { if (query.op === 'mailbox') remember(query); load({op:'mailDetail',messageId:m.messageId}) }}>查看详情</button>
          </section>)}
          <div className="session-tools">
            {query.op === 'mailbox' && query.cursor && <button onClick={() => load({op:'mailbox',filter:value.filter,sourceType:value.sourceType})}>回到第一页</button>}
            {value.page.next && <button onClick={() => load({op:'mailbox',filter:value.filter,sourceType:value.sourceType,cursor:value.page.next!})}>下一页</button>}
          </div>
        </>}
        {value.kind === 'mailDetail' && <>
          <strong>{value.message.senderSessionId ?? sourceName(value.message.sourceType)} · {value.message.state === 'pending' ? '待处理' : label(value.message.state)}</strong>
          <small>{value.message.createdAt}{value.message.intent && ' · ' + label(value.message.intent)}</small>
          <p className="plain">{value.message.body ?? value.message.preview}</p>
          {value.message.errorMessage && <p className="warning">{value.message.errorMessage}</p>}
          <div className="session-tools">
            <button onClick={() => load(mailPage)}>返回信箱</button>
            {!value.message.read && <button onClick={() => void apply({op:'mailAction',messageId:value.message.messageId,action:'read',confirmed:true})}>标为已读</button>}
            {value.message.canHandle && <>
              {change('让本会话处理这条消息',{op:'mailAction',messageId:value.message.messageId,action:'process',confirmed:true})}
              {change('忽略这条消息并取消对应排队任务',{op:'mailAction',messageId:value.message.messageId,action:'ignore',confirmed:true})}
            </>}
          </div>
        </>}
        {value.kind === 'channels' && <>
          {!value.page.channels.length && <p>本会话没有协作频道。</p>}
          {value.page.channels.map(c => <section key={c.channelId}>
            <strong>{c.peer}</strong><small>{label(c.status)}</small>
            <button onClick={() => load({op:'channelHistory',channelId:c.channelId})}>查看往来消息</button>
          </section>)}
          {value.page.next && <button onClick={() => load({op:'channels',cursor:value.page.next!})}>下一页</button>}
          {query.op === 'channels' && query.cursor && <button onClick={() => load({op:'channels'})}>回到第一页</button>}
        </>}
        {value.kind === 'channelHistory' && <>
          <div className="session-tools">
            <button onClick={() => load({op:'channels'})}>返回频道</button>
            {value.page.next && <button onClick={() => load({op:'channelHistory',channelId:value.page.channelId,cursor:value.page.next!})}>更早消息</button>}
          </div>
          {!value.page.messages.length && <p>暂无往来消息。</p>}
          {value.page.messages.map(m => <section key={m.messageId}><strong>{m.senderSessionId === value.owner ? '本会话' : m.senderSessionId}</strong>
            <small>{m.createdAt} · {label(m.deliveryIntent)}{m.status && ' · ' + label(m.status)}</small><p className="plain">{m.body}</p>
          </section>)}
        </>}
        {value.kind === 'delivery' && <>
          <button onClick={() => { display(undefined); load({op:page}) }}>返回{titles[page]}</button>
          <strong>{value.info.title}</strong>
          <small>子任务 {value.info.workerSessionId} · 父任务 {value.info.parentWorkerSessionId}</small>
          {value.info.revisionOffer && !deliveryReview && <section>
            <strong>退回修改</strong>
            <small>原派发 {value.info.revisionOffer.dispatchId} · 回复 {value.info.revisionOffer.finalMessageId}</small>
            <label>修改意见<textarea rows={3} maxLength={4000} placeholder="说明需要修改的内容及验收要求"
              value={amendment?.target===value.info.revisionOffer.revision ? amendment.text : ''}
              onChange={e=>amend({target:value.info.revisionOffer!.revision,text:e.target.value})}/></label>
            <span>确认后由摘要会话向这个子任务追加指令，保留当前成果。</span>
            {amendment?.target===value.info.revisionOffer.revision && amendment.text.trim() &&
              change('退回「'+value.info.title+'」并发送以上修改意见',{op:'requestRevision',childId:value.info.workerSessionId,
                title:value.info.title,dispatchId:value.info.revisionOffer.dispatchId,revision:value.info.revisionOffer.revision,
                reason:amendment.text.trim(),requestId:crypto.randomUUID(),confirmed:true})}
          </section>}
          {value.info.retryReviewId && !deliveryReview && change('重新发起评审',{
            op:'retryReview',childId:value.info.workerSessionId,dispatchId:value.info.retryReviewId,confirmed:true})}
          {value.info.operation ? <section>
            <strong>最近交付 · {label(value.info.operation.state)} · {label(value.info.operation.phase)}</strong>
            <small>操作编号 {value.info.operation.operationId}</small>
            {value.info.operation.errorMessage && <p className="warning">{value.info.operation.errorMessage}</p>}
            {value.info.operation.deliveredGit && <small>已交付提交 {value.info.operation.deliveredGit.headOid}</small>}
            {value.info.operation.gitJobId && <small>集成作业 {value.info.operation.gitJobId}</small>}
            {value.info.operation.cleanupPending && <p>主机正在清理，请稍后刷新。</p>}
            {value.info.operation.artifacts.map(f => <ArtifactButton key={f.artifactId + '/' + f.version} id={id}
              pin={{id:f.artifactId,version:f.version,hash:f.contentHash ?? undefined,referenceId:f.referenceId ?? undefined}}>{f.title} · v{f.version}</ArtifactButton>)}
            {value.info.operation.revision != null && !deliveryReview && <div className="session-tools">
              {value.info.operation.canRetry && change('重试这次交付',{op:'retryDelivery',childId:value.info.workerSessionId,
                operationId:value.info.operation.operationId,revision:value.info.operation.revision,confirmed:true})}
              {value.info.operation.withdrawalVersion && change('撤回这次回收请求',{op:'withdrawDelivery',childId:value.info.workerSessionId,
                operationId:value.info.operation.operationId,revision:value.info.operation.revision,
                withdrawalVersion:value.info.operation.withdrawalVersion,confirmed:true})}
            </div>}
          </section> : <p>尚未产生交付记录。</p>}
          {value.info.canPreviewArtifacts && !deliveryReview && (!value.info.operation || ['completed','withdrawn'].includes(value.info.operation.state)) &&
            <button onClick={() => void apply({op:'prepareDelivery',childId:value.info.workerSessionId,title:value.info.title,
              requestId:crypto.randomUUID()})}>预览交付和回收范围</button>}
          {deliveryReview && deliveryReview.childId === value.info.workerSessionId && <section>
            <strong>交付「{deliveryReview.title}」给当前父任务</strong>
            <p>交付 {deliveryReview.files.counts.deliver} 项 · 保留 {deliveryReview.files.counts.retain} 项 · 清理 {deliveryReview.files.counts.purge} 项 · 历史 {deliveryReview.files.counts.legacy} 项</p>
            {deliveryReview.files.deliverables.map(f => <ArtifactButton key={f.artifactId+'/'+f.version} id={id}
              pin={{id:f.artifactId,version:f.version,hash:f.contentHash ?? undefined,referenceId:f.referenceId ?? undefined}}>{f.title} · v{f.version}</ArtifactButton>)}
            <p className="warning">确认后主机将按当前快照交付代码和文件，并按任务策略回收子任务及清理未保留的内容。此操作不代表集成测试通过。</p>
            <small>确认有效期至 {new Date(deliveryReview.expiresAt).toLocaleString()}</small>
            <label>输入子任务完整名称以确认<input value={title} autoComplete="off" onChange={e => rename(e.target.value)}/></label>
            {title === deliveryReview.title && change('确认交付并按主机策略回收「' + title + '」',{op:'acceptDelivery',
              childId:deliveryReview.childId,title,requestId:deliveryReview.requestId,confirmed:true})}
          </section>}
        </>}
        {value.kind === 'children' && <>
          {!value.page.workerSessions.length && <p>暂无直属子任务。</p>}
          {value.page.workerSessions.map(child => <section key={child.id}>
            <strong>{child.title}</strong><span>{label(child.lifecycleState)}</span><small>{child.id}</small>
            <button onClick={() => load({op:'delivery',childId:child.id})}>查看交付与验收</button>
          </section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
        {value.kind === 'acceptance' && <>
          <strong>{value.info.parentTaskTitle} · {label(value.info.state)}</strong>
          <span>{value.info.canPromote ? '主机允许提升' : '暂不能提升'} · {value.info.approvalSource === 'manual_user' ? '用户手动验收' :
            value.info.approvalSource === 'agent_verified' ? '自动验证' : '尚无有效验收'}</span>
          {value.info.reason && <small>{value.info.reason}</small>}
          {value.info.currentHeadOid && <small>当前提交 {value.info.currentHeadOid}</small>}
          {value.info.testedHeadOid && <small>已测试提交 {value.info.testedHeadOid}</small>}
          {value.info.acceptedHeadOid && <small>手动验收提交 {value.info.acceptedHeadOid}</small>}
          {value.info.receiptId && <small>回执 {value.info.receiptId}</small>}
          {value.info.hasUnintegratedChildren && <p className="warning">还有子任务未集成，完成集成后再刷新。</p>}
          {!approval && value.info.state !== 'not_applicable' && !value.info.hasUnintegratedChildren &&
            value.info.hierarchyRevision != null && value.info.bindingRevision != null && <div className="session-tools">
              {change('捕获当前集成快照', { op:'snapshot', hierarchyRevision:value.info.hierarchyRevision,
                bindingRevision:value.info.bindingRevision, requestId:crypto.randomUUID(), confirmed:true })}
              {value.info.manualAcceptance && !value.info.canPromote &&
                <button onClick={() => void apply({ op:'prepareApproval', hierarchyRevision:value.info.hierarchyRevision!,
                  bindingRevision:value.info.bindingRevision!, requestId:crypto.randomUUID() })}>预览手动验收</button>}
            </div>}
          {approval && <section>
            <strong>手动验收「{approval.parentTaskTitle}」</strong>
            <span>提交 {approval.parentHeadOid}</span><small>快照 {approval.snapshotId}</small>
            <p className="warning">自动验证{approval.automatedVerification === 'failed' ? '失败' :
              approval.automatedVerification === 'passed' ? '通过' : '结果未知'}。手动验收将允许该版本继续交付，不会改变测试结果。</p>
            <label><input type="checkbox" checked={acknowledged} onChange={e => acknowledge(e.target.checked)}/>
              我已核对当前提交及验证结果，接受该版本</label>
            {acknowledged && change('手动验收 ' + approval.parentHeadOid,{ op:'approve', intentId:approval.intentId,
              head:approval.parentHeadOid, snapshotId:approval.snapshotId, acknowledgedAutomatedFailure:approval.automatedVerification === 'failed',
              requestId:crypto.randomUUID(), confirmed:true })}
          </section>}
        </>}
        {value.kind==='reclamation' && query.op==='reclamation' && <>
          <button onClick={()=>load({op:'deliveries'})}>返回交付列表</button>
          {!value.page.items.length && <p>没有子任务回收记录。</p>}
          {value.page.items.map(c=>{
            const args = {op:'resolveRequest',cursor:query.cursor,childId:c.workerSessionId,title:c.title,confirmed:true} as const
            return <section key={c.workerSessionId}><strong>{c.title}</strong>
              <small>{reclamationStates.get(c.disposition) ?? label(c.disposition)}{c.phase && ' · '+label(c.phase)}</small>
              {c.operationId && <small>回收作业 {c.operationId}</small>}
              {c.gitJobId && <small>集成作业 {c.gitJobId}</small>}
              {c.completedAt && <small>{c.completedAt}</small>}
              {c.createId && c.createUpdatedAt && c.disposition==='not_started' && change('重试创建「'+c.title+'」',{
                ...args,action:'retry_creation',dispatchId:c.createId,updatedAt:c.createUpdatedAt})}
              {c.amendmentId && c.amendmentUpdatedAt && <>
                <p className="plain">{c.amendmentPreview}</p>
                {change('取消「'+c.title+'」未发送的追加指令',{...args,action:'cancel_amendment',dispatchId:c.amendmentId,updatedAt:c.amendmentUpdatedAt})}</>}
              {c.requestId && c.disposition==='request_only' && change('继续处理「'+c.title+'」原回收请求',{
                ...args,action:'reconcile_history',dispatchId:c.requestId})}
              {c.disposition==='no_reclamation_request' && c.logicalSessionId && change('按主机策略回收「'+c.title+'」，将清理未保留的子任务内容',{
                ...args,action:'request_reclamation'})}
              {c.logicalSessionId && <button onClick={()=>load({op:'delivery',childId:c.workerSessionId})}>查看交付与回收状态</button>}
            </section>
          })}
          <div className="session-tools">{query.cursor && <button onClick={()=>load({op:'reclamation'})}>第一页</button>}
            {value.page.nextCursor && <button onClick={()=>load({op:'reclamation',cursor:value.page.nextCursor!})}>下一页</button>}</div>
        </>}
        {value.kind === 'deliveries' && <>
          <button onClick={()=>load({op:'reclamation'})}>待处理请求与回收历史</button>
          {!value.page.items.length && <p>暂无子任务交付。</p>}
          {value.page.items.map(d => <section key={d.operationId}><strong>{d.title}</strong>
            <span>{label(d.state)} · {label(d.phase)}</span>
            {d.errorMessage && <small className="warning">{d.errorMessage}</small>}
            <small>操作编号 {d.operationId}</small>
            {d.deliveredGit && <small>已交付提交 {d.deliveredGit.headOid}</small>}
            {d.gitJobId && <small>集成作业 {d.gitJobId}</small>}
            {d.artifacts.map(f => <ArtifactButton key={f.artifactId + '/' + f.version} id={id} pin={{ id:f.artifactId, version:f.version, hash:f.contentHash ?? undefined, referenceId:f.referenceId ?? undefined }}>
              {f.title} · v{f.version}</ArtifactButton>)}
            <button onClick={() => load({op:'delivery',childId:d.workerSessionId})}>查看子任务最新状态</button>
          </section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
      </fieldset>}
      {message && <p role="status">{message}</p>}
      {confirmation ? <footer><span>{confirmation.label}？</span><button disabled={busy} onClick={() => ask(undefined)}>取消</button>
        <button disabled={busy} className="primary" onClick={() => void apply(confirmation.action)}>确认</button></footer> :
        <footer><button disabled={busy} onClick={reload}>刷新</button><button disabled={busy} onClick={close}>完成</button></footer>}
    </div>
  </Modal>
}

function Paging({ result, query, load }: { result: Extract<SessionResult, {kind:'queue'|'deliveries'|'children'}>; query: SessionOperation; load: (input: SessionOperation) => void }) {
  const queue = result.kind === 'queue'
  const next = queue ? result.page.next : result.page.nextCursor
  return <div className="session-tools">
    {(query.op === 'queue' && query.after || (query.op === 'deliveries' || query.op === 'children') && query.cursor) &&
      <button onClick={() => load({ op:result.kind })}>回到第一页</button>}
    {next && <button onClick={() => load(queue ? { op:'queue', after:next } : { op:result.kind, cursor:next })}>下一页</button>}
  </div>
}

export function ForkButton({ id, itemId }: { id: string; itemId: string }) {
  const [open, show] = useState(false)
  return <><IconButton label="从这条回复分叉" onClick={() => show(true)}><GitFork size={13}/></IconButton>
    {open && <Fork id={id} itemId={itemId} close={() => show(false)}/>}</>
}

function Fork({ id, itemId, close }: { id:string; itemId:string; close:()=>void }) {
  const [title, set] = useState<string>()
  const [version, refresh] = useState(0)
  const [state, update] = useState('')
  const [busy, wait] = useState(false)
  const [done, finish] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const { value, error } = useLoad(() => window.desktop.sessionAction(id, { op:'forkPreview', itemId }), JSON.stringify([id,itemId,version]))
  const preview = value?.kind === 'forkPreview' && value.preview
  async function submit() {
    if (busy || !preview || done) return
    wait(true)
    try {
      await window.desktop.sessionAction(id, { op:'fork', itemId, requestId, title:title ?? preview.suggestedTitle, sourceBindingId:preview.sourceBindingId, confirmed:true })
      update('已创建分叉，可以在工作台打开。')
      finish(true)
    } catch (e) { update(explain(e)) } finally { wait(false) }
  }
  return <Modal label="从这条回复分叉" close={close}><div className="operation-panel">
    {!preview ? <Status error={error} retry={() => refresh(v => v+1)}/> : <>
      <strong>{preview.sourceSessionTitle} · {preview.providerName}</strong>
      <p>{preview.sourceExcerpt}</p>
      <label>新会话名称<input disabled={busy || done} maxLength={512} value={title ?? preview.suggestedTitle} onChange={e => set(e.target.value)}/></label>
      {state && <span role="status">{state}</span>}
      <footer><button disabled={busy} onClick={close}>{done ? '完成' : '取消'}</button>
        {!done && <button className="primary" disabled={busy || !(title ?? preview.suggestedTitle).trim()} onClick={submit}>创建分叉</button>}</footer>
    </>}
  </div></Modal>
}

function EditTask({target,change}:{target:Extract<SessionResult,{kind:'task'}>['info'];change:(label:string,action:SessionOperation)=>ReactNode}) {
  const {title,mainAgentId} = target.workerSession
  const [name,rename] = useState(title)
  const [role,select] = useState(mainAgentId ?? '')
  const next = name.trim()
  const selected = target.agents?.find(a=>a.id===role)
  return <section>
    <label>任务标题<input maxLength={512} value={name} onChange={e=>rename(e.target.value)}/></label>
    {!!target.agents?.length && <label>主角色<select value={role} onChange={e=>select(e.target.value)}>
      {!target.agents.some(a=>a.id===mainAgentId) && <option value={mainAgentId ?? ''}>保留当前角色</option>}
      {target.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
    </select></label>}
    {next && (next!==title || role!==(mainAgentId ?? '')) && change('保存任务「'+next+'」'+
      (selected ? ' · '+selected.name : '')+(next!==title ? '，停用自动命名' : ''),{
      op:'editTask',title:next,expectedTitle:title,mainAgentId:role || null,expectedAgent:mainAgentId ?? null,requestId:crypto.randomUUID(),confirmed:true})}
  </section>
}

function PermissionEditor({current,confirm}: {
  current: Extract<SessionResult,{kind:'permissions'}>['current']
  confirm:(label:string,action:Extract<SessionOperation,{op:'setPermissions'}>)=>void
}) {
  const [sandbox,select] = useState(current.sandbox)
  const [approvalPolicy,choose] = useState(current.approvalPolicy)
  const custom = current.permissionControl.mode === 'custom'
  const changed = sandbox !== current.sandbox || approvalPolicy !== current.approvalPolicy
  return <>
    <strong>{current.providerId} · 当前会话</strong>
    <span>从下一轮生效。正在执行的操作和待处理的审批保持原样。</span>
    <span>文件访问权限</span>
    <SandboxOptions value={sandbox ?? undefined} change={value=>{
      if (!value) return
      select(value)
      if (!custom || !approvalPolicy) choose(permission(value).approvalPolicy)
    }}/>
    {custom ? <>
      <span>操作审批</span>
      <div className="segmented" role="group" aria-label="操作审批">
        {(Object.keys(policies) as (keyof typeof policies)[]).map(key=>
          <button key={key} type="button" aria-pressed={key===approvalPolicy} onClick={()=>choose(key)}>{policies[key]}</button>)}
      </div>
    </> : <span>此设备仅能选择预设。审批方式为{approvalPolicy ? policies[approvalPolicy] : '引擎默认'}。</span>}
    {sandbox==='danger-full-access' && <p className="warning" role="alert">允许访问工作区之外的文件。</p>}
    {approvalPolicy==='never' && <p className="warning" role="alert">执行操作时不会请求审批。</p>}
    <footer><button type="button" disabled={!changed || !sandbox || !approvalPolicy}
      onClick={()=>sandbox && approvalPolicy && confirm('将此会话设为'+sandboxes[sandbox]+'，审批方式为'+policies[approvalPolicy],
        {op:'setPermissions',before:current,sandbox,approvalPolicy,confirmed:true})}>保存权限</button></footer>
  </>
}

export function WorkspaceRecovery({state,confirm}:{
  state:Extract<SessionResult,{kind:'workspaceRecovery'}>['state']
  confirm:(label:string,action:SessionOperation)=>void
}) {
  if (!state.orphaned) return <p>当前工作区可用，无需恢复。</p>
  const {token,sessionId,logicalSessionId,routingVersion,schemaVersion}=state
  function recover(label:string,choice:Extract<SessionOperation,{op:'recoverWorkspace'}>['choice']) {
    if (token) confirm(label,{op:'recoverWorkspace',choice,confirmed:true,
      before:{token,sessionId,logicalSessionId,routingVersion,schemaVersion}})
  }
  return <>
    <strong>原工作区不可用，会话记录已保留</strong>
    {state.originalBranchName && <span>原分支 · {state.originalBranchName}</span>}
    {state.originalPath && <span className="clip" title={state.originalPath}>{state.originalPath}</span>}
    {!token && <p>主机没有可用的恢复操作，请先检查原目录和当前引擎权限。</p>}
    {token && <p>只更改当前会话。已启动的终端和命令仍留在原工作区。</p>}
    {state.canRebuild && <button onClick={()=>recover('重新创建原工作区',{action:'rebuild'})}>重建工作区</button>}
    {state.worktrees.map(tree=><section key={tree.worktreeId}>
      <strong>{tree.branchName || '未关联分支'}{tree.isMain && ' · 主工作树'}</strong>
      <span className="clip" title={tree.path}>{tree.path}</span>
      <button onClick={()=>recover('将当前会话切换到「'+(tree.branchName || '未关联分支')+'」 '+tree.path,
        {action:'switch',targetWorktreeId:tree.worktreeId})}>切换到此工作树</button>
    </section>)}
  </>
}
