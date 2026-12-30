import { uiText } from '../../../bridge/locale'
import { comparisonNames, comparisonTool } from '../settings/Reading'
import { useState } from 'react'
import { Files } from 'lucide-react'
import type { Message } from '../../../bridge/api'
import type { Insert } from './MessageRow'
import { explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { useOperationResult } from '../../app/Notifications'

export function EditUndelivered({ id, row, insert, withdraw, deleteUnreceived }: {
  id:string; row:Message; insert:Insert; withdraw?:boolean; deleteUnreceived?:boolean
}) {
  const [confirm, ask] = useState<'delete' | 'withdraw'>()
  const [status, set] = useState('')
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  async function submit() {
    if (busy || status) return
    lock(true); fail('')
    try {
      const result = await window.desktop.messageAction(id, row.withdrawn ? {op:'restore',itemId:row.id}
        : {op:confirm!,itemId:row.id,confirmed:true})
      if (result.kind === 'draft') {
        const files = result.images.map(({dataBase64,mime}, index) => {
          const bytes = Uint8Array.from(atob(dataBase64), c => c.charCodeAt(0))
          return new File([bytes], uiText('图片-', "Image-") + (index+1) + '.' + mime.split('/')[1], {type:mime})
        })
        insert(result.text, false, files)
      } else set(result.kind === 'withdrawn' ? uiText('已撤回', "Withdrawn") : uiText('已删除', "Deleted"))
    } catch (e) {
      if (String(e).includes('COMMAND_OUTCOME_UNCERTAIN')) set(explain(e))
      else fail(explain(e))
    } finally { lock(false); ask(undefined) }
  }
  return <div className="queue-action">
    {status ? <span role="status">{status}</span> : row.withdrawn ?
      <button disabled={busy} onClick={submit}>{busy ? uiText('正在读取…', "Reading…") : uiText('重新编辑', "Edit again")}</button> : <>
        {withdraw && row.withdrawalAvailable && <button disabled={busy} onClick={() => ask('withdraw')}>{uiText("撤回", "Withdraw")}</button>}
        {deleteUnreceived && row.deletionAvailable && <button disabled={busy} onClick={() => ask('delete')}>{uiText("删除未送达消息", "Delete undelivered message")}</button>}
      </>}
    {error && <small role="alert">{error}</small>}
    {confirm && !row.withdrawn && <Modal label={confirm === 'withdraw' ? uiText('撤回消息', "Withdraw message") : uiText('删除未送达消息', "Delete undelivered message")}
      close={() => { if (!busy) ask(undefined) }}><div className="operation-panel">
      <p>{confirm === 'withdraw' ? uiText('撤回后将停止投递，你可以重新编辑这条消息。', "Withdrawing stops delivery. You can edit this message again.") : uiText('将删除消息内容及其附件引用，无法恢复。', "The message and its attachment references will be permanently deleted.")}</p>
      <p className="plain">{row.text.slice(0,240)}</p>
      <footer><button disabled={busy} onClick={() => ask(undefined)}>{uiText("取消", "Cancel")}</button>
        <button disabled={busy} onClick={submit}>{confirm === 'withdraw' ? uiText('确认撤回', "Confirm withdrawal") : uiText('确认删除', "Confirm deletion")}</button></footer>
    </div></Modal>}
  </div>
}

type Turn = { id:string; itemId:string; route:number; turnId:string }
export function ReviewTurn(props:Turn) {
  const [open, show] = useState(false)
  return <><IconButton label={uiText("审阅本轮变更", "Review turn changes")} onClick={() => show(true)}><Files size={13}/></IconButton>
    {open && <Review key={props.route} {...props} close={() => show(false)}/>}</>
}
function Review({ id, itemId, route, turnId, close }:Turn & {close:()=>void}) {
  const { value, error } = useLoad(async () => {
    const result = await window.desktop.messageAction(id,{op:'preview',itemId,route,turnId})
    if (result.kind !== 'preview') throw Error('TARGET_CHANGED')
    return result.result
  }, JSON.stringify([id, itemId, route, turnId]))
  const [tool]=useState(comparisonTool)
  const [comparing,setComparing]=useState<number>()
  const [info,report]=useState('')
  const [confirm, ask] = useState(false)
  const [busy, lock] = useState(false)
  const [done, finish] = useState('')
  const [failed, fail] = useState('')
  useOperationResult(done || failed, busy ? 'busy' : done ? 'success' : failed ? 'error' : undefined)
  async function compare(fileIndex:number) {
    if(!value?.comparisonAvailable || busy || done || failed || confirm || value.historical || value.truncated)return
    lock(true);setComparing(fileIndex);report('')
    try {
      const result=await window.desktop.messageAction(id,{op:'compare-reviewed',itemId,route,turnId,
        confirmed:true,tool,fileIndex,changeRevision:value.changeRevision})
      if(result.kind!=='compared')throw Error('COMMAND_OUTCOME_UNCERTAIN')
      report(uiText('已发送到 ', "Sent to ")+comparisonNames[tool]+' · '+value.paths[fileIndex])
    } catch(e) {report(explain(e))}
    finally {lock(false);setComparing(undefined)}
  }
  async function undo() {
    if (!value || !confirm || busy || done || failed) return
    lock(true)
    try {
      const result = await window.desktop.messageAction(id,{op:'undo-reviewed',itemId,route,turnId,confirmed:true,
        changeRevision:value.changeRevision})
      if (result.kind !== 'undone') throw Error('COMMAND_OUTCOME_UNCERTAIN')
      finish(uiText('本轮变更已撤销', "Turn changes reverted"))
    } catch (e) { fail(explain(e)) }
    finally { lock(false) }
  }
  return <Modal label={uiText("本轮变更", "Turn changes")} close={() => { if (!busy) close() }}><div className="operation-panel">
    {!value ? <Status error={error}/> : <>
      <p>{value.paths.length} {uiText("个文件", " files")}{value.historical && uiText(' · 历史工作区，只读', " · Historical workspace, read only")}{value.truncated && uiText(' · 内容已截断，无法撤销', " · Truncated content, undo unavailable")}</p>
      {!value.undoAvailable && !value.truncated && !value.historical && <p>{uiText("只读审阅。仅当前工作区最新完成的回合在文件状态可核对时支持撤销。", "Read-only review. Undo is available only for the latest completed turn in the current workspace when file state is verifiable.")}</p>}
      {value.comparisonAvailable && <small>{uiText("可以用", "Use ")} {comparisonNames[tool]} {uiText("比较单个文件。外部工具打开的是变更前后的副本。", " to compare individual files. The external tool opens before and after copies.")}</small>}
      <ul>{value.paths.map((path,index) => <li key={path}>{path}
        {value.comparisonAvailable && !value.truncated && !value.historical && !confirm && !done && !failed &&
          <button type="button" aria-label={uiText('用 ', "Use ")+comparisonNames[tool]+uiText(' 比较 ', " to compare ")+path} disabled={busy}
            onClick={()=>void compare(index)}>{comparing===index?uiText('打开中…', "Opening…"):uiText('外部比较', "External comparison")}</button>}
      </li>)}</ul>
      {info && <p role="status">{info}</p>}
      <pre className="plain" tabIndex={0}>{value.diff || uiText('没有可撤销的补丁', "No reversible patch")}</pre>
      {failed && <p role="alert">{failed}</p>}
      {done && <p role="status">{done}</p>}
      {confirm && !failed && !done && <p>{uiText("将在当前工作树反向应用上面全部变更。请先确认没有要保留的修改。", "All changes above will be reversed in the current worktree. Check for edits you want to keep first.")}</p>}
      <footer><button disabled={busy} onClick={close}>{done ? uiText('完成', "Done") : uiText('关闭', "Close")}</button>
        {!done && !failed && value.undoAvailable && !value.historical && !value.truncated && value.diff.trim() &&
          <button disabled={busy} onClick={confirm ? undo : () => ask(true)}>{busy && confirm ? uiText('撤销中…', "Reverting…") : confirm ? uiText('确认撤销全部变更', "Confirm reverting all changes") : uiText('撤销本轮变更…', "Revert turn changes…")}</button>}
      </footer>
    </>}
  </div></Modal>
}
