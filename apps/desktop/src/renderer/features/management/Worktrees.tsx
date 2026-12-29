import { useState } from 'react'
import { Check, GitBranch, GitMerge, RefreshCw } from 'lucide-react'
import type { Control, Host } from '../../../bridge/api'
import { syncRestriction, type Tree } from '../../../bridge/management'
import { Field, Status, useLoad } from '../../ui/common'
import { Confirm, label, type Operation } from './Panel'

function changes(tree: Tree) {
  return [tree.isMain && '主工作树', !tree.isMain && tree.maintenance && '维护工作树',
    tree.managed && '由任务管理', tree.availability !== 'available' && label(tree.availability),
    tree.dirty == null ? '改动未知' : tree.dirty ? '有未提交改动' : '干净',
    tree.aheadOfMain != null && tree.aheadOfMain > 0 && '领先 ' + tree.aheadOfMain,
    tree.behindMain != null && tree.behindMain > 0 && '落后 ' + tree.behindMain,
    tree.pendingIntegration && '待集成'].filter(Boolean).join(' · ')
}
export function Worktrees({ item, host, operation, refresh }: {
  item: Control; host: Host; operation: Operation; refresh: () => void
}) {
  const [target, choose] = useState<Tree>()
  const [query, search] = useState('')
  const [pending, filter] = useState(false)
  const { value, error } = useLoad(() => window.desktop.inventory(host.scope, item.id), item.id)
  const main = value?.trees.find(t => t.isMain)?.branchName || '主分支'
  const rows = value?.trees.filter(t => (!pending || (t.pendingIntegration || t.dirty || t.behindMain || t.aheadOfMain)) &&
    (t.branchName || '独立工作树').toLowerCase().includes(query.trim().toLowerCase()))
  function sync(tree: Tree) {
    void operation.run('正在同步 ' + tree.branchName, async () => {
      const result = await window.desktop.syncTree(host.scope, {
        repository: item.id, tree: tree.id, branch: tree.branchName!, head: tree.headOid!, confirmed: true
      })
      return tree.branchName + (result === 'current' ? ' 已是最新' : ' 同步完成')
    }, refresh)
  }
  return <>
    <h1>{item.name}</h1>
    {!value ? <Status error={error} retry={refresh}/> : <>
      <div className="tree-tools"><Field label="搜索分支" value={query} onChange={search}/>
        <div className="segmented"><button aria-pressed={!pending} onClick={() => filter(false)}>全部 {value.trees.length}</button>
          <button aria-pressed={pending} onClick={() => filter(true)}>有变动</button></div>
      </div>
      <div className="group tree-rows">
        {!rows?.length && <section>{value.trees.length ? '没有符合条件的分支' : '没有可用的工作树'}</section>}
        {rows?.map(tree => {
          const reason = syncRestriction(tree, value.writable)
          return <section key={tree.id}>
            <GitBranch size={17}/><div><strong>{tree.branchName || '独立工作树'}</strong>
              <span>{changes(tree)}</span>{tree.headOid && <code>{tree.headOid.slice(0, 10)}</code>}</div>
            {!tree.isMain && (reason ? <span>{reason === '已是最新' && <Check size={12}/>} {reason}</span> :
              <button disabled={operation.busy} onClick={() => choose(tree)}><RefreshCw size={13}/>同步</button>)}
          </section>
        })}
      </div>
      {value.latestJob && <p className="caption job"><GitMerge size={14}/>最近一次集成 · {label(value.latestJob.status)}</p>}
      {!value.writable && <p className="caption">当前主机未开放工作树同步。</p>}
      {target && <Confirm title="同步分支" close={() => choose(undefined)} confirm={() => sync(target)}>
        将「{item.name}」的 {main} 同步到 {target.branchName}（{target.headOid?.slice(0, 10)}）。目标工作树会更新，遇到冲突时需要在主机上处理。
      </Confirm>}
    </>}
  </>
}
