import { uiText } from '../../../bridge/locale'
import { useRef, useState } from 'react'
import { Check, ShieldCheck, MessageSquareText } from 'lucide-react'
import type { Command, Message } from '../../../bridge/api'
import { validAnswers } from '../../../bridge/answers'
import { cn, explain } from '../../ui/common'

type Response = Extract<Command, { itemId: string }>
const states = new Map(Object.entries({ submitted: uiText('已提交', "Submitted"), completed: uiText('已完成', "Completed"), resolved: uiText('已处理', "Handled"),
  expired: uiText('已失效', "Expired"), cancelled: uiText('已取消', "Cancelled"), dispatching: uiText('提交中', "Submitting"), confirmed: uiText('已确认', "Confirmed"), rejected: uiText('已拒绝', "Denied"),
  unknown: uiText('结果待确认，请刷新会话后查看。', "Result unconfirmed. Refresh the session to check.") }))

function useSubmission(id: string) {
  const [state, update] = useState('')
  const [error, fail] = useState('')
  const busy = useRef(false)
  async function send(command: Response) {
    if (busy.current) return
    busy.current = true
    update('dispatching')
    fail('')
    try {
      await window.desktop.command(id, command)
      update(command.op === 'cancelQueued' || (command.op === 'answer' && command.action === 'cancel')
        ? 'cancelled' : 'submitted')
      return true
    } catch (error) {
      const uncertain = /UNCERTAIN|CONNECTION_FAILED|TARGET_CHANGED/.test(String(error))
      update(uncertain ? 'unknown' : '')
      busy.current = uncertain
      if (!uncertain) fail(explain(error))
      return false
    }
  }
  return { state, error, send }
}

export function CancelQueued({ id, row, enabled }: { id: string; row: Message; enabled: boolean }) {
  const { state, error, send } = useSubmission(id)
  return <div className="queue-action">
    <small>{states.get(state) ?? (row.userMessageStatus === 'paused' ? uiText('排队已暂停', "Queue paused")
      : row.queuePosition ? uiText('排队第 ', "Queue position ") + row.queuePosition + uiText(' 位', " ") : uiText('排队中', "Queued"))}</small>
    {enabled && row.queuedMessageOperationId && !state && <button
      onClick={() => void send({ op: 'cancelQueued', itemId: row.id })}>{uiText("取消排队", "Leave queue")}</button>}
    {error && <small role="alert">{error}</small>}
  </div>
}

export function Decision({ id, row, live, collaboration }: {
  row: Message; id: string; live: boolean; collaboration: boolean
}) {
  const { state, error, send } = useSubmission(id)
  const [chosen, choose] = useState<string>()
  const [values, change] = useState<Record<string, string[]>>({})
  const [other, edit] = useState<Record<string, string>>({})
  const input = row.question
  const channel = row.type === 'collaborationConfirmation' || row.presentationRole === 'collaboration_confirmation'
  const status = (channel && row.collaborationConfirmationStatus) || row.status
  const choice = row.options?.find(o => o.selected)?.id ?? chosen
  const disabled = !live || status !== 'pending' || !!choice || !!state || (channel && !collaboration)
  const answers = Object.fromEntries((input?.questions ?? []).map(q => {
    const text = Object.hasOwn(other, q.id) ? other[q.id].trim() : ''
    const options = Object.hasOwn(values, q.id) ? values[q.id] : []
    return [q.id, text ? [...options, text] : options]
  }))
  async function answer(action: 'submit' | 'cancel') {
    if (await send({ op: 'answer', itemId: row.id, action, answers: action === 'submit' ? answers : {} })) {
      edit({})
      change({})
    }
  }
  const result = status !== 'pending' ? states.get(status ?? '') ?? uiText('此操作已不可用', "Action no longer available") : states.get(state)
  return <article className="decision">
    <h3>{input ? <MessageSquareText size={16}/> : <ShieldCheck size={16}/>}
      {input ? uiText('需要你的回复', "Your reply is needed") : channel ? uiText('协作请求', "Collaboration request") : uiText('操作审批', "Action approval")}
      {result && <small role="status">{result}</small>}</h3>
    {row.text && !input?.questions.some(q => q.question === row.text) && <p className="plain">{row.text}</p>}
    {input ? <>
      {input.questions.map(q => {
        const multi = q.selectionMode === 'multiple'
        const selected = status !== 'pending' ? input.selectedOptions?.[q.id] ?? [] :
          Object.hasOwn(values, q.id) ? values[q.id] : []
        return <fieldset key={q.id} disabled={disabled}>
          <legend>{q.header && <strong>{q.header} · </strong>}{q.question}
            {multi && <small> {uiText("可多选", "Select multiple")}</small>}{q.required === false && <small> {uiText("选填", "Optional")}</small>}</legend>
          {q.options?.map(o => {
            const checked = selected.includes(o.label)
            return <button key={o.label} aria-pressed={checked} onClick={() => {
              change({ ...values, [q.id]: checked ? selected.filter(s => s !== o.label) : multi ? [...selected, o.label] : [o.label] })
              if (!multi) edit({ ...other, [q.id]: '' })
            }}>
              <span>{o.label}{o.description && <small>{o.description}</small>}</span>
              {checked && <Check size={14}/>}
            </button>
          })}
          {(!q.options || q.isOther) && status === 'pending' && !state &&
            <input aria-label={q.question} type={q.isSecret ? 'password' : 'text'} autoComplete="off"
              placeholder={q.options ? uiText('填写其他答案', "Other answer") : uiText('输入回答', "Enter your answer")} maxLength={4000}
              value={Object.hasOwn(other, q.id) ? other[q.id] : ''} onChange={e => {
                edit({ ...other, [q.id]: e.target.value })
                if (!multi && e.target.value) change({ ...values, [q.id]: [] })
              }}/>}
        </fieldset>
      })}
      {status === 'pending' && !state && <div className="choices">
        <button className="primary" disabled={disabled || !validAnswers(input, answers)} onClick={() => void answer('submit')}>{uiText("提交回答", "Submit answer")}</button>
        {input.canCancel && <button disabled={disabled} onClick={() => void answer('cancel')}>{uiText("取消回答", "Cancel answer")}</button>}
      </div>}
    </> : channel ? <div className="choices">
      {(['confirm','reject'] as const).map(decision => <button key={decision} disabled={disabled}
        onClick={() => void send({ op: 'collaboration', itemId: row.id, decision })}>{decision === 'confirm' ? uiText('确认协作', "Confirm collaboration") : uiText('拒绝', "Reject")}</button>)}
      {!collaboration && <small>{uiText("配对设备未开放协作确认", "Collaboration approval unavailable on paired device")}</small>}
    </div> : <div className="choices">{row.options?.map(option =>
      <button key={option.id} disabled={disabled} className={cn(choice === option.id && 'primary')}
        onClick={async () => {
          if (await send({ op: 'approval', itemId: row.id, optionId: option.id })) choose(option.id)
        }}>{option.label}{option.id === choice && <Check size={13}/>}</button>)}</div>}
    {error && <p role="alert" className="warning">{error}</p>}
  </article>
}
