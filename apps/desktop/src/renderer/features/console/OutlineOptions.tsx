import { useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Archive, Ellipsis, RefreshCw, FolderCog, MessagesSquare } from 'lucide-react'
import type { Mode, Order } from './outline'

export function OutlineOptions({ mode, order, archive, view, sort, toggleArchive, refresh, manage, collaboration }: {
  mode: Mode; order: Order; archive: boolean; view: (mode: Mode) => void; sort: (order: Order) => void
  toggleArchive: () => void; refresh: () => void; manage?:()=>void; collaboration?:()=>void
}) {
  const [open, show] = useState(false)
  const run = (action: () => void) => { show(false); action() }
  return <Popover.Root open={open} onOpenChange={show}>
    <Popover.Trigger className="icon" aria-label="侧栏选项" title="视图、排序和归档"><Ellipsis size={16}/></Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" align="end" sideOffset={6}>
      <Popover.Popup className="toolbar-popup" aria-label="侧栏选项">
        <div className="segmented" role="group" aria-label="视图">
          {([['groups','分组'],['list','列表'],['cards','卡片 · 实验']] as const).map(([id,name]) =>
            <button key={id} aria-pressed={mode === id} onClick={() => run(() => view(id))}>{name}</button>)}
        </div>
        <div className="segmented" role="group" aria-label="排序方式">
          {([['standard','默认顺序'],['updated','最近更新'],['name','名称']] as const).map(([id,name]) =>
            <button key={id} aria-pressed={order === id} onClick={() => run(() => sort(id))}>{name}</button>)}
        </div>
        {collaboration && <button onClick={()=>run(collaboration)}><MessagesSquare size={15}/>协作中心</button>}
        {manage && <button onClick={() => run(manage)}><FolderCog size={15}/>项目管理</button>}
        <button onClick={() => run(toggleArchive)}><Archive size={15}/>{archive ? '返回活动会话' : '查看归档会话'}</button>
        <button onClick={() => run(refresh)}><RefreshCw size={15}/>刷新列表</button>
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
}
