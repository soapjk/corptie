import { uiText } from '../../../bridge/locale'
import {useEffect,useRef,useState} from 'react'
import type {RootAction,RootState} from '../../../bridge/dataRoot'
import {explain} from '../../ui/common'

const phases:Record<RootState['phase'],string>={
  idle:uiText('正在使用', "In use"),preflight:uiText('检查工作负载、磁盘和目录', "Checking workload, disk and folders"),quiescing:uiText('暂停写入', "Pausing writes"),checkpointing:uiText('建立数据库检查点', "Creating database checkpoint"),
  copying:uiText('复制数据', "Copy data"),verifying:uiText('校验数据', "Verifying data"),switching:uiText('保存启动配置', "Saving startup settings"),restartRequired:uiText('校验完成，等待重启', "Verified, restart pending"),
  reconnecting:uiText('重连本机服务', "Reconnecting to local service"),completed:uiText('迁移完成', "Migration complete"),failed:uiText('迁移中止', "Migration stopped")
}
const errors:Record<string,string>={
  DATA_ROOT_MIGRATION_BUSY:uiText('请先断开正在访问本机的设备，等待任务、同步、集成和后台写入完成。', "Disconnect devices accessing this PC and wait for running tasks, syncs, integrations and background writes to finish."),
  DATA_ROOT_TARGET_NOT_EMPTY:uiText('目标下已有 CorptieData\\Data，原内容保留。请改选其他目录。', "CorptieData\\Data already exists. Data preserved. Choose another folder."),
  DATA_ROOT_ACCESS_DENIED:uiText('请选择有写入权限的本机固定 NTFS 磁盘，避开链接和重定向目录。', "Choose a writable fixed local NTFS drive without links or redirects."),
  DATA_ROOT_ATTACHED_PATHS:uiText('仍有工作树或已安装包引用原目录，暂时无法安全迁移。', "Worktrees or installed packages still reference the old folder. Migration is blocked."),
  DATA_ROOT_NESTED:uiText('新旧目录不能相同或相互包含。', "Folders must be different and cannot contain one another."),
  DATA_ROOT_INSUFFICIENT_SPACE:uiText('目标磁盘空间不足，请释放空间或选择其他磁盘。', "Insufficient space. Free space or choose another drive."),
  DATA_ROOT_MIGRATION_INTERRUPTED:uiText('上次切换前迁移中断，仍使用原目录。', "Migration was interrupted before switching. Still using the original folder."),
  DATA_ROOT_MIGRATION_IN_PROGRESS:uiText('请核对当前迁移进度，等待完成或重启。', "Check migration progress and wait for completion or restart."),
  DATA_ROOT_CHECK_RECEIPT:uiText('迁移结果尚未确认，请先刷新状态，避免重复迁移。', "Migration unconfirmed. Refresh before retrying."),
  DATA_ROOT_RESUME_FAILED:uiText('原目录已保留，请重启以恢复服务。', "Original folder preserved. Restart to restore service.")
}

export function DataRoot({active}:{active:boolean}) {
  const [state,show]=useState<RootState>()
  const [error,fail]=useState('')
  const [busy,setBusy]=useState(false)
  const sequence=useRef(0)
  const locked=useRef(false)
  async function read() {
    const id=++sequence.current
    try {
      const result=await window.desktop.dataRoot({op:'status'})
      if(id===sequence.current)show(result)
    }catch(e){if(id===sequence.current)fail(explain(e))}
  }
  useEffect(()=>{
    if(active)void read()
    return ()=>{sequence.current++}
  },[active])
  useEffect(()=>{
    if(!active || !(busy || state?.moving))return
    const timer=setInterval(()=>void read(),1500)
    return ()=>clearInterval(timer)
  },[active,busy,state?.moving])
  async function run(input:RootAction) {
    if(locked.current)return
    locked.current=true
    fail('');setBusy(true)
    try {
      const next=await window.desktop.dataRoot(input)
      sequence.current++
      show(next)
    } catch(e) {
      const code=e instanceof Error ? e.message.match(/DATA_ROOT_[A-Z_]+/)?.[0] : undefined
      fail(code && errors[code] || explain(e))
      await read()
    } finally {locked.current=false;setBusy(false)}
  }
  const restart=state?.restartRequired && state.operationId
  const unavailable=busy || state?.moving
  const describe=(value:string)=><span className="clip" title={value}>{value}</span>
  return <>
    <h3 className="subheading">{uiText("本机数据目录", "Local data folder")}</h3>
    <div className="group">
      <section><div><strong role="status">{state ? phases[state.phase] : uiText('读取本机目录', "Read local folder")}</strong>
        {state && describe(state.source)}</div>
        {restart ? <button disabled={unavailable} onClick={()=>void run({op:'restart',operationId:restart})}>{uiText("重新启动", "Restart")}</button>
          : <button disabled={unavailable || !state} onClick={()=>void run({op:'choose'})}>{uiText("迁移目录…", "Move data…")}</button>}
      </section>
      {state?.target && (state.moving || restart) && <section><div>{uiText("目标目录", "Destination")}{describe(state.target)}</div></section>}
    </div>
    {error || state?.error ? <p className="warning" role="alert">{error || errors[state!.error!] || uiText('请检查目录权限和本机状态。', "Check folder permissions and local status.")}
      <button disabled={busy} onClick={()=>{fail('');void read()}}>{uiText("刷新状态", "Refresh Status")}</button></p> :
      <p className="caption">{state?.moving?uiText('正在迁移，请保持应用运行。', "Moving data. Keep the app open."):
        restart?uiText('保存所有窗口的草稿后重启。原目录保留。', "Save drafts in all windows before restarting. Original folder preserved."):uiText('选择上级目录后，将在其中创建受保护的 CorptieData 目录。迁移前需关闭共享并等待任务结束。', "A protected CorptieData folder will be created in the selected parent. Stop sharing and wait for tasks to finish first.")}</p>}
  </>
}
