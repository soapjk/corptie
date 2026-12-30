import { useEffect, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { ChartColumn, Check, ChevronDown, Cpu, Laptop, Monitor, Moon, QrCode, Sun, Activity, Archive, Users, Plug, Network, Waypoints, Brain } from 'lucide-react'
import type { Host, Theme } from '../../../bridge/api'
import { TokenUsage } from './TokenUsage'
import { AccountIdentity, AccountPage, CloudDevices } from './Account'
import { DeviceNotice, deviceDetail, useDevices } from '../console/Devices'
import { Access, CodexAccounts, LocalHost } from './LocalHost'
import { EngineDefaults } from './EngineDefaults'
import { Preferences, useWrite, type Section } from './Preferences'
import { Panel } from '../management/Panel'
import { cn, explain, Field, Status, useLoad } from '../../ui/common'

function Pair({ host }: { host: Host }) {
  const [busy, setBusy] = useState(false)
  const [notice, show] = useState('')
  const [pending, wait] = useState('')
  async function run(action: () => Promise<void>) {
    setBusy(true); show('')
    try { await action() } catch (e) { show(explain(e)) } finally { setBusy(false) }
  }
  async function claim() {
    const host = await window.desktop.pair()
    if (host) wait(host)
  }
  return <>
    <h3 className="subheading">局域网配对</h3>
    <div className="group">
      <section><Laptop size={21}/><div><strong>{host.name}</strong>
        <span>{host.demo ? '示例数据仅在本次运行期间保留，不会请求模型。' : '已配对 · 本次运行有效'}</span></div>
        {!host.demo && <button disabled={busy} onClick={() => run(() => window.desktop.disconnect())}>断开连接</button>}
      </section>
      {host.demo && <section><QrCode size={21}/><div><strong>{pending ? '等待 Mac 批准' : '从 Mac 添加设备'}</strong>
        <span>{pending ? '请在 ' + pending + ' 批准 Corptie Desktop，然后点击连接。' :
          '在 Mac 的设备设置中选择「局域网配对 → 配对新设备」，只导入自己设备生成的二维码截图。'}</span></div>
        {pending && <button disabled={busy} onClick={() => run(async () => { await window.desktop.cancelPair(); wait('') })}>重新选择</button>}
        <button disabled={busy} className="primary" onClick={() => pending ? run(() => window.desktop.connect()) : run(claim)}>
          {busy ? '请稍候' : pending ? '连接' : '导入二维码'}</button>
      </section>}
    </div>
    {notice && <p className="warning" role="alert">{notice}</p>}
    <p className="caption">配对信息只在本机处理。退出应用后需重新配对。断开配对会关闭会话悬浮窗并清空此主机的草稿，请先保留未发送内容。</p>
  </>
}
function DeviceSettings({ revision, retry, host, usage, active, section, title }: {
  section?: Section; title: string
  revision: number; retry: () => void; host: Host; usage: boolean; active: boolean
}) {
  const { selected, issue } = useDevices()
  const devices = selected.filter(item => item.kind !== 'projects')
  const [id, switchTo] = useState<string>()
  const [locked, lock] = useState(false)
  const current = devices.find(item => item.scope === id) ?? (devices.length === 1 && !locked ? devices[0] : undefined)
  useEffect(() => { if (!current && locked) lock(false) }, [current, locked])
  const target = host.demo ? host : current
  return <>
    <div className="engine-header">
      <h1>{title}</h1>
      {!host.demo && <Popover.Root>
        <Popover.Trigger className="device-trigger" aria-label="目标设备" title={target?.name} disabled={locked || !devices.length}>
          <Monitor size={15}/><span className="clip">{target?.name ?? '选择设备'}</span><ChevronDown size={13}/>
        </Popover.Trigger>
        <Popover.Portal><Popover.Positioner align="end" sideOffset={5} className="toolbar-layer">
          <Popover.Popup className="toolbar-popup device-picker" aria-label="选择设备">
            <div className="device-list scroller">{devices.map(d =>
              <div key={d.id} className="device-choice">
                <Popover.Close aria-pressed={d.id === current?.id} disabled={locked || (usage && d.readOnly)}
                  onClick={() => switchTo(d.scope)}>
                  {d.id === current?.id && <Check size={14}/>}
                  <span className="clip">{d.name}<small>{deviceDetail(d)}</small></span>
                </Popover.Close>
              </div>)}</div>
          </Popover.Popup>
        </Popover.Positioner></Popover.Portal>
      </Popover.Root>}
    </div>
    {locked && <p className="caption">请先保存或放弃修改，再切换设备。</p>}
    {usage && <TokenUsage active={active} device={target} issue={issue}/>}
    {section && (target ? <Preferences key={target.scope + section} host={target} {...{ section, revision, retry }}/> :
      <p className="caption" role="status">{devices.length ? '请选择目标设备。' : '没有可操作的设备。'}</p>)}
    {((!section && !usage) || locked) && <div hidden={usage || !!section}>
      {target && (target.online || target.demo) ? <Engines key={target.scope} host={target} {...{ revision, retry, lock }}/> :
        <p className="caption">所选设备未连接或授权已失效。</p>}
    </div>}
  </>
}
function Engines({ revision, retry, host, lock }: { revision: number; retry: () => void; host: Host; lock: (value: boolean) => void }) {
  const { value, error } = useLoad(() => window.desktop.engines(host.scope), host.scope + revision)
  const { save, notice, busy } = useWrite({ host, revision, retry })
  return <>
    {host.local && <CodexAccounts changed={retry}/>}
    <p className="caption">当前设备 · {host.name}</p>
    {!value ? <Status error={error} retry={retry}/> : <div className="group">
      {value.length === 0 && <section>主机没有可用引擎</section>}
      {value.map(p => <section key={p.id}><Cpu size={18}/><div><strong>{p.name}{p.current && ' · 默认'}</strong>
        <span>{p.controlled ? '托管程序' : '主机配置'} · {p.effective ? '程序就绪' : '未检测到生效的程序'}</span>
      </div><label>{p.enabled ? '已启用' : '未启用'} <input type="checkbox" role="switch" aria-label={p.name}
        checked={p.enabled} disabled={busy || host.demo || host.readOnly || !host.online}
        onChange={e => void save({ op: 'engine', id: p.id, enabled: e.target.checked })}/></label></section>)}
    </div>}
    {notice}
    {!host.demo && <EngineDefaults host={host} revision={revision} lock={lock}/>}
    <p className="caption">{host.demo ? '本地演示仅展示示例引擎。' : '程序和账号由主机管理。新建会话时可选择已启用的引擎。'}</p>
  </>
}
function Diagnostics({ revision, retry, host }: { revision: number; retry: () => void; host: Host }) {
  const { value, error } = useLoad(async () => {
    const capabilities = await window.desktop.health(host.scope)
    return { capabilities, at: new Date().toLocaleTimeString('zh-CN') }
  }, String(revision))
  const rows = [['chat','新建会话'],['tasks','任务管理'],['controls','管理列表'],['automationDetails','自动化详情'],
    ['worktrees','工作树同步'],['resources','交付物管理']] as const
  return <><h1>连接检查</h1>
    <div className="group"><section><Activity size={18}/><div><strong>{host.name}</strong>
      <span>{error ? '检查未通过' : !value ? '正在检查' : (host.demo ? '本地演示 · 未连接主机' : '主机已响应') + ' · ' + value.at}</span>
    </div><button disabled={!value && !error} onClick={retry}>重新检查</button></section></div>
    {value ? <><h3 className="subheading">主机功能</h3><div className="group">
      {rows.map(([k, title]) => <section key={k}>{title}<span>{value.capabilities[k] ? '已提供' : '未提供'}</span></section>)}
    </div><p className="caption">具体操作还需满足主机权限和资源状态。</p></> : <Status error={error}/>}
  </>
}
const pages = [['设备接入',Laptop],['外观',Sun],['执行引擎',Cpu],['用量统计',ChartColumn],['连接检查',Activity],
  ['角色',Users,'roles'],['MCP 服务',Plug,'mcps'],['代理',Network,'proxy'],['网关',Waypoints,'gateway'],['记忆',Brain,'memory']] as const
export function Settings({ active, host, theme, change, labels, changeLabels, accountRequest, archive }: {
  host: Host; theme: Theme; change: (t: Theme) => void; labels: boolean; changeLabels: (value: boolean) => void
  active: boolean; accountRequest: number; archive: () => void
}) {
  const [page, choose] = useState(accountRequest ? -1 : 0)
  const section = pages[page]?.[2]
  const [revision, bump] = useState(0)
  const [q, search] = useState('')
  const { directory, selected } = useDevices()
  const retry = () => bump(n => n + 1)
  useEffect(() => { if (accountRequest) { choose(-1); search('') } }, [accountRequest])
  const categories = (term: string) => <>
    {(!term || '我的账号'.includes(term)) && <button className="nav-row settings-account" aria-label="我的账号"
      aria-pressed={page === -1} onClick={() => choose(-1)}><AccountIdentity detail/></button>}
    {pages.map(([name,Icon], i) => name.includes(term) &&
      <button key={name} aria-pressed={page === i} onClick={() => choose(i)} className={cn('nav-row', i === page && 'selected')}>
        <Icon size={16}/>{name}</button>)}
    {'归档会话'.includes(term) && <button className="nav-row" onClick={archive}><Archive size={16}/>归档会话</button>}
    {term && !['我的账号','归档会话',...pages.map(([name]) => name)].some(name => name.includes(term)) &&
      <p className="no-rows">没有匹配的设置</p>}
  </>
  return <Panel name="设置" refresh={page === 2 || page === 4 ? retry : undefined} navigation={<>
    <Field label="搜索设置" value={q} onChange={search}/>
    <div className="scroller">{categories(q.trim())}</div>
  </>}>
    <div className={cn("settings-body", (page === 2 || page === 3) && "engine-settings")}>
      {page === -1 && <AccountPage manage={() => choose(0)}>
        {host.local && <div className="group"><Access scope="cloud"/></div>}
      </AccountPage>}
      <div hidden={page !== 0}>
        <h1>设备接入</h1>
        {host.local ? (page === 0 && <LocalHost/>) : <Pair host={host}/>}
        {!host.demo && <><div className="device-actions"><strong>工作台设备</strong></div>
          <DeviceNotice/>
          <div className="group">{directory?.devices.map(d => <section key={d.id}><Monitor size={18}/>
            <div><strong>{d.name}</strong><span>{deviceDetail(d)}</span></div></section>)}</div></>}
        <CloudDevices account={() => choose(-1)}/>
      </div>
      {page === 1 && <><h1>外观</h1><div className="group"><section>主题<div className="segmented">
        {([['system','跟随系统',Monitor],['light','浅色',Sun],['dark','深色',Moon]] as const).map(([value, name, Icon]) =>
          <button key={value} aria-pressed={theme === value} onClick={() => change(value)}><Icon size={14}/>{name}</button>)}
      </div></section>
      <section><label className="navigation-labels">显示导航文字<input type="checkbox" role="switch" checked={labels}
        onChange={e => changeLabels(e.target.checked)}/></label></section></div></>}
      {(page === 2 || page === 3 || section) && <DeviceSettings key={host.scope}
        {...{ active, host, revision, retry, section }} title={pages[page][0]} usage={page === 3}/>}
      {page === 4 && <>
        <DeviceNotice/>
        {selected.filter(d => d.kind !== 'projects' && d.online).map(d =>
          <Diagnostics key={d.scope} host={d} {...{ revision, retry }}/>)}
      </>}
    </div>
  </Panel>
}
