import { DataRoot } from './DataRoot'
import { baseline } from '../../app/baseline'
import { useEffect, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { ChartColumn, Check, ChevronDown, Cpu, Laptop, Monitor, Moon, QrCode, Sun, Activity, Archive, Users, Plug, Network, Waypoints, Brain, Palette } from 'lucide-react'
import type { Host, Theme } from '../../../bridge/api'
import { TokenUsage } from './TokenUsage'
import { AccountIdentity, AccountPage, CloudDevices } from './Account'
import { DeviceNotice, deviceDetail, useDevices } from '../console/Devices'
import { Access, CodexAccounts, LocalHost } from './LocalHost'
import { EngineOptions } from './EngineOptions'
import { ComparisonSettings, ReadingSettings } from './Reading'
import { EngineDefaults } from './EngineDefaults'
import { Preferences, useWrite, type Section } from './Preferences'
import { PageHeading, Panel } from '../management/Panel'
import { cn, explain, Status, useLoad } from '../../ui/common'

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
      {!host.local && <section><Laptop size={21}/><div><strong>{host.name}</strong>
        <span>{host.demo ? '示例数据仅在本次运行期间保留，不会请求模型。' : '已配对 · 本次运行有效'}</span></div>
        {!host.demo && <button disabled={busy} onClick={() => run(() => window.desktop.disconnect())}>断开连接</button>}
      </section>}
      {(host.demo || host.local) && <section><QrCode size={21}/><div><strong>{pending ? '等待 Mac 批准' : '从 Mac 添加设备'}</strong>
        <span>{pending ? '请在 ' + pending + ' 批准 Corptie Desktop，然后点击连接。' :
          '在 Mac 的设备设置中选择「局域网配对 → 配对新设备」，只导入自己设备生成的二维码截图。'}</span></div>
        {pending && <button disabled={busy} onClick={() => run(async () => { await window.desktop.cancelPair(); wait('') })}>重新选择</button>}
        <button disabled={busy} className="primary" onClick={() => pending ? run(async () => { await window.desktop.connect(); wait(''); show('已连接，可在设备选择器中查看。') }) : run(claim)}>
          {busy ? '请稍候' : pending ? '连接' : '导入二维码'}</button>
      </section>}
    </div>
    {notice && <p className="warning" role="alert">{notice}</p>}
    <p className="caption">配对信息只在本机处理。退出应用后需重新配对。断开配对会关闭会话悬浮窗并清空此主机的草稿，请先保留未发送内容。</p>
  </>
}
function DeviceSettings({ revision, retry, host, usage, active, section }: {
  section?: Section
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
  const [selected,select] = useState<string>()
  const { value, error } = useLoad(() => window.desktop.engines(host.scope), host.scope + revision)
  const { save, notice, busy } = useWrite({ host, revision, retry })
  return <>
    {host.local && <CodexAccounts changed={retry}/>}
    <p className="caption">当前设备 · {host.name}</p>
    {!value ? <Status error={error} retry={retry}/> : <div className="group">
      {value.length === 0 && <section>主机没有可用引擎</section>}
      {value.map(p => <section key={p.id}><Cpu size={18}/><div><strong>{p.name}{p.current && ' · 默认'}</strong>
        <span>{p.controlled ? '托管程序' : '主机配置'} · {p.effective ? '程序就绪' : '未检测到生效的程序'}</span>
      </div>{!host.demo && <button disabled={busy} onClick={()=>select(p.id)}>程序与账号</button>}<label>{p.enabled ? '已启用' : '未启用'} <input type="checkbox" role="switch" aria-label={p.name}
        checked={p.enabled} disabled={busy || host.demo || host.readOnly || !host.online}
        onChange={e => void save({ op: 'engine', id: p.id, enabled: e.target.checked })}/></label></section>)}
    </div>}
    {notice}
    {selected && value?.map(p=>p.id === selected && <EngineOptions key={host.scope+'/'+p.id} id={p.id} host={host} enabled={p.enabled}
      close={changed=>{select(undefined); if(changed) retry()}}/>)}
    {!host.demo && <EngineDefaults host={host} revision={revision} lock={lock}/>}
    <p className="caption">{host.demo ? '本地演示仅展示示例引擎。' : '程序和账号由主机管理。新建会话时可选择已启用的引擎。'}</p>
  </>
}
function Diagnostics({ revision, retry, host }: { revision: number; retry: () => void; host: Host }) {
  const { value, error } = useLoad(async () => {
    const capabilities = await window.desktop.health(host.scope)
    const { runtime } = await window.desktop.boot()
    return { runtime, capabilities, at: new Date().toLocaleTimeString('zh-CN') }
  }, String(revision))
  const [copied,report] = useState('')
  const rows = [['chat','新建会话'],['tasks','任务管理'],['controls','管理列表'],['automationDetails','自动化详情'],
    ['worktrees','工作树同步'],['resources','交付物管理'],['projectCreation','创建项目'],['projectDiscussion','项目讨论'],
    ['projectManagement','项目管理'],['projectDeletion','删除项目'],['sessionCleanup','会话清理'],
    ['controlWrite','管理写入'],['localCollaboration','本机会话协作'],['automationOptions','高级调度'],['operationNotifications','操作通知']] as const
  async function copyDiagnosis() {
    if (!value) return
    const capabilities = Object.fromEntries(rows.map(([key]) => [key,!!value.capabilities[key]]))
    try {
      const performance = host.local && value.runtime?.baseline && baseline
        ? baseline.summary(await window.desktop.baseline()) : undefined
      await window.desktop.copy(JSON.stringify({version:value.runtime?.version, mode:value.runtime?.mode,
        buildId:host.local ? value.runtime?.buildId : undefined,capabilities,performance},null,2))
      report(performance?.missing.length ? '已复制，性能样本尚未收齐' : '诊断摘要已复制')
    } catch { report('无法写入剪贴板') }
  }
  return <>
    <div className="group"><section><Activity size={18}/><div><strong>{host.name}</strong>
      <span>{error ? '检查未通过' : !value ? '正在检查' : (host.demo ? '本地演示 · 未连接主机' : '主机已响应') + ' · ' + value.at}</span>
    </div><button disabled={!value && !error} onClick={retry}>重新检查</button></section></div>
    {value ? <><p className="caption">桌面版 {value.runtime?.version} · {host.local ? 'Windows 本机后端' : host.demo ? '预览环境' : '已授权设备'}</p>
      {host.local && value.runtime?.baseline && <p className="caption">本次启动正在采样。切换页面和打开本机会话各 20 次，在已加载至少 1 万条消息的列表中滚动，观察 200 次流式更新。复制诊断可查看样本数及缺项。</p>}
      {host.local && value.runtime?.buildId && <p className="caption">桌面与本机后端构建一致 · {value.runtime.buildId}</p>}
      <div className="session-tools"><button onClick={copyDiagnosis}>复制脱敏诊断</button><span role="status">{copied}</span></div>
      <h3 className="subheading">主机功能</h3><div className="group">
      {rows.map(([k, title]) => <section key={k}>{title}<span>{value.capabilities[k] ? '已提供' : '未提供'}</span></section>)}
    </div><p className="caption">具体操作还需满足主机权限和资源状态。</p></> : <Status error={error}/>}
  </>
}
function WindowsBehavior() {
  const [version, read] = useState(0)
  const [error, failure] = useState('')
  const [busy, lock] = useState(false)
  const { value, error: loadError } = useLoad(() => window.desktop.behavior(), String(version))
  if (!value) return <Status error={loadError} retry={() => read(v => v + 1)}/>
  const options = value.value
  const toggle = (key:keyof typeof options, label:string, disabled = false) =>
    <section><label className="navigation-labels">{label}<input type="checkbox" role="switch" checked={options[key]}
      disabled={disabled || busy} onChange={async e => {
        lock(true); failure('')
        try { await window.desktop.behavior({ ...options, [key]:e.target.checked }); read(v => v + 1) }
        catch (e) { failure(explain(e)) } finally { lock(false) }
      }}/></label></section>
  return <><h3 className="subheading">后台与通知</h3>
    <div className="group">
      {toggle('keepRunning','关闭主窗口后留在系统托盘',!value.tray)}
      <section>本机助手<button type="button" onClick={()=>void window.desktop.openAssistant()
        .catch(e=>failure(explain(e)))}>打开助手</button></section>
      {toggle('assistantShortcut','按 Ctrl + Alt + 空格打开本机助手')}
      {options.assistantShortcut && !value.shortcutRegistered && <p role="status">快捷键不可用或已被占用。可从托盘打开本机助手，释放快捷键后重新启用。</p>}
      {toggle('notifications','应用在后台时发送系统通知',!value.supported)}
      {options.notifications && <>
        {toggle('completed','会话完成')}{toggle('failed','执行失败')}{toggle('waiting','等待回复或受阻')}
        {toggle('sound','播放提示音')}{toggle('preview','在通知中显示会话标题')}
      </>}
    </div>
    <p className="caption">仅通知当前选中设备上已连接的会话。完全退出会停止本机后端。</p>
    {!value.tray && <p role="status">系统托盘不可用，关闭窗口会退出应用。</p>}
    {error && <p role="alert">{error}</p>}
  </>
}
const pages = {
  devices: ['设备接入', Laptop], appearance: ['外观', Palette], engines: ['执行引擎', Cpu],
  usage: ['用量统计', ChartColumn], diagnostics: ['连接检查', Activity],
  roles: ['角色', Users, 'roles'], mcps: ['MCP 服务', Plug, 'mcps'], proxy: ['代理', Network, 'proxy'],
  gateway: ['网关', Waypoints, 'gateway'], memory: ['记忆', Brain, 'memory']
} as const
type SettingsPage = 'account' | keyof typeof pages
const sections = [
  { title:'偏好设置', keys:['engines', 'usage', 'appearance'] },
  { title:'连接', keys:['devices', 'proxy', 'gateway', 'diagnostics'] },
  { title:'管理', keys:['roles', 'mcps', 'memory'] }
] as const
export function Settings({ active, host, theme, change, labels, changeLabels, settingsRequest, archive }: {
  host: Host; theme: Theme; change: (t: Theme) => void; labels: boolean; changeLabels: (value: boolean) => void
  active: boolean; settingsRequest?: { page: 'account' | 'devices' }; archive: () => void
}) {
  const [page, selectPage] = useState<SettingsPage>(settingsRequest?.page ?? 'devices')
  const section = page === 'account' ? undefined : pages[page][2]
  const [revision, bump] = useState(0)
  const [q, search] = useState('')
  const { directory, selected } = useDevices()
  const [disconnect, target] = useState<string>()
  const [failure, fail] = useState('')
  const retry = () => bump(n => n + 1)
  useEffect(() => {
    if (settingsRequest) choose(settingsRequest.page)
  }, [settingsRequest])
  function choose(next:SettingsPage) {
    // A settings search locates a destination. It must not hide the other
    // destinations when the user later expands the shared sidebar.
    selectPage(next)
    search('')
  }
  const term = q.trim().toLocaleLowerCase()
  const matches = (title: string) => title.toLocaleLowerCase().includes(term)
  const heading = page === 'account' ? '我的账号' : pages[page][0]
  return <Panel tab="settings" refresh={page === 'engines' || page === 'diagnostics' ? retry : undefined}
    search={{ label:'搜索设置', value:q, onChange:search }} navigation={
      <div className="scroller categories settings-categories">
        <button className="nav-row settings-account" aria-label="我的账号"
          aria-pressed={page === 'account'} onClick={() => choose('account')}><AccountIdentity/></button>
        {sections.map(group => {
          const keys = group.keys.filter(i => matches(pages[i][0]))
          const archived = group.title === '管理' && matches('归档会话')
          if (!keys.length && !archived) return null
          return <section key={group.title}>
            <h3>{group.title}</h3>
            {keys.map(i => {
              const [name, Icon] = pages[i]
              return <button key={name} aria-pressed={page === i} onClick={() => choose(i)} className="nav-row">
                <Icon size={16}/>{name}</button>
            })}
            {archived && <button className="nav-row" onClick={archive}><Archive size={16}/>归档会话</button>}
          </section>
        })}
        {term && !['我的账号','归档会话',...Object.values(pages).map(([name]) => name)].some(matches) &&
          <p className="no-rows">没有匹配的设置</p>}
      </div>
    }>
    <PageHeading title={heading}/>
    <div className={cn("settings-body", (page === 'engines' || page === 'usage') && "engine-settings")}>
      {page === 'account' && <AccountPage manage={() => choose('devices')}>
        {host.local && <div className="group"><Access scope="cloud"/></div>}
      </AccountPage>}
      <div hidden={page !== 'devices'}>
        {host.local && page === 'devices' && <LocalHost/>}<Pair host={host}/>
        {!host.demo && <><div className="device-actions"><strong>工作台设备</strong></div>
          <DeviceNotice/>
          <div className="group">{directory?.devices.map(d => <section key={d.id}><Monitor size={18}/>
            <div><strong>{d.name}</strong><span>{deviceDetail(d)}</span></div>
            {host.local && d.kind === 'direct' && !d.local && (disconnect === d.scope ? <>
              <button onClick={() => target(undefined)}>取消</button><button onClick={async () => {
                try { await window.desktop.disconnectDevice(d.scope); target(undefined); fail('') } catch (e) { fail(explain(e)) }
              }}>确认断开并清除此设备草稿</button>
            </> : <button onClick={() => target(d.scope)}>断开连接…</button>)}
          </section>)}</div>{failure && <p role="alert">{failure}</p>}</>}
        <CloudDevices account={() => choose('account')}/>
        {host.local && page==='devices' && <DataRoot key={host.scope} active={active}/>}
      </div>
      {page === 'appearance' && <div className="group"><section>主题<div className="segmented">
        {([['system','跟随系统',Monitor],['light','浅色',Sun],['dark','深色',Moon]] as const).map(([value, name, Icon]) =>
          <button key={value} aria-pressed={theme === value} onClick={() => change(value)}><Icon size={14}/>{name}</button>)}
      </div></section>
      <ReadingSettings/>
      {host.local && !host.demo && <ComparisonSettings/>}
      <section><label className="navigation-labels">显示导航文字<input type="checkbox" role="switch" checked={labels}
        onChange={e => changeLabels(e.target.checked)}/></label></section></div>}
      {(page === 'engines' || page === 'usage' || section) && <DeviceSettings key={host.scope} {...{ active, host, revision, retry, section }} usage={page === 'usage'}/>}
      {host.local && page === 'appearance' && <WindowsBehavior/>}
      {page === 'diagnostics' && <>
        <DeviceNotice/>
        {selected.filter(d => d.kind !== 'projects' && d.online).map(d =>
          <Diagnostics key={d.scope} host={d} {...{ revision, retry }}/>)}
      </>}
    </div>
  </Panel>
}
