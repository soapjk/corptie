import { RepositoryActions } from './RepositoryActions'
import { useState } from 'react'
import { Check, ChevronLeft, Folder, GitBranch, GitMerge, PanelLeft, RefreshCw } from 'lucide-react'
import type { Control, Host } from '../../../bridge/api'
import { syncRestriction, type Tree } from '../../../bridge/management'
import { cn, Field, IconButton, Status, useLoad } from '../../ui/common'
import { Confirm, PageHeading, label, type Operation } from './Panel'

function changes(tree: Tree) {
  return [tree.isMain && '主工作树', !tree.isMain && tree.maintenance && '维护工作树',
    tree.managed && '由任务管理', tree.availability !== 'available' && label(tree.availability),
    tree.dirty == null ? '改动未知' : tree.dirty ? '有未提交改动' : '干净',
    tree.aheadOfMain != null && tree.aheadOfMain > 0 && '领先 ' + tree.aheadOfMain,
    tree.behindMain != null && tree.behindMain > 0 && '落后 ' + tree.behindMain,
    tree.pendingIntegration && '待集成'].filter(Boolean).join(' · ')
}
export function Worktrees({ item, host, operation, refresh, version, selected, select }: {
  item: Control; host: Host; operation: Operation; refresh: () => void; version: number; selected: string; select: (id: string) => void
}) {
  const [target, choose] = useState<Tree>()
  const [query, search] = useState('')
  const [filter, change] = useState('全部')
  const [hidden, hide] = useState(false)
  const [reading, read] = useState(false)
  const { value, error } = useLoad(() => window.desktop.inventory(host.scope, item.id), String(version))
  const main = value?.trees.find(t => t.isMain)?.branchName || '主分支'
  const term = query.trim().toLocaleLowerCase()
  const rows = value?.trees.filter(tree => {
    if (!(tree.branchName || '独立工作树').toLocaleLowerCase().includes(term)) return false
    if (filter === '有变动') return tree.pendingIntegration || tree.dirty || tree.behindMain || tree.aheadOfMain
    if (filter === '需关注') return tree.availability !== 'available' || tree.dirty == null || tree.pendingIntegration
    if (filter === '不可用') return tree.availability !== 'available'
    return true
  }) ?? []
  const current = rows.find(row => row.id === selected) ?? rows[0]
  const reason = current && value && syncRestriction(current, value.writable)
  function sync(tree: Tree) {
    void operation.run('正在同步 ' + tree.branchName, async () => {
      const result = await window.desktop.syncTree(host.scope, {
        repository: item.id, tree: tree.id, branch: tree.branchName!, head: tree.headOid!, confirmed: true
      })
      return tree.branchName + (result === 'current' ? ' 已是最新' : ' 同步完成')
    }, refresh)
  }
  if (!value) return <><PageHeading title={item.name}/><Status error={error} retry={refresh}/></>
  return <div className={cn('tree-browser', hidden && current && 'hide-branches', reading && current && 'reading')}>
    <section className="branches">
      <PageHeading title={item.name} icon={<Folder size={16}/>}/>
      <div className="tree-tools">
        <Field label="搜索分支" value={query} onChange={search}/>
        <div className="segmented" role="group" aria-label="工作树状态">
          {['全部','需关注','有变动','不可用'].map(name =>
            <button key={name} aria-pressed={filter === name} onClick={() => change(name)}>{name}</button>)}
        </div>
      </div>
      <div className="tree-rows scroller">
        {!rows.length && <div className="empty"><p>{value.trees.length ? '没有符合条件的分支' : '没有可用的工作树'}</p>
          {(term || filter !== '全部') && <button onClick={() => { search(''); change('全部') }}>清除筛选</button>}</div>}
        {rows.map(tree => <button key={tree.id} aria-pressed={current?.id === tree.id} onClick={() => { select(tree.id); read(true) }}>
          <GitBranch size={16}/><span className="clip"><strong className="clip">{tree.branchName || '独立工作树'}</strong>
            <small className="clip">{changes(tree)}</small></span>
        </button>)}
      </div>
    </section>
    {current && <section className="branch-detail">
      <PageHeading title="工作树" icon={<>
        <IconButton className="branch-toggle" label={hidden ? '显示分支列表' : '隐藏分支列表'} aria-expanded={!hidden}
          onClick={() => hide(!hidden)}><PanelLeft size={15}/></IconButton>
        <IconButton className="branch-back" label="返回工作树列表" onClick={() => read(false)}><ChevronLeft size={16}/></IconButton>
      </>}/>
      <div className="branch-body" key={current.id}>
        <h2>{current.branchName || '独立工作树'}</h2>
        <p className="caption">{item.name} · {host.name}</p>
        <h3 className="subheading">概览</h3>
        <div className="group">
          <section><GitBranch size={16}/><div><strong>{changes(current)}</strong>
            {current.headOid && <code>{current.headOid}</code>}</div></section>
          <section>主分支<span>{main}</span></section>
          {!current.isMain && <section>同步分支{reason ?
            <span>{reason === '已是最新' && <Check size={12}/>} {reason}</span> :
            <button disabled={operation.busy} onClick={() => choose(current)}><RefreshCw size={13}/>同步</button>}</section>}
        </div>
        {!host.demo && host.controlWrite && value.writable && <RepositoryActions
          key={[host.scope,item.id,current.id,current.headOid].join('/')} scope={host.scope} repository={item.id}
          tree={current} inventory={value} refresh={refresh}/>}
        {value.latestJob && <p className="caption job"><GitMerge size={14}/>最近一次集成 · {label(value.latestJob.status)}</p>}
        {!value.writable && <p className="caption">当前主机未开放工作树同步。</p>}
      </div>
    </section>}
    {target && <Confirm title="同步分支" close={() => choose(undefined)} confirm={() => sync(target)}>
      将「{item.name}」的 {main} 同步到 {target.branchName}（{target.headOid?.slice(0, 10)}）。目标工作树会更新，遇到冲突时需要在主机上处理。
    </Confirm>}
  </div>
}
