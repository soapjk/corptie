import {useEffect,useRef,useState} from 'react'
import type {RootAction,RootState} from '../../../bridge/dataRoot'
import {explain} from '../../ui/common'

const phases:Record<RootState['phase'],string>={
  idle:'正在使用',preflight:'检查工作负载、磁盘和目录',quiescing:'暂停写入',checkpointing:'建立数据库检查点',
  copying:'复制数据',verifying:'校验数据',switching:'保存启动配置',restartRequired:'校验完成，等待重启',
  reconnecting:'重连本机服务',completed:'迁移完成',failed:'迁移中止'
}
const errors:Record<string,string>={
  DATA_ROOT_MIGRATION_BUSY:'请先停止对外共享，等待运行中的任务、同步、集成和后台写入全部结束。',
  DATA_ROOT_TARGET_NOT_EMPTY:'目标下已有 CorptieData\\Data，原内容保留。请改选其他目录。',
  DATA_ROOT_ACCESS_DENIED:'请选择有写入权限的本机固定 NTFS 磁盘，避开链接和重定向目录。',
  DATA_ROOT_ATTACHED_PATHS:'仍有工作树或已安装包引用原目录，暂时无法安全迁移。',
  DATA_ROOT_NESTED:'新旧目录不能相同或相互包含。',
  DATA_ROOT_INSUFFICIENT_SPACE:'目标磁盘空间不足，请释放空间或选择其他磁盘。',
  DATA_ROOT_MIGRATION_INTERRUPTED:'上次切换前迁移中断，仍使用原目录。',
  DATA_ROOT_MIGRATION_IN_PROGRESS:'请核对当前迁移进度，等待完成或重启。',
  DATA_ROOT_CHECK_RECEIPT:'迁移结果尚未确认，请先刷新状态，避免重复迁移。',
  DATA_ROOT_RESUME_FAILED:'原目录已保留，请重启以恢复服务。'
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
    <h3 className="subheading">本机数据目录</h3>
    <div className="group">
      <section><div><strong role="status">{state ? phases[state.phase] : '读取本机目录'}</strong>
        {state && describe(state.source)}</div>
        {restart ? <button disabled={unavailable} onClick={()=>void run({op:'restart',operationId:restart})}>重新启动</button>
          : <button disabled={unavailable || !state} onClick={()=>void run({op:'choose'})}>迁移目录…</button>}
      </section>
      {state?.target && (state.moving || restart) && <section><div>目标目录{describe(state.target)}</div></section>}
    </div>
    {error || state?.error ? <p className="warning" role="alert">{error || errors[state!.error!] || '请检查目录权限和本机状态。'}
      <button disabled={busy} onClick={()=>{fail('');void read()}}>刷新状态</button></p> :
      <p className="caption">{state?.moving?'正在迁移，请保持应用运行。':
        restart?'保存所有窗口的草稿后重启。原目录保留。':'选择上级目录后，将在其中创建受保护的 CorptieData 目录。迁移前需关闭共享并等待任务结束。'}</p>}
  </>
}
