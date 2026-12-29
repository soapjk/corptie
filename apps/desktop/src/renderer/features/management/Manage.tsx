import { useState } from 'react'
import { Bolt, GitBranch, Plus, Users, Wrench } from 'lucide-react'
import type { Category, Control, Host } from '../../../bridge/api'
import type { Schedule } from '../../../bridge/management'
import { cn, Field, IconButton } from '../../ui/common'
import { Automation, CreateAutomation, filters, matches } from './Automation'
import { Worktrees } from './Worktrees'
import { Panel, date, label, useOperation, useDevicePages } from './Panel'
import { DeviceNotice, useDevices } from '../console/Devices'
import { scoped, rawID, scopeOf, type Device } from '../../../bridge/devices'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { Library } from './Library'

type Props = { type: 'automations' | 'resources' | 'worktrees'; active: boolean; host: Host; open: (id: string) => void }
const groups = { library: '交付物', agents: 'BOT', skills: '技能' } as const
type Group = keyof typeof groups
export function Manage(props: Props) {
  const { active, selected, directory, busy } = useDevices()
  const [group, tab] = useState<Group>('library')
  const operation = useOperation()
  const resources = props.type === 'resources'
  const title = { automations: '自动化', worktrees: 'Worktree', resources: '资源管理' }[props.type]
  const supported = (device: Device, section: string) => section === 'library' ? !!device.resources :
    device.controls === true || device.kind === 'demo' || (section === 'agents' && device.kind === 'workspace')
  const options = (Object.keys(groups) as Group[]).filter(key => active.some(d => supported(d, key)))
  const category = resources ? (options.includes(group) ? group : options[0]) :
    props.type === 'worktrees' ? 'repositories' : 'automations'
  const hosts = active.filter(d => supported(d, category))
  const tabs = <>
    <DeviceNotice/>
    {selected.filter(d => d.online && !d.readOnly && !supported(d, category)).map(d =>
      <p className="device-notice" key={d.scope}>{d.name} · 当前连接未授权此功能</p>)}
    {resources && options.length > 1 && <div className="segmented">{options.map(k =>
      <button key={k} aria-pressed={k === category} onClick={() => tab(k)}>{groups[k]}</button>)}</div>}
  </>
  return <>
    {!hosts.length ? <Panel name={title} navigation={tabs}>
      <div className="empty" role="status">{!directory && busy ? '正在加载设备…' : '已选设备当前无法使用' + title}</div>
    </Panel> : category === 'library' ?
      <Library hosts={hosts} active={props.active} open={props.open} operation={operation} tabs={tabs}/> :
      <Controls key={category} title={title} category={category} tabs={tabs} hosts={hosts} open={props.open} operation={operation}/>}
    {operation.notification}
  </>
}
function Controls({ category, title, hosts, open, tabs, operation }: {
  title: string; category: Category; hosts: Device[]; open: Props['open']; tabs: React.ReactNode; operation: ReturnType<typeof useOperation>
}) {
  const [q, search] = useState('')
  const [selected, select] = useState('')
  const [filter, setFilter] = useState<typeof filters[number]>('当前')
  const [version, bump] = useState(0)
  const refresh = () => bump(v => v + 1)
  const [creating, create] = useState(false)
  const [draft, save] = useState<Schedule>()
  const creators = hosts.filter(host => host.automationCreation && !host.readOnly)
  function schedule(input: Schedule) {
    const owner = creators.find(d => d.scope === scopeOf(input.sessionId))
    if (!owner) return
    create(false)
    void operation.run('正在创建自动化', async () => {
      try { await window.desktop.schedule(owner.scope, { ...input, sessionId: rawID(input.sessionId) }) }
      catch (error) { save(input); throw error }
      save(undefined)
      setFilter('当前')
      search('')
      select('')
      return '已创建自动化'
    }, refresh)
  }
  const page = useDevicePages<Control>(hosts, category + version, (scope, cursor) => window.desktop.control(scope, category, cursor))
  const items = page.items.filter(({ row: i }) => [i.name,i.description,i.sourceType].join(' ').toLowerCase().includes(q.trim().toLowerCase()) &&
    (category !== 'automations' || matches(i, filter)))
  const choice = selected ? items.find(i => i.key === selected) : items[0]
  const item = choice?.row
  const host = choice?.host
  const Icon = { automations: Bolt, agents: Users, skills: Wrench, repositories: GitBranch }[category]
  const createButton = category === 'automations' && creators.length > 0 &&
    <IconButton label="创建自动化" disabled={operation.busy} onClick={() => create(true)}><Plus size={16}/></IconButton>
  return <Panel name={title} refresh={refresh} tools={createButton} navigation={<>
    {draft && <button disabled={operation.busy} onClick={() => create(true)}>继续编辑未提交的自动化</button>}
    {tabs}
    <Field value={q} onChange={search} label={{ automations:'搜索自动化', repositories:'搜索仓库', agents:'搜索 BOT', skills:'搜索技能' }[category]}/>
    {category === 'automations' && <div className="segmented narrow">{filters.map(f =>
      <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>{f}</button>)}</div>}
    <div className="scroller">
      {items.map(({ row: i, key, host: device }) => <button onClick={() => select(key)} key={key}
        aria-pressed={key === choice?.key} className={cn('nav-row', key === choice?.key && 'selected')}>
        <Icon size={16}/>{!device.local && <DeviceBadge id={device.id} icon={device.deviceIcon} side={16}/>}<span className="clip">{i.name}</span>
        {category === 'automations' && <small>{label(i.status)}</small>}
        {category === 'repositories' && i.worktreeCount != null && <small>{i.worktreeCount}</small>}
      </button>)}
      {page.value && !items.length && <p className="no-rows">{q.trim() ? '没有匹配的结果' : '暂无条目'}</p>}
      {page.footer}
    </div>
  </>}>
    {creating && <CreateAutomation hosts={creators} draft={draft} close={() => { create(false); save(undefined) }} submit={schedule}/>}
    {!item || !host ? page.value && <div className="empty"><Icon/><p>{items.length ? '请选择条目' : q || page.items.length ? '没有符合条件的结果' : '设备目前没有相关内容'}</p>
      <button onClick={() => q ? search('') : refresh()}>{q ? '清空搜索' : '刷新'}</button></div> :
      <div className="settings-body" key={JSON.stringify([host.scope,item.id,version])}>
        {category === 'repositories' ? <Worktrees {...{ item, host, operation, refresh }}/> :
          category === 'automations' ? <Automation {...{ item, host, operation, refresh }} open={id => open(scoped(host.scope, id))}/> :
            <><h1>{item.name}</h1><div className="group">
              <section><Icon size={18}/><div><strong>{item.name}</strong><span>{item.description || '已添加到设备'}</span></div></section>
              {item.sourceType && <section>来源<span>{item.sourceType}</span></section>}
              {item.installationMode && <section>安装方式<span>{item.installationMode === 'managed' ? '托管安装' : '本地引用'}</span></section>}
              {item.updatedAt && <section>更新时间<time>{date(item.updatedAt)}</time></section>}
            </div><p className="caption">设备目录仅支持查看。会话可用的能力由主机授权决定。</p></>}
      </div>}
  </Panel>
}
