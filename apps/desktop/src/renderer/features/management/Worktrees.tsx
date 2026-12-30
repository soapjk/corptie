import { uiText } from '../../../bridge/locale'
import { RepositoryActions } from './RepositoryActions'
import { useState } from 'react'
import { Check, ChevronLeft, Folder, GitBranch, GitMerge, PanelLeft, RefreshCw } from 'lucide-react'
import type { Control, Host } from '../../../bridge/api'
import { syncRestriction, type Tree } from '../../../bridge/management'
import { cn, Field, IconButton, Status, useLoad } from '../../ui/common'
import { Confirm, PageHeading, label, type Operation } from './Panel'

function changes(tree: Tree) {
  return [tree.isMain && uiText('主工作树', "Main worktree"), !tree.isMain && tree.maintenance && uiText('维护工作树', "Maintenance worktree"),
    tree.managed && uiText('由任务管理', "Task-managed"), tree.availability !== 'available' && label(tree.availability),
    tree.dirty == null ? uiText('改动未知', "Unknown changes") : tree.dirty ? uiText('有未提交改动', "Uncommitted changes") : uiText('干净', "Clean"),
    tree.aheadOfMain != null && tree.aheadOfMain > 0 && uiText('领先 ', "Ahead ") + tree.aheadOfMain,
    tree.behindMain != null && tree.behindMain > 0 && uiText('落后 ', "Behind ") + tree.behindMain,
    tree.pendingIntegration && uiText('待集成', "Pending integration")].filter(Boolean).join(' · ')
}
export function Worktrees({ item, host, operation, refresh, version, selected, select }: {
  item: Control; host: Host; operation: Operation; refresh: () => void; version: number; selected: string; select: (id: string) => void
}) {
  const [target, choose] = useState<Tree>()
  const [query, search] = useState('')
  const [filter, change] = useState('all')
  const [hidden, hide] = useState(false)
  const [reading, read] = useState(false)
  const { value, error } = useLoad(() => window.desktop.inventory(host.scope, item.id), String(version))
  const main = value?.trees.find(t => t.isMain)?.branchName || uiText('主分支', "Main branch")
  const term = query.trim().toLocaleLowerCase()
  const rows = value?.trees.filter(tree => {
    if (!(tree.branchName || uiText('独立工作树', "Independent worktree")).toLocaleLowerCase().includes(term)) return false
    if (filter === 'changed') return tree.pendingIntegration || tree.dirty || tree.behindMain || tree.aheadOfMain
    if (filter === 'attention') return tree.availability !== 'available' || tree.dirty == null || tree.pendingIntegration
    if (filter === 'unavailable') return tree.availability !== 'available'
    return true
  }) ?? []
  const current = rows.find(row => row.id === selected) ?? rows[0]
  const reason = current && value && syncRestriction(current, value.writable)
  function sync(tree: Tree) {
    void operation.run(uiText('正在同步 ', "Syncing ") + tree.branchName, async () => {
      const result = await window.desktop.syncTree(host.scope, {
        repository: item.id, tree: tree.id, branch: tree.branchName!, head: tree.headOid!, confirmed: true
      })
      return tree.branchName + (result === 'current' ? uiText(' 已是最新', " Up to date") : uiText(' 同步完成', " Sync complete"))
    }, refresh)
  }
  if (!value) return <><PageHeading title={item.name}/><Status error={error} retry={refresh}/></>
  return <div className={cn('tree-browser', hidden && current && 'hide-branches', reading && current && 'reading')}>
    <section className="branches">
      <PageHeading title={item.name} icon={<Folder size={16}/>}/>
      <div className="tree-tools">
        <Field label={uiText("搜索分支", "Search branches")} value={query} onChange={search}/>
        <div className="segmented" role="group" aria-label={uiText("工作树状态", "Worktree status")}>
          {Object.entries({all:uiText('全部', "All"),attention:uiText('需关注', "Needs attention"),changed:uiText('有变动', "Changed"),unavailable:uiText('不可用', "Unavailable")}).map(([id,name]) =>
            <button key={id} aria-pressed={filter === id} onClick={() => change(id)}>{name}</button>)}
        </div>
      </div>
      <div className="tree-rows scroller">
        {!rows.length && <div className="empty"><p>{value.trees.length ? uiText('没有符合条件的分支', "No matching branches") : uiText('没有可用的工作树', "No available worktrees")}</p>
          {(term || filter !== 'all') && <button onClick={() => { search(''); change('all') }}>{uiText("清除筛选", "Clear filters")}</button>}</div>}
        {rows.map(tree => <button key={tree.id} aria-pressed={current?.id === tree.id} onClick={() => { select(tree.id); read(true) }}>
          <GitBranch size={16}/><span className="clip"><strong className="clip">{tree.branchName || uiText('独立工作树', "Independent worktree")}</strong>
            <small className="clip">{changes(tree)}</small></span>
        </button>)}
      </div>
    </section>
    {current && <section className="branch-detail">
      <PageHeading title={uiText("工作树", "Worktree")} icon={<>
        <IconButton className="branch-toggle" label={hidden ? uiText('显示分支列表', "Show branches") : uiText('隐藏分支列表', "Hide branches")} aria-expanded={!hidden}
          onClick={() => hide(!hidden)}><PanelLeft size={15}/></IconButton>
        <IconButton className="branch-back" label={uiText("返回工作树列表", "Back to worktrees")} onClick={() => read(false)}><ChevronLeft size={16}/></IconButton>
      </>}/>
      <div className="branch-body" key={current.id}>
        <h2>{current.branchName || uiText('独立工作树', "Independent worktree")}</h2>
        <p className="caption">{item.name} · {host.name}</p>
        <h3 className="subheading">{uiText("概览", "Overview")}</h3>
        <div className="group">
          <section><GitBranch size={16}/><div><strong>{changes(current)}</strong>
            {current.headOid && <code>{current.headOid}</code>}</div></section>
          <section>{uiText("主分支", "Main branch")}<span>{main}</span></section>
          {!current.isMain && <section>{uiText("同步分支", "Synchronize branches")}{reason ?
            <span>{reason === uiText('已是最新', "Up to date") && <Check size={12}/>} {reason}</span> :
            <button disabled={operation.busy} onClick={() => choose(current)}><RefreshCw size={13}/>{uiText("同步", "Sync")}</button>}</section>}
        </div>
        {!host.demo && host.controlWrite && value.writable && <RepositoryActions
          key={[host.scope,item.id,current.id,current.headOid].join('/')} scope={host.scope} repository={item.id}
          local={!!host.local && !!host.localDelivery} tree={current} inventory={value} refresh={refresh}/>}
        {value.latestJob && <p className="caption job"><GitMerge size={14}/>{uiText("最近一次集成 ·", "Latest integration ·")} {label(value.latestJob.status)}</p>}
        {!value.writable && <p className="caption">{uiText("当前主机未开放工作树同步。", "Worktree sync is unavailable on this host.")}</p>}
      </div>
    </section>}
    {target && <Confirm title={uiText("同步分支", "Synchronize branches")} close={() => choose(undefined)} confirm={() => sync(target)}>
      {uiText("将「", "Sync 「")}{item.name}{uiText("」的", "」 ")} {main} {uiText("同步到", " to ")} {target.branchName}（{target.headOid?.slice(0, 10)}{uiText("）。目标工作树会更新，遇到冲突时需要在主机上处理。", "). The target worktree will change. Resolve conflicts on the host.")}
    </Confirm>}
  </div>
}
