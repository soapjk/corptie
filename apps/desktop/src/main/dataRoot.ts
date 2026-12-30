import { win32 } from 'node:path'
import { z } from 'zod'
import { rootState,type RootAction,type RootState } from '../bridge/dataRoot'

const preview=z.object({token:z.uuid(),source:z.string().min(1),target:z.string().min(1),container:z.string().min(1)})
type Services={
  call:(input:object)=>Promise<unknown>
  pick:()=>Promise<string|undefined>
  prepare:(path:string)=>Promise<void>
  confirm:(message:string,detail:string,accept:string)=>Promise<boolean>
  current:()=>boolean
  restart:()=>void
}

export class RootMigration {
  private busy=false
  moving=false
  async perform(input:RootAction,service:Services):Promise<RootState> {
    const current=()=>{if(!service.current())throw Error('TARGET_CHANGED')}
    const status=async()=>rootState.parse(await service.call({action:'status'}))
    if(input.op==='status')return status()
    if(this.busy)throw Error('DATA_ROOT_MIGRATION_IN_PROGRESS')
    this.busy=true
    try {
      current()
      const state=await status()
      if(state.moving)throw Error('DATA_ROOT_MIGRATION_IN_PROGRESS')
      if(input.op==='restart') {
        if(!state.restartRequired || state.operationId!==input.operationId)throw Error('TARGET_CHANGED')
        if(await service.confirm('重新启动 Corptie？','请先保存所有窗口的草稿。重启后将重新核对数据目录和迁移记录。','重新启动')) {
          current()
          const latest=await status()
          current()
          if(!latest.restartRequired || latest.operationId!==input.operationId)throw Error('TARGET_CHANGED')
          service.restart()
        }
        return state
      }
      if(state.restartRequired)throw Error('DATA_ROOT_MIGRATION_IN_PROGRESS')
      const parent=await service.pick()
      if(!parent)return state
      current()
      const review=preview.parse(await service.call({action:'preview',path:parent}))
      const container=win32.join(parent,'CorptieData')
      if(!/^[a-z]:[\\/]/i.test(parent) || review.source!==state.source ||
        win32.relative(container,review.container) || win32.relative(win32.join(container,'Data'),review.target))
        throw Error('TARGET_CHANGED')
      current()
      if(!await service.confirm('迁移本机数据目录？',
        '当前目录\n'+state.source+'\n\n新目录\n'+review.target+
        '\n\n将暂停本机写入，复制并验证数据。原目录保留。请先保存草稿，完成后需要重启。','确认迁移'))return state
      current()
      this.moving=true
      await service.prepare(container)
      current()
      const receipt=rootState.parse(await service.call({action:'move',token:review.token,confirmed:true}))
      if(!receipt.operationId || receipt.target!==review.target || receipt.source!==state.source ||
        receipt.phase!=='restartRequired' || !receipt.restartRequired)throw Error('DATA_ROOT_CHECK_RECEIPT')
      return receipt
    } finally {this.moving=false;this.busy=false}
  }
}
