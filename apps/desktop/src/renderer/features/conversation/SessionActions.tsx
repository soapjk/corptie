import { uiText } from '../../../bridge/locale'
import { SandboxOptions, policies, permission, sandboxes } from '../../ui/SessionPermissions'
import { useRef, useState, type ReactNode } from 'react'
import { GitFork } from 'lucide-react'
import type { SessionOperation, SessionResult } from '../../../main/sessionOperations'
import { explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { ArtifactButton } from './SessionFiles'
import { label } from '../../ui/status'

const sources = {channel:uiText('频道', "Channels"),automation:uiText('自动化', "Automation"),background:uiText('后台任务', "Background tasks"),system:uiText('系统', "System")}
const sourceName = (key:string) => Object.hasOwn(sources,key) ? sources[key as keyof typeof sources] : key
const reclamationStates = new Map(Object.entries({not_started:uiText('未启动', "Not started"),reclaimed:uiText('已回收', "Reclaimed"),purge_pending:uiText('待清理', "Cleanup pending"),
  blocked:uiText('回收受阻', "Cleanup blocked"),existing_operation:uiText('已有回收作业', "Reclamation job exists"),request_only:uiText('等待处理回收请求', "Reclamation pending"),no_reclamation_request:uiText('尚未申请回收', "Reclamation not requested")}))
const mailFilters = { pending:uiText('待处理', "Needs attention"), abnormal:uiText('异常', "Error"), all:uiText('全部', "All") }
const titles = { permissions:uiText('权限与审批', "Permissions and approvals"), workspaceHistory:uiText('历史工作区', "Past workspaces"), workspaceRecovery:uiText('恢复工作区', "Recover workspace"), mailbox:uiText('会话信箱', "Session inbox"), channels:uiText('协作频道', "Collaboration channels"), queue: uiText('消息队列', "Message queue"), task: uiText('任务管理', "Task management"), plan: uiText('执行清单', "Execution checklist"), budgets: uiText('验证预算', "Verification budget"), children:uiText('子任务', "Subtasks"), deliveries: uiText('子任务交付', "Subtask delivery"), acceptance:uiText('集成验收', "Integration acceptance"), deletion: uiText('删除预检', "Review deletion") }
type Page = keyof typeof titles
const stepLabels = { pending: uiText('待处理', "Needs attention"), inProgress: uiText('进行中', "In progress"), completed: uiText('已完成', "Completed"), blocked: uiText('受阻', "Blocked") }
type State = keyof typeof stepLabels

export function SessionActions({ id, worker, local, recovery, history, permissions, children }: { recovery:boolean; permissions:boolean; history:boolean; id: string; worker: boolean; local:boolean; children?:ReactNode }) {
  const [page, select] = useState<Page>()
  const available: Page[] = worker ? ['queue','task','plan','budgets','children','deliveries','acceptance'] : ['queue']
  if (permissions) available.push('permissions')
  if (history) available.push('workspaceHistory')
  if (recovery) available.push('workspaceRecovery')
  if (local) available.push('mailbox','channels')
  return <section><h3>{uiText("会话操作", "Session Actions")}</h3><div className="session-tools">{available.map(key =>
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
        note(result.outcome==='waiting' ? uiText('当前回复结束后切换工作区。', "Workspace will switch after this reply.") : uiText('主机已确认当前会话的工作区可用。', "The host confirmed this workspace is available."))
        return
      }
      if (result.kind === 'revisionReceipt') {
        amend(undefined)
        note(uiText('已受理修改意见，派发编号 ', "Changes requested. Dispatch ID ")+result.dispatchId+uiText('。请在子任务中查看执行进度。', ". See the subtask for progress."))
        return
      }
      if (result.kind === 'deliveryReceipt') {
        note(uiText('主机已受理交付，操作编号 ', "Delivery accepted. Operation ID ") + result.operationId + uiText('。交付结果和集成验收请分别核对。', ". Check delivery and integration acceptance separately."))
        load({op:'deliveries'})
        return
      }
      if (result.kind === 'approval') { preview(result.details); return }
      if (result.kind === 'snapshot') {
        note(uiText('已捕获快照 ', "Snapshot captured ") + result.item.snapshotId + ' · ' + result.item.parentHeadOid + uiText('。快照不代表已通过测试。', ". Capturing a snapshot does not verify tests."))
        return
      }
      edit('')
      if (action.op === 'delete') { close(); return }
      note(uiText('主机已确认，已重新读取。', "Host confirmed. Data refreshed."))
      if (action.op === 'setPermissions') note(uiText('已保存。新权限从下一轮开始使用。', "Saved. Permissions apply next turn."))
      if (action.op === 'mailAction') load(mailPage)
      if (action.op === 'pause') load({ op: 'queue' })
    } catch (e) { note(explain(e) + uiText(' 请核对刷新后的状态。', " Check the refreshed status.")) }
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
          <strong>{uiText("历史工作区 · 只读", "Past workspace · Read only")}</strong>
          <span>{uiText("查看保留的消息，不会切换当前会话的工作区。", "Browse retained messages without switching workspaces.")}</span>
          {!value.rows.length && <p>{uiText("暂无历史工作区", "No past workspaces")}</p>}
          {value.rows.map(row=><button key={row.bindingId} onClick={()=>load({op:'workspaceHistory',binding:row.bindingId})}>
            {row.branchName || uiText('未关联分支', "No branch")} · {row.providerId} · {row.createdAt}
            {row.availability && row.availability!=='available' && uiText(' · 目录不可用', " · Folder unavailable")}
          </button>)}
          {value.before && <button onClick={()=>load({op:'workspaceHistory',before:value.before!})}>{uiText("更早的工作区", "Earlier workspaces")}</button>}
          {query.op==='workspaceHistory' && query.before && <button onClick={()=>load({op:'workspaceHistory'})}>{uiText("返回最近工作区", "Recent workspaces")}</button>}
        </>}
        {value.kind==='workspaceHistory' && <>
          <div className="session-tools">
            <button onClick={()=>load({op:'workspaceHistory'})}>{uiText("返回工作区列表", "Back to workspaces")}</button>
            {value.before && <button onClick={()=>load({op:'workspaceHistory',binding:value.binding,before:value.before!})}>{uiText("更早的消息", "Earlier messages")}</button>}
            {query.op==='workspaceHistory' && query.before && <button onClick={()=>load({op:'workspaceHistory',binding:value.binding})}>{uiText("最近的消息", "Recent messages")}</button>}
          </div>
          <strong>{uiText("只读记录 ·", "Read only ·")} {value.items.length} {uiText("条", " messages")}</strong>
          {!value.items.length && <p>{uiText("此工作区没有可查看的消息。", "No messages in this workspace.")}</p>}
          {value.items.map(item=><section key={item.id}>
            <small>{item.type==='userMessage' ? uiText('用户', "User") : item.type==='agentMessage' ? uiText('助手', "Assistant") : item.tool?.name || label(item.type)} · {item.createdAt}</small>
            {item.withdrawn ? <span>{uiText("消息已撤回", "Message withdrawn")}</span> : <>
              {item.text && <pre>{item.text}</pre>}
              {item.tool && <span>{label(item.tool.status)}</span>}
              {item.tool?.result && <pre>{item.tool.result}</pre>}
              {item.plan?.explanation && <p>{item.plan.explanation}</p>}
              {item.steps?.map((step,i)=><p key={i}>{label(step.status)} · {step.text} {step.reason}</p>)}
              {item.files>0 && <span>{uiText("附件", "Attachments")} {item.files} {uiText("项", " items")}</span>}
            </>}
          </section>)}
        </>}
        {value.kind === 'queue' && <>
          <h3>{value.page.paused ? uiText('已暂停', "Paused") : uiText('自动投递中', "Automatic delivery on")} · {value.page.count} {uiText("条", " messages")}</h3>
          {change(value.page.paused ? uiText('恢复投递', "Resume delivery") : uiText('暂停投递', "Pause delivery"),
            { op: 'pause', paused: !value.page.paused, generation: value.page.generation })}
          {value.page.items.map(item => <section key={item.operationId}>{item.text}
            {!!item.imageCount && <small> {uiText("· 图片", "· Images ")} {item.imageCount} {uiText("张", " files")}</small>}</section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
        {target && <>
          <h3>{target.workerSession.title}</h3>
          {target.actions.edit.available && target.workerSession.mainAgentId !== undefined &&
            <EditTask key={version} target={target} change={change}/>}
          {target.actions.restart.available ? change(uiText('重启任务会话', "Restart task session"), { op: 'restart', confirmed: true, requestId: crypto.randomUUID() }) :
            <span className="caption">{uiText("当前状态不允许重启 ·", "Restart unavailable ·")} {target.actions.restart.reason}</span>}
          {target.actions.edit.available && target.workerSession.autoTitleEnabled != null &&
            change(target.workerSession.autoTitleEnabled ? uiText('停用自动命名，保留当前名称', "Disable automatic naming and keep current name") : uiText('恢复自动命名', "Resume automatic naming"), {
              op:'autoTitle',expectedTitle:target.workerSession.title,confirmed:true,
              enabled:!target.workerSession.autoTitleEnabled,requestId:crypto.randomUUID()
            })}
          {target.actions.edit.available && target.workerSession.coordinationEnabled != null &&
            change(target.workerSession.coordinationEnabled ? uiText('关闭协作', "Disable collaboration") : uiText('开启协作', "Enable collaboration"), {
              op: 'coordination', confirmed: true, enabled: !target.workerSession.coordinationEnabled, requestId: crypto.randomUUID()
            })}
          {target.actions.delete.available && <button onClick={() => load({ op: 'deletion' })}>{uiText("查看删除影响…", "Review deletion impact…")}</button>}
        </>}
        {del && <>
          <p>{uiText("关联会话", "Linked sessions")} {del.associatedSessionCount} {uiText("个 · 子任务", " · Subtasks ")} {del.childWorkerSessionIds.length} {uiText("个 · 交付物", " · Artifacts ")} {del.artifacts.length} {uiText("个", " items")}</p>
          {del.worktree && <span>{uiText("分支", "Branch")} {del.worktree.branchName} · {del.worktree.dirty ? uiText('有未提交的改动', "Uncommitted changes") : uiText('工作区干净', "Clean working directory")}</span>}
          {[...del.blockers,...del.risks].map((r,i) => <p className="warning" key={i}>{r.message || r.code}</p>)}
          {del.status === 'safe' && del.selection && !del.blockers.length && !del.risks.length ? <>
            <label>{uiText("输入完整任务名称以删除，保留工作树和交付物", "Enter the full task name to delete it and keep its worktree and artifacts")}<input value={title} onChange={e => rename(e.target.value)}/></label>
            {title.trim() && change(uiText('确认删除「', "Confirm deletion of 「") + title.trim() + '」', { op: 'delete', requestId: crypto.randomUUID(), confirmed: true, title: title.trim(), selection: del.selection })}
          </> : <p className="warning">{uiText("未通过安全预检，不能删除。", "Safety check failed. Deletion unavailable.")}</p>}
          <button onClick={() => load({ op: 'task' })}>{uiText("返回任务", "Back to task")}</button>
        </>}
        {value.kind === 'plan' && (!plan ? <p>{uiText("暂无执行清单。", "No execution checklist.")}</p> : <>
          <h3>{plan.fixed || plan.continuation?.mode === 'fixed' ? uiText('固定清单', "Fixed checklist") : plan.continuation?.mode === 'goal' ? uiText('目标清单', "Goal checklist") : uiText('执行清单', "Execution checklist")} {uiText("· 第", "· Revision ")} {plan.revision} {uiText("版", " ")} {plan.closed && uiText(' · 已关闭', " · Closed")}</h3>
          {plan.continuation && <section>
            <strong>{uiText("自动接续 ·", "Auto-resume ·")} {label(plan.continuation.state)}</strong>
            <small>{plan.continuation.reason ?? label(plan.continuation.pauseReason)}</small>
            {value.info.writesAllowed && !plan.closed && <div className="session-tools">
              {plan.continuation.canPause && change(uiText('暂停自动接续', "Pause auto-resume"),{op:'continuation',action:'pause',planId:plan.planId,
                expectedRevision:plan.revision,generation:plan.continuation.generation,operationId:crypto.randomUUID(),confirmed:true})}
              {plan.continuation.canResume && change(uiText('恢复自动接续', "Resume automatically"),{op:'continuation',action:'resume',planId:plan.planId,
                expectedRevision:plan.revision,generation:plan.continuation.generation,operationId:crypto.randomUUID(),confirmed:true})}
            </div>}
          </section>}
          {value.info.writesAllowed && !plan.closed && <label>{uiText("本次状态变更说明", "Reason for status change")}<input maxLength={2000} value={reason} onChange={e => edit(e.target.value)}/></label>}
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
          {!value.budgets.length && <p>{uiText("暂无验证记录。", "No verification records.")}</p>}
          {value.budgets.map(item => <section key={item.instructionId}>
            <strong>{!item.enabled ? uiText('未启用上限', "No limit enabled") : item.stopped ? uiText('已停止', "Stopped") : item.paused ? uiText('已暂停', "Paused") : item.running ? uiText('验证中', "Verifying") : uiText('可用', "Available")}</strong>
            <span>{uiText("已使用", "Used")} {item.used} {uiText("· 剩余", "· Remaining ")} {item.remaining ?? uiText('不限', "Unlimited")}</span>
            {item.pauseReason && <small>{label(item.pauseReason)}</small>}
            {item.runs.map(r => <small key={r.executionId}>{r.executionId} · {label(r.status)}</small>)}
            {item.instructionId === value.owner && item.sessionId === value.owner && item.workerSessionId === value.owner ?
              item.enabled && !item.stopped && <div className="session-tools">
                {item.paused && change(uiText('增加一次验证', "Add one verification"), { op:'budget', action:'extend', revision:item.revision,
                  instructionId:item.instructionId, requestId:crypto.randomUUID(), confirmed:true })}
                {change(uiText('停止验证', "Stop verification"), { op:'budget', action:'stop', revision:item.revision,
                  instructionId:item.instructionId, requestId:crypto.randomUUID(), confirmed:true })}
              </div> : <span>{uiText("关联记录 · 只读", "Related records · Read only")}</span>}
          </section>)}
        </>}
        {value.kind === 'mailbox' && <>
          <strong>{value.page.pending} {uiText("条待处理 ·", " pending ·")} {value.page.unread} {uiText("条未读 ·", " unread ·")} {value.page.paused ? uiText('已暂停', "Paused") : uiText('正常接收', "Receiving")}</strong>
          <div className="session-tools">
            {(['pending','abnormal','all'] as const).map(f => <button key={f} aria-pressed={value.filter === f}
              onClick={() => load({op:'mailbox',filter:f,sourceType:value.sourceType})}>{mailFilters[f]}</button>)}
            {value.page.writable && change(value.page.paused ? uiText('恢复自动投递', "Resume automatic delivery") : uiText('暂停自动投递', "Pause automatic delivery"),
              {op:'mailPause',before:value.page.paused,paused:!value.page.paused,confirmed:true})}
          </div>
          <div className="session-tools" role="group" aria-label={uiText("消息来源", "Message source")}>
            <button aria-pressed={!value.sourceType} onClick={() => load({op:'mailbox',filter:value.filter})}>{uiText("全部来源", "All sources")}</button>
            {(Object.keys(sources) as (keyof typeof sources)[]).map(sourceType => <button key={sourceType}
              aria-pressed={value.sourceType === sourceType} onClick={() => load({op:'mailbox',filter:value.filter,sourceType})}>{sources[sourceType]}</button>)}
          </div>
          {!value.page.messages.length && <p>{uiText("此筛选下没有消息。", "No messages match this filter.")}</p>}
          {value.page.messages.map(m => <section key={m.messageId}>
            <small>{m.read ? uiText('已读', "Read") : uiText('未读', "Unread")} · {sourceName(m.sourceType)} · {m.state === 'pending' ? uiText('待处理', "Needs attention") : label(m.state)} · {m.createdAt}</small>
            <p>{m.preview}</p>
            <button onClick={() => { if (query.op === 'mailbox') remember(query); load({op:'mailDetail',messageId:m.messageId}) }}>{uiText("查看详情", "Details")}</button>
          </section>)}
          <div className="session-tools">
            {query.op === 'mailbox' && query.cursor && <button onClick={() => load({op:'mailbox',filter:value.filter,sourceType:value.sourceType})}>{uiText("回到第一页", "First page")}</button>}
            {value.page.next && <button onClick={() => load({op:'mailbox',filter:value.filter,sourceType:value.sourceType,cursor:value.page.next!})}>{uiText("下一页", "Next page")}</button>}
          </div>
        </>}
        {value.kind === 'mailDetail' && <>
          <strong>{value.message.senderSessionId ?? sourceName(value.message.sourceType)} · {value.message.state === 'pending' ? uiText('待处理', "Needs attention") : label(value.message.state)}</strong>
          <small>{value.message.createdAt}{value.message.intent && ' · ' + label(value.message.intent)}</small>
          <p className="plain">{value.message.body ?? value.message.preview}</p>
          {value.message.errorMessage && <p className="warning">{value.message.errorMessage}</p>}
          <div className="session-tools">
            <button onClick={() => load(mailPage)}>{uiText("返回信箱", "Back to inbox")}</button>
            {!value.message.read && <button onClick={() => void apply({op:'mailAction',messageId:value.message.messageId,action:'read',confirmed:true})}>{uiText("标为已读", "Mark as read")}</button>}
            {value.message.canHandle && <>
              {change(uiText('让本会话处理这条消息', "Handle this message in this session"),{op:'mailAction',messageId:value.message.messageId,action:'process',confirmed:true})}
              {change(uiText('忽略这条消息并取消对应排队任务', "Ignore this message and cancel its queued task"),{op:'mailAction',messageId:value.message.messageId,action:'ignore',confirmed:true})}
            </>}
          </div>
        </>}
        {value.kind === 'channels' && <>
          {!value.page.channels.length && <p>{uiText("本会话没有协作频道。", "No collaboration channels in this session.")}</p>}
          {value.page.channels.map(c => <section key={c.channelId}>
            <strong>{c.peer}</strong><small>{label(c.status)}</small>
            <button onClick={() => load({op:'channelHistory',channelId:c.channelId})}>{uiText("查看往来消息", "View messages")}</button>
          </section>)}
          {value.page.next && <button onClick={() => load({op:'channels',cursor:value.page.next!})}>{uiText("下一页", "Next page")}</button>}
          {query.op === 'channels' && query.cursor && <button onClick={() => load({op:'channels'})}>{uiText("回到第一页", "First page")}</button>}
        </>}
        {value.kind === 'channelHistory' && <>
          <div className="session-tools">
            <button onClick={() => load({op:'channels'})}>{uiText("返回频道", "Back to channels")}</button>
            {value.page.next && <button onClick={() => load({op:'channelHistory',channelId:value.page.channelId,cursor:value.page.next!})}>{uiText("更早消息", "Earlier messages")}</button>}
          </div>
          {!value.page.messages.length && <p>{uiText("暂无往来消息。", "No messages yet.")}</p>}
          {value.page.messages.map(m => <section key={m.messageId}><strong>{m.senderSessionId === value.owner ? uiText('本会话', "This session") : m.senderSessionId}</strong>
            <small>{m.createdAt} · {label(m.deliveryIntent)}{m.status && ' · ' + label(m.status)}</small><p className="plain">{m.body}</p>
          </section>)}
        </>}
        {value.kind === 'delivery' && <>
          <button onClick={() => { display(undefined); load({op:page}) }}>{uiText("返回", "Back")}{titles[page]}</button>
          <strong>{value.info.title}</strong>
          <small>{uiText("子任务", "Subtasks")} {value.info.workerSessionId} {uiText("· 父任务", "· Parent task")} {value.info.parentWorkerSessionId}</small>
          {value.info.revisionOffer && !deliveryReview && <section>
            <strong>{uiText("退回修改", "Request changes")}</strong>
            <small>{uiText("原派发", "Original dispatch")} {value.info.revisionOffer.dispatchId} {uiText("· 回复", "· Reply")} {value.info.revisionOffer.finalMessageId}</small>
            <label>{uiText("修改意见", "Requested changes")}<textarea rows={3} maxLength={4000} placeholder={uiText("说明需要修改的内容及验收要求", "Describe changes and acceptance criteria")}
              value={amendment?.target===value.info.revisionOffer.revision ? amendment.text : ''}
              onChange={e=>amend({target:value.info.revisionOffer!.revision,text:e.target.value})}/></label>
            <span>{uiText("确认后由摘要会话向这个子任务追加指令，保留当前成果。", "The summary session will send follow-up instructions to this subtask and retain existing work.")}</span>
            {amendment?.target===value.info.revisionOffer.revision && amendment.text.trim() &&
              change(uiText('退回「', "Return 「")+value.info.title+uiText('」并发送以上修改意见', "」 with these instructions"),{op:'requestRevision',childId:value.info.workerSessionId,
                title:value.info.title,dispatchId:value.info.revisionOffer.dispatchId,revision:value.info.revisionOffer.revision,
                reason:amendment.text.trim(),requestId:crypto.randomUUID(),confirmed:true})}
          </section>}
          {value.info.retryReviewId && !deliveryReview && change(uiText('重新发起评审', "Request another review"),{
            op:'retryReview',childId:value.info.workerSessionId,dispatchId:value.info.retryReviewId,confirmed:true})}
          {value.info.operation ? <section>
            <strong>{uiText("最近交付 ·", "Last delivery ·")} {label(value.info.operation.state)} · {label(value.info.operation.phase)}</strong>
            <small>{uiText("操作编号", "Operation ID")} {value.info.operation.operationId}</small>
            {value.info.operation.errorMessage && <p className="warning">{value.info.operation.errorMessage}</p>}
            {value.info.operation.deliveredGit && <small>{uiText("已交付提交", "Delivered commit")} {value.info.operation.deliveredGit.headOid}</small>}
            {value.info.operation.gitJobId && <small>{uiText("集成作业", "Integration job")} {value.info.operation.gitJobId}</small>}
            {value.info.operation.cleanupPending && <p>{uiText("主机正在清理，请稍后刷新。", "Host cleanup in progress. Refresh later.")}</p>}
            {value.info.operation.artifacts.map(f => <ArtifactButton key={f.artifactId + '/' + f.version} id={id}
              pin={{id:f.artifactId,version:f.version,hash:f.contentHash ?? undefined,referenceId:f.referenceId ?? undefined}}>{f.title} · v{f.version}</ArtifactButton>)}
            {value.info.operation.revision != null && !deliveryReview && <div className="session-tools">
              {value.info.operation.canRetry && change(uiText('重试这次交付', "Retry this delivery"),{op:'retryDelivery',childId:value.info.workerSessionId,
                operationId:value.info.operation.operationId,revision:value.info.operation.revision,confirmed:true})}
              {value.info.operation.withdrawalVersion && change(uiText('撤回这次回收请求', "Withdraw this reclamation request"),{op:'withdrawDelivery',childId:value.info.workerSessionId,
                operationId:value.info.operation.operationId,revision:value.info.operation.revision,
                withdrawalVersion:value.info.operation.withdrawalVersion,confirmed:true})}
            </div>}
          </section> : <p>{uiText("尚未产生交付记录。", "No deliveries yet.")}</p>}
          {value.info.canPreviewArtifacts && !deliveryReview && (!value.info.operation || ['completed','withdrawn'].includes(value.info.operation.state)) &&
            <button onClick={() => void apply({op:'prepareDelivery',childId:value.info.workerSessionId,title:value.info.title,
              requestId:crypto.randomUUID()})}>{uiText("预览交付和回收范围", "Preview delivery and cleanup")}</button>}
          {deliveryReview && deliveryReview.childId === value.info.workerSessionId && <section>
            <strong>{uiText("交付「", "Deliver 「")}{deliveryReview.title}{uiText("」给当前父任务", "」 to the current parent task")}</strong>
            <p>{uiText("交付", "Deliver")} {deliveryReview.files.counts.deliver} {uiText("项 · 保留", " items · Keep ")} {deliveryReview.files.counts.retain} {uiText("项 · 清理", " items · Clean ")} {deliveryReview.files.counts.purge} {uiText("项 · 历史", " items · History ")} {deliveryReview.files.counts.legacy} {uiText("项", " items")}</p>
            {deliveryReview.files.deliverables.map(f => <ArtifactButton key={f.artifactId+'/'+f.version} id={id}
              pin={{id:f.artifactId,version:f.version,hash:f.contentHash ?? undefined,referenceId:f.referenceId ?? undefined}}>{f.title} · v{f.version}</ArtifactButton>)}
            <p className="warning">{uiText("确认后主机将按当前快照交付代码和文件，并按任务策略回收子任务及清理未保留的内容。此操作不代表集成测试通过。", "The host will deliver code and files from the current snapshot and clean up the subtask and unretained content according to policy. Integration tests are separate.")}</p>
            <small>{uiText("确认有效期至", "Confirmation expires ")} {new Date(deliveryReview.expiresAt).toLocaleString()}</small>
            <label>{uiText("输入子任务完整名称以确认", "Enter the full subtask name to confirm")}<input value={title} autoComplete="off" onChange={e => rename(e.target.value)}/></label>
            {title === deliveryReview.title && change(uiText('确认交付并按主机策略回收「', "Deliver and reclaim under host policy 「") + title + '」',{op:'acceptDelivery',
              childId:deliveryReview.childId,title,requestId:deliveryReview.requestId,confirmed:true})}
          </section>}
        </>}
        {value.kind === 'children' && <>
          {!value.page.workerSessions.length && <p>{uiText("暂无直属子任务。", "No direct subtasks.")}</p>}
          {value.page.workerSessions.map(child => <section key={child.id}>
            <strong>{child.title}</strong><span>{label(child.lifecycleState)}</span><small>{child.id}</small>
            <button onClick={() => load({op:'delivery',childId:child.id})}>{uiText("查看交付与验收", "Review delivery and acceptance")}</button>
          </section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
        {value.kind === 'acceptance' && <>
          <strong>{value.info.parentTaskTitle} · {label(value.info.state)}</strong>
          <span>{value.info.canPromote ? uiText('主机允许提升', "Promotion allowed") : uiText('暂不能提升', "Promotion unavailable")} · {value.info.approvalSource === 'manual_user' ? uiText('用户手动验收', "Accepted by user") :
            value.info.approvalSource === 'agent_verified' ? uiText('自动验证', "Automated verification") : uiText('尚无有效验收', "No valid acceptance yet")}</span>
          {value.info.reason && <small>{value.info.reason}</small>}
          {value.info.currentHeadOid && <small>{uiText("当前提交", "Current commit")} {value.info.currentHeadOid}</small>}
          {value.info.testedHeadOid && <small>{uiText("已测试提交", "Tested commit")} {value.info.testedHeadOid}</small>}
          {value.info.acceptedHeadOid && <small>{uiText("手动验收提交", "Manually accepted commit")} {value.info.acceptedHeadOid}</small>}
          {value.info.receiptId && <small>{uiText("回执", "Receipt")} {value.info.receiptId}</small>}
          {value.info.hasUnintegratedChildren && <p className="warning">{uiText("还有子任务未集成，完成集成后再刷新。", "Some subtasks still need integration. Refresh after integration.")}</p>}
          {!approval && value.info.state !== 'not_applicable' && !value.info.hasUnintegratedChildren &&
            value.info.hierarchyRevision != null && value.info.bindingRevision != null && <div className="session-tools">
              {change(uiText('捕获当前集成快照', "Capture integration snapshot"), { op:'snapshot', hierarchyRevision:value.info.hierarchyRevision,
                bindingRevision:value.info.bindingRevision, requestId:crypto.randomUUID(), confirmed:true })}
              {value.info.manualAcceptance && !value.info.canPromote &&
                <button onClick={() => void apply({ op:'prepareApproval', hierarchyRevision:value.info.hierarchyRevision!,
                  bindingRevision:value.info.bindingRevision!, requestId:crypto.randomUUID() })}>{uiText("预览手动验收", "Preview manual acceptance")}</button>}
            </div>}
          {approval && <section>
            <strong>{uiText("手动验收「", "Accept manually 「")}{approval.parentTaskTitle}」</strong>
            <span>{uiText("提交", "Commit")} {approval.parentHeadOid}</span><small>{uiText("快照", "Snapshot")} {approval.snapshotId}</small>
            <p className="warning">{uiText("自动验证", "Automated verification")}{approval.automatedVerification === 'failed' ? uiText('失败', "Failed") :
              approval.automatedVerification === 'passed' ? uiText('通过', "Passed") : uiText('结果未知', "Unknown result")}{uiText("。手动验收将允许该版本继续交付，不会改变测试结果。", ". Manual acceptance permits delivery of this version and preserves the test result.")}</p>
            <label><input type="checkbox" checked={acknowledged} onChange={e => acknowledge(e.target.checked)}/>
              {uiText("我已核对当前提交及验证结果，接受该版本", "I reviewed the current commit and verification results and accept this version")}</label>
            {acknowledged && change(uiText('手动验收 ', "Manual acceptance ") + approval.parentHeadOid,{ op:'approve', intentId:approval.intentId,
              head:approval.parentHeadOid, snapshotId:approval.snapshotId, acknowledgedAutomatedFailure:approval.automatedVerification === 'failed',
              requestId:crypto.randomUUID(), confirmed:true })}
          </section>}
        </>}
        {value.kind==='reclamation' && query.op==='reclamation' && <>
          <button onClick={()=>load({op:'deliveries'})}>{uiText("返回交付列表", "Back to deliveries")}</button>
          {!value.page.items.length && <p>{uiText("没有子任务回收记录。", "No subtask reclamations.")}</p>}
          {value.page.items.map(c=>{
            const args = {op:'resolveRequest',cursor:query.cursor,childId:c.workerSessionId,title:c.title,confirmed:true} as const
            return <section key={c.workerSessionId}><strong>{c.title}</strong>
              <small>{reclamationStates.get(c.disposition) ?? label(c.disposition)}{c.phase && ' · '+label(c.phase)}</small>
              {c.operationId && <small>{uiText("回收作业", "Reclamation job")} {c.operationId}</small>}
              {c.gitJobId && <small>{uiText("集成作业", "Integration job")} {c.gitJobId}</small>}
              {c.completedAt && <small>{c.completedAt}</small>}
              {c.createId && c.createUpdatedAt && c.disposition==='not_started' && change(uiText('重试创建「', "Retry creating 「")+c.title+'」',{
                ...args,action:'retry_creation',dispatchId:c.createId,updatedAt:c.createUpdatedAt})}
              {c.amendmentId && c.amendmentUpdatedAt && <>
                <p className="plain">{c.amendmentPreview}</p>
                {change(uiText('取消「', "Cancel 「")+c.title+uiText('」未发送的追加指令', "」 unsent instructions"),{...args,action:'cancel_amendment',dispatchId:c.amendmentId,updatedAt:c.amendmentUpdatedAt})}</>}
              {c.requestId && c.disposition==='request_only' && change(uiText('继续处理「', "Resume 「")+c.title+uiText('」原回收请求', "」 original reclamation"),{
                ...args,action:'reconcile_history',dispatchId:c.requestId})}
              {c.disposition==='no_reclamation_request' && c.logicalSessionId && change(uiText('按主机策略回收「', "Reclaim under host policy 「")+c.title+uiText('」，将清理未保留的子任务内容', "」 and remove unretained subtask content"),{
                ...args,action:'request_reclamation'})}
              {c.logicalSessionId && <button onClick={()=>load({op:'delivery',childId:c.workerSessionId})}>{uiText("查看交付与回收状态", "View delivery and reclamation")}</button>}
            </section>
          })}
          <div className="session-tools">{query.cursor && <button onClick={()=>load({op:'reclamation'})}>{uiText("第一页", "First page")}</button>}
            {value.page.nextCursor && <button onClick={()=>load({op:'reclamation',cursor:value.page.nextCursor!})}>{uiText("下一页", "Next page")}</button>}</div>
        </>}
        {value.kind === 'deliveries' && <>
          <button onClick={()=>load({op:'reclamation'})}>{uiText("待处理请求与回收历史", "Pending requests and reclamation history")}</button>
          {!value.page.items.length && <p>{uiText("暂无子任务交付。", "No subtask deliveries.")}</p>}
          {value.page.items.map(d => <section key={d.operationId}><strong>{d.title}</strong>
            <span>{label(d.state)} · {label(d.phase)}</span>
            {d.errorMessage && <small className="warning">{d.errorMessage}</small>}
            <small>{uiText("操作编号", "Operation ID")} {d.operationId}</small>
            {d.deliveredGit && <small>{uiText("已交付提交", "Delivered commit")} {d.deliveredGit.headOid}</small>}
            {d.gitJobId && <small>{uiText("集成作业", "Integration job")} {d.gitJobId}</small>}
            {d.artifacts.map(f => <ArtifactButton key={f.artifactId + '/' + f.version} id={id} pin={{ id:f.artifactId, version:f.version, hash:f.contentHash ?? undefined, referenceId:f.referenceId ?? undefined }}>
              {f.title} · v{f.version}</ArtifactButton>)}
            <button onClick={() => load({op:'delivery',childId:d.workerSessionId})}>{uiText("查看子任务最新状态", "Latest subtask status")}</button>
          </section>)}
          <Paging result={value} load={load} query={query}/>
        </>}
      </fieldset>}
      {message && <p role="status">{message}</p>}
      {confirmation ? <footer><span>{confirmation.label}？</span><button disabled={busy} onClick={() => ask(undefined)}>{uiText("取消", "Cancel")}</button>
        <button disabled={busy} className="primary" onClick={() => void apply(confirmation.action)}>{uiText("确认", "Confirm")}</button></footer> :
        <footer><button disabled={busy} onClick={reload}>{uiText("刷新", "Refresh")}</button><button disabled={busy} onClick={close}>{uiText("完成", "Done")}</button></footer>}
    </div>
  </Modal>
}

function Paging({ result, query, load }: { result: Extract<SessionResult, {kind:'queue'|'deliveries'|'children'}>; query: SessionOperation; load: (input: SessionOperation) => void }) {
  const queue = result.kind === 'queue'
  const next = queue ? result.page.next : result.page.nextCursor
  return <div className="session-tools">
    {(query.op === 'queue' && query.after || (query.op === 'deliveries' || query.op === 'children') && query.cursor) &&
      <button onClick={() => load({ op:result.kind })}>{uiText("回到第一页", "First page")}</button>}
    {next && <button onClick={() => load(queue ? { op:'queue', after:next } : { op:result.kind, cursor:next })}>{uiText("下一页", "Next page")}</button>}
  </div>
}

export function ForkButton({ id, itemId }: { id: string; itemId: string }) {
  const [open, show] = useState(false)
  return <><IconButton label={uiText("从这条回复分叉", "Fork from this reply")} onClick={() => show(true)}><GitFork size={13}/></IconButton>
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
      update(uiText('已创建分叉，可以在工作台打开。', "Fork created. Open it in the workspace."))
      finish(true)
    } catch (e) { update(explain(e)) } finally { wait(false) }
  }
  return <Modal label={uiText("从这条回复分叉", "Fork from this reply")} close={close}><div className="operation-panel">
    {!preview ? <Status error={error} retry={() => refresh(v => v+1)}/> : <>
      <strong>{preview.sourceSessionTitle} · {preview.providerName}</strong>
      <p>{preview.sourceExcerpt}</p>
      <label>{uiText("新会话名称", "New session name")}<input disabled={busy || done} maxLength={512} value={title ?? preview.suggestedTitle} onChange={e => set(e.target.value)}/></label>
      {state && <span role="status">{state}</span>}
      <footer><button disabled={busy} onClick={close}>{done ? uiText('完成', "Done") : uiText('取消', "Cancel")}</button>
        {!done && <button className="primary" disabled={busy || !(title ?? preview.suggestedTitle).trim()} onClick={submit}>{uiText("创建分叉", "Create fork")}</button>}</footer>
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
    <label>{uiText("任务标题", "Task title")}<input maxLength={512} value={name} onChange={e=>rename(e.target.value)}/></label>
    {!!target.agents?.length && <label>{uiText("主角色", "Primary role")}<select value={role} onChange={e=>select(e.target.value)}>
      {!target.agents.some(a=>a.id===mainAgentId) && <option value={mainAgentId ?? ''}>{uiText("保留当前角色", "Keep current role")}</option>}
      {target.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
    </select></label>}
    {next && (next!==title || role!==(mainAgentId ?? '')) && change(uiText('保存任务「', "Save task 「")+next+'」'+
      (selected ? ' · '+selected.name : '')+(next!==title ? uiText('，停用自动命名', ", disable automatic naming") : ''),{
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
    <strong>{current.providerId} {uiText("· 当前会话", "· Current session")}</strong>
    <span>{uiText("从下一轮生效。正在执行的操作和待处理的审批保持原样。", "Applies next turn. Running actions and pending approvals stay unchanged.")}</span>
    <span>{uiText("文件访问权限", "File access")}</span>
    <SandboxOptions value={sandbox ?? undefined} change={value=>{
      if (!value) return
      select(value)
      if (!custom || !approvalPolicy) choose(permission(value).approvalPolicy)
    }}/>
    {custom ? <>
      <span>{uiText("操作审批", "Action approval")}</span>
      <div className="segmented" role="group" aria-label={uiText("操作审批", "Action approval")}>
        {(Object.keys(policies) as (keyof typeof policies)[]).map(key=>
          <button key={key} type="button" aria-pressed={key===approvalPolicy} onClick={()=>choose(key)}>{policies[key]}</button>)}
      </div>
    </> : <span>{uiText("此设备仅能选择预设。审批方式为", "Only presets are available on this device. Approval mode ")}{approvalPolicy ? policies[approvalPolicy] : uiText('引擎默认', "Engine default")}。</span>}
    {sandbox==='danger-full-access' && <p className="warning" role="alert">{uiText("允许访问工作区之外的文件。", "Allow access outside the workspace.")}</p>}
    {approvalPolicy==='never' && <p className="warning" role="alert">{uiText("执行操作时不会请求审批。", "Actions will run without asking for approval.")}</p>}
    <footer><button type="button" disabled={!changed || !sandbox || !approvalPolicy}
      onClick={()=>sandbox && approvalPolicy && confirm(uiText('将此会话设为', "Set this session to ")+sandboxes[sandbox]+uiText('，审批方式为', ", approval mode ")+policies[approvalPolicy],
        {op:'setPermissions',before:current,sandbox,approvalPolicy,confirmed:true})}>{uiText("保存权限", "Save permissions")}</button></footer>
  </>
}

export function WorkspaceRecovery({state,confirm}:{
  state:Extract<SessionResult,{kind:'workspaceRecovery'}>['state']
  confirm:(label:string,action:SessionOperation)=>void
}) {
  if (!state.orphaned) return <p>{uiText("当前工作区可用，无需恢复。", "Workspace available. No recovery needed.")}</p>
  const {token,sessionId,logicalSessionId,routingVersion,schemaVersion}=state
  function recover(label:string,choice:Extract<SessionOperation,{op:'recoverWorkspace'}>['choice']) {
    if (token) confirm(label,{op:'recoverWorkspace',choice,confirmed:true,
      before:{token,sessionId,logicalSessionId,routingVersion,schemaVersion}})
  }
  return <>
    <strong>{uiText("原工作区不可用，会话记录已保留", "Original workspace unavailable. History preserved.")}</strong>
    {state.originalBranchName && <span>{uiText("原分支 ·", "Original branch ·")} {state.originalBranchName}</span>}
    {state.originalPath && <span className="clip" title={state.originalPath}>{state.originalPath}</span>}
    {!token && <p>{uiText("主机没有可用的恢复操作，请先检查原目录和当前引擎权限。", "No recovery option available. Check the original folder and engine permissions.")}</p>}
    {token && <p>{uiText("只更改当前会话。已启动的终端和命令仍留在原工作区。", "Only this session will switch. Existing terminals and commands stay in the original workspace.")}</p>}
    {state.canRebuild && <button onClick={()=>recover(uiText('重新创建原工作区', "Recreate original workspace"),{action:'rebuild'})}>{uiText("重建工作区", "Rebuild workspace")}</button>}
    {state.worktrees.map(tree=><section key={tree.worktreeId}>
      <strong>{tree.branchName || uiText('未关联分支', "No branch")}{tree.isMain && uiText(' · 主工作树', " · Main worktree")}</strong>
      <span className="clip" title={tree.path}>{tree.path}</span>
      <button onClick={()=>recover(uiText('将当前会话切换到「', "Switch this session to 「")+(tree.branchName || uiText('未关联分支', "No branch"))+'」 '+tree.path,
        {action:'switch',targetWorktreeId:tree.worktreeId})}>{uiText("切换到此工作树", "Switch to this worktree")}</button>
    </section>)}
  </>
}
