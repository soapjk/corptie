import { useState } from 'react'
import { Bolt, GitBranch, Plus, Users, Wrench } from 'lucide-react'
import type { Category, Control, Host } from '../../../bridge/api'
import type { Schedule } from '../../../bridge/management'
import { cn, Field, IconButton } from '../../ui/common'
import { Automation, CreateAutomation, filters, matches } from './Automation'
import { Worktrees } from './Worktrees'
import { Panel, date, label, useOperation, usePages } from './Panel'
import { DeviceNotice, DevicePickerScope, useDevices } from '../console/Devices'
import { Library } from './Library'

type Props = { type: 'automations' | 'resources' | 'worktrees'; active: boolean; host: Host; open: (id: string) => void }
const groups = { library: '交付物', agents: 'BOT', skills: '技能' } as const
type Group = keyof typeof groups
export function Manage(props: Props) {
  return <DevicePickerScope><Inventory {...props}/></DevicePickerScope>
}
function Inventory(props: Props) {
  const { direct, directory, busy } = useDevices()
  const title = { automations: '自动化', worktrees: 'Worktree', resources: '资源管理' }[props.type]
  if (!direct?.online || (direct.controls === false && !(props.type === 'resources' && direct.resources))) {
    return <Panel name={title} navigation={<DeviceNotice/>}>
      <div className="empty" role="status">{!directory && busy ? '正在加载设备…' : <>
        <h2>{direct && !direct.online ? '直连主机已断开' : '所选设备不支持' + title}</h2>
        <p>{direct ? '请检查主机连接与授权。' : '请在标题栏的设备筛选中选择直连主机。'}</p>
      </>}</div>
    </Panel>
  }
  return <LocalManage {...props} host={direct}/>
}
function LocalManage({ type, host, open, active }: Props) {
  const [group, tab] = useState<Group>(host.resources ? 'library' : 'agents')
  const operation = useOperation()
  const resources = type === 'resources'
  const tabs = resources && <div className="segmented">{(Object.keys(groups) as Group[]).filter(k => k !== 'library' || host.resources).map(k =>
    <button key={k} aria-pressed={k === group} onClick={() => tab(k)}>{groups[k]}</button>)}</div>
  const title = { automations: '自动化', worktrees: 'Worktree', resources: '资源管理' }[type]
  const category = resources ? group : type === 'worktrees' ? 'repositories' : 'automations'
  return <>
    {category === 'library' ? <Library host={host} active={active} open={open} operation={operation} tabs={tabs}/> :
      <Controls key={category} title={title} category={category} tabs={tabs} host={host} open={open} operation={operation}/>}
    {operation.notification}
  </>
}
function Controls({ category, title, host, open, tabs, operation }: Omit<Props, 'type' | 'active'> & {
  title: string; category: Category; tabs: React.ReactNode; operation: ReturnType<typeof useOperation>
}) {
  const [q, search] = useState('')
  const [selected, select] = useState('')
  const [filter, setFilter] = useState<typeof filters[number]>('当前')
  const [version, bump] = useState(0)
  const refresh = () => bump(v => v + 1)
  const [creating, create] = useState(false)
  const [draft, save] = useState<Schedule>()
  function schedule(input: Schedule) {
    create(false)
    void operation.run('正在创建自动化', async () => {
      try { await window.desktop.schedule(host.scope, input) }
      catch (error) { save(input); throw error }
      save(undefined)
      setFilter('当前')
      search('')
      select('')
      return '已创建自动化'
    }, refresh)
  }
  const page = usePages<Control>(cursor => window.desktop.control(category, cursor), category + version)
  const items = page.items.filter(i => [i.name,i.description,i.sourceType].join(' ').toLowerCase().includes(q.trim().toLowerCase()) &&
    (category !== 'automations' || matches(i, filter)))
  const item = items.find(i => i.id === selected) ?? items[0]
  const Icon = { automations: Bolt, agents: Users, skills: Wrench, repositories: GitBranch }[category]
  const createButton = category === 'automations' && host.automationCreation &&
    <IconButton label="创建自动化" disabled={operation.busy} onClick={() => create(true)}><Plus size={16}/></IconButton>
  return <Panel name={title} refresh={refresh} tools={createButton} navigation={<>
    {draft && <button disabled={operation.busy} onClick={() => create(true)}>继续编辑未提交的自动化</button>}
    {tabs}
    <Field value={q} onChange={search} label={{ automations:'搜索自动化', repositories:'搜索仓库', agents:'搜索 BOT', skills:'搜索技能' }[category]}/>
    {category === 'automations' && <div className="segmented narrow">{filters.map(f =>
      <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>{f}</button>)}</div>}
    <div className="scroller">
      {items.map(i => <button onClick={() => select(i.id)} key={i.id} aria-pressed={i === item} className={cn('nav-row', i === item && 'selected')}>
        <Icon size={16}/><span className="clip">{i.name}</span>
        {category === 'automations' && <small>{label(i.status)}</small>}
        {category === 'repositories' && i.worktreeCount != null && <small>{i.worktreeCount}</small>}
      </button>)}
      {page.value && !items.length && <p className="no-rows">{q.trim() ? '没有匹配的结果' : '暂无条目'}</p>}
      {page.footer}
    </div>
  </>}>
    {creating && <CreateAutomation draft={draft} close={() => { create(false); save(undefined) }} submit={schedule}/>}
    {!item ? page.value && <div className="empty"><Icon/><p>{q || page.items.length ? '没有符合条件的结果' : '设备目前没有相关内容'}</p>
      <button onClick={() => q ? search('') : refresh()}>{q ? '清空搜索' : '刷新'}</button></div> :
      <div className="settings-body" key={JSON.stringify([item.id,version])}>
        {category === 'repositories' ? <Worktrees {...{ item, host, operation, refresh }}/> :
          category === 'automations' ? <Automation {...{ item, host, operation, refresh, open }}/> :
            <><h1>{item.name}</h1><div className="group">
              <section><Icon size={18}/><div><strong>{item.name}</strong><span>{item.description || '已添加到设备'}</span></div></section>
              {item.sourceType && <section>来源<span>{item.sourceType}</span></section>}
              {item.installationMode && <section>安装方式<span>{item.installationMode === 'managed' ? '托管安装' : '本地引用'}</span></section>}
              {item.updatedAt && <section>更新时间<time>{date(item.updatedAt)}</time></section>}
            </div><p className="caption">设备目录仅支持查看。会话可用的能力由主机授权决定。</p></>}
      </div>}
  </Panel>
}
