import { uiText } from '../../../bridge/locale'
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
    <Popover.Trigger className="icon" aria-label={uiText("侧栏选项", "Sidebar options")} title={uiText("视图、排序和归档", "View, sort and archive")}><Ellipsis size={16}/></Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" align="end" sideOffset={6}>
      <Popover.Popup className="toolbar-popup" aria-label={uiText("侧栏选项", "Sidebar options")}>
        <div className="segmented" role="group" aria-label={uiText("视图", "View")}>
          {([['groups',uiText('分组', "Groups")],['list',uiText('列表', "List")],['cards',uiText('卡片 · 实验', "Cards · Experimental")]] as const).map(([id,name]) =>
            <button key={id} aria-pressed={mode === id} onClick={() => run(() => view(id))}>{name}</button>)}
        </div>
        <div className="segmented" role="group" aria-label={uiText("排序方式", "Sort by")}>
          {([['standard',uiText('默认顺序', "Default order")],['updated',uiText('最近更新', "Recently updated")],['name',uiText('名称', "Name")]] as const).map(([id,name]) =>
            <button key={id} aria-pressed={order === id} onClick={() => run(() => sort(id))}>{name}</button>)}
        </div>
        {collaboration && <button onClick={()=>run(collaboration)}><MessagesSquare size={15}/>{uiText("协作中心", "Collaboration")}</button>}
        {manage && <button onClick={() => run(manage)}><FolderCog size={15}/>{uiText("项目管理", "Manage projects")}</button>}
        <button onClick={() => run(toggleArchive)}><Archive size={15}/>{archive ? uiText('返回活动会话', "Back to Active Sessions") : uiText('查看归档会话', "View Archived Sessions")}</button>
        <button onClick={() => run(refresh)}><RefreshCw size={15}/>{uiText("刷新列表", "Refresh list")}</button>
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
}
