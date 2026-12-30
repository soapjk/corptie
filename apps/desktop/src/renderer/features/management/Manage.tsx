import { uiText } from '../../../bridge/locale'
import { InstallationDetails, LocalPackage } from '../settings/LocalTools'
import { lazy, Suspense, useState } from 'react'
import { Folder, Users, Wrench } from 'lucide-react'
import type { Category, Control } from '../../../bridge/api'
import { cn } from '../../ui/common'
import { Automations } from './Automation'
import { Worktrees } from './Worktrees'
import { PageHeading, Panel, date, label, useOperation, useDevicePages } from './Panel'
import { DeviceNotice, useDevices } from '../console/Devices'
import { type Device } from '../../../bridge/devices'
import { DeviceBadge } from '../../ui/DeviceBadge'
const Library = lazy(() => import('./Library').then(module => ({ default: module.Library })))

type Props = { type: 'automations' | 'resources' | 'worktrees'; active: boolean; open: (id: string) => void }
const groups = { library: uiText('交付物', "Deliverables"), agents: 'BOT', skills: uiText('技能', "Skill") } as const
type Group = keyof typeof groups
export function Manage(props: Props) {
  const { active, selected, directory, busy } = useDevices()
  const [group, tab] = useState<Group>('library')
  const operation = useOperation()
  const resources = props.type === 'resources'
  const title = { automations: uiText('自动化', "Automation"), worktrees: 'Worktree', resources: uiText('资源管理', "Resources") }[props.type]
  const supported = (device: Device, section: string) => section === 'library' ? !!device.resources :
    device.controls === true || device.kind === 'demo' || (section === 'agents' && device.kind === 'workspace')
  const options = (Object.keys(groups) as Group[]).filter(key => active.some(d => supported(d, key)))
  const category = resources ? (options.includes(group) ? group : options[0]) :
    props.type === 'worktrees' ? 'repositories' : 'automations'
  const hosts = category ? active.filter(d => supported(d, category)) : []
  const tabs = <>
    <DeviceNotice/>
    {selected.filter(d => d.online && !d.readOnly && !supported(d, category)).map(d =>
      <p className="device-notice" key={d.scope}>{d.name} {uiText("· 目标主机未提供此功能", "· Feature unavailable on this host")}</p>)}
    {resources && options.length > 1 && <div className="segmented">{options.map(k =>
      <button key={k} aria-pressed={k === category} onClick={() => tab(k)}>{groups[k]}</button>)}</div>}
  </>
  return <>
    {!hosts.length ? <Panel tab={props.type} navigation={tabs}>
      <div className="empty" role="status">{!directory && busy ? uiText('正在加载设备…', "Loading devices…") : uiText('已选设备当前无法使用', "Unavailable on selected devices") + title}</div>
    </Panel> : category === 'automations' ?
      <Automations hosts={hosts} tabs={tabs} open={props.open} operation={operation}/> :
      category === 'library' ?
      <Suspense fallback={<Panel tab="resources" navigation={tabs}><div className="empty" role="status">{uiText("正在打开资源库…", "Opening library…")}</div></Panel>}>
        <Library hosts={hosts} active={props.active} open={props.open} operation={operation} tabs={tabs}/>
      </Suspense> :
      <Controls key={category} category={category} tabs={tabs} hosts={hosts} operation={operation}/>}
    {operation.notification}
  </>
}
function Controls({ category, hosts, tabs, operation }: {
  category: Exclude<Category, 'automations'>; hosts: Device[]; tabs: React.ReactNode; operation: ReturnType<typeof useOperation>
}) {
  const [q, search] = useState('')
  const [selected, select] = useState('')
  const [branch, inspect] = useState<{ repository: string; id: string }>()
  const [version, bump] = useState(0)
  const refresh = () => bump(v => v + 1)
  const page = useDevicePages<Control>(hosts, category + version, (scope, cursor) => window.desktop.control(scope, category, cursor))
  const term = q.trim().toLocaleLowerCase()
  const items = page.items.filter(({ row, host }) =>
    [row.name, row.description, row.sourceType, host.name].join(' ').toLocaleLowerCase().includes(term))
  const choice = items.find(i => i.key === selected) ?? items[0]
  const item = choice?.row
  const host = choice?.host
  const trees = category === 'repositories'
  const Icon = { agents: Users, skills: Wrench, repositories: Folder }[category]
  const prompt = { repositories:uiText('搜索仓库', "Search repositories"), agents:uiText('搜索 BOT', "Search BOTs"), skills:uiText('搜索技能', "Search Skills") }[category]
  return <Panel tab={trees ? 'worktrees' : 'resources'} refresh={refresh}
    search={{ value:q, onChange:search, label:prompt }} navigation={<>
    {tabs}
    {category==='skills' && <LocalPackage host={hosts.find(d=>d.local)} kind="skill" refresh={refresh}/>}
    <div className="scroller">
      {items.map(({ row: i, key, host: device }) => <button onClick={() => select(key)} key={key}
        aria-pressed={key === choice?.key} className={cn('nav-row', key === choice?.key && 'selected')}>
        <Icon size={16} fill={trees && key === choice?.key ? 'currentColor' : 'none'}/>
        {!device.local && !device.demo && <DeviceBadge id={device.id} icon={device.deviceIcon} side={16}/>}
        <span className="clip" title={i.name}>{i.name}</span>
        {trees && i.worktreeCount != null && <small>{i.worktreeCount}</small>}
      </button>)}
      {page.value && !items.length && <p className="no-rows">{term ? uiText('没有匹配的结果', "No matching results") : uiText('暂无条目', "No entries")}</p>}
      {page.footer}
    </div>
  </>}>
    {!item || !host || !choice ? page.value && <div className="empty"><Icon/><p>{q ? uiText('没有符合条件的结果', "No matching results") : uiText('设备目前没有相关内容', "No content available on this device")}</p>
      <button onClick={() => q ? search('') : refresh()}>{q ? uiText('清空搜索', "Clear search") : uiText('刷新', "Refresh")}</button></div> :
      trees ? <Worktrees key={choice.key} {...{ item, host, operation, refresh, version }}
        selected={branch?.repository === choice.key ? branch.id : ''}
        select={id => inspect({ repository: choice.key, id })}/> :
      <>
        <PageHeading title={item.name} icon={<Icon size={16}/>}/>
        <div className="settings-body" key={choice?.key}>
            <div className="group">
              <section><Icon size={18}/><div><strong>{item.name}</strong><span>{item.description || uiText('已添加到设备', "Added to device")}</span></div></section>
              {item.sourceType && <section>{uiText("来源", "Source")}<span>{item.sourceType}</span></section>}
              {item.installationMode && <section>{uiText("安装方式", "Installation method")}<span>{item.installationMode === 'managed' ? uiText('托管安装', "Managed installation") : uiText('本地引用', "Local reference")}</span></section>}
              {item.updatedAt && <section>{uiText("更新时间", "Updated")}<time>{date(item.updatedAt)}</time></section>}
            </div>
            {category==='skills' && <InstallationDetails host={host} id={item.id} kind="skill" refresh={refresh}/>}
            <p className="caption">{uiText("会话可用的能力由主机授权决定。", "The host determines available session capabilities.")}</p>
        </div>
      </>}
  </Panel>
}
