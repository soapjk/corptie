import { WindowsUpdates } from './WindowsUpdates'
import { uiText, uiLanguage, type UiLanguage } from '../../../bridge/locale'
import { SshSettings } from './SshSettings'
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
    <h3 className="subheading">{uiText("局域网配对", "Pair over LAN")}</h3>
    <div className="group">
      {!host.local && <section><Laptop size={21}/><div><strong>{host.name}</strong>
        <span>{host.demo ? uiText('示例数据仅在本次运行期间保留，不会请求模型。', "Sample data lasts until exit. No model calls are made.") : uiText('已配对 · 本次运行有效', "Paired · Until exit")}</span></div>
        {!host.demo && <button disabled={busy} onClick={() => run(() => window.desktop.disconnect())}>{uiText("断开连接", "Disconnect")}</button>}
      </section>}
      {(host.demo || host.local) && <section><QrCode size={21}/><div><strong>{pending ? uiText('等待 Mac 批准', "Waiting for Mac approval") : uiText('从 Mac 添加设备', "Add a device from Mac")}</strong>
        <span>{pending ? uiText('请在 ', "On ") + pending + uiText(' 批准 Corptie Desktop，然后点击连接。', " approve Corptie Desktop, then click Connect.") :
          uiText('在 Mac 的设备设置中选择「局域网配对 → 配对新设备」，只导入自己设备生成的二维码截图。', "In Mac device settings choose LAN pairing → Pair new device. Only import QR screenshots from your devices.")}</span></div>
        {pending && <button disabled={busy} onClick={() => run(async () => { await window.desktop.cancelPair(); wait('') })}>{uiText("重新选择", "Choose again")}</button>}
        <button disabled={busy} className="primary" onClick={() => pending ? run(async () => { await window.desktop.connect(); wait(''); show(uiText('已连接，可在设备选择器中查看。', "Connected. Find it in the device selector.")) }) : run(claim)}>
          {busy ? uiText('请稍候', "Please wait") : pending ? uiText('连接', "Connect") : uiText('导入二维码', "Import QR code")}</button>
      </section>}
    </div>
    {notice && <p className="warning" role="alert">{notice}</p>}
    <p className="caption">{uiText("配对信息只在本机处理。退出应用后需重新配对。断开配对会关闭会话悬浮窗并清空此主机的草稿，请先保留未发送内容。", "Pairing is handled locally and expires on exit. Disconnecting closes floating windows and clears drafts for this host. Save unsent content first.")}</p>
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
        <Popover.Trigger className="device-trigger" aria-label={uiText("目标设备", "Target device")} title={target?.name} disabled={locked || !devices.length}>
          <Monitor size={15}/><span className="clip">{target?.name ?? uiText('选择设备', "Select device")}</span><ChevronDown size={13}/>
        </Popover.Trigger>
        <Popover.Portal><Popover.Positioner align="end" sideOffset={5} className="toolbar-layer">
          <Popover.Popup className="toolbar-popup device-picker" aria-label={uiText("选择设备", "Select device")}>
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
    {locked && <p className="caption">{uiText("请先保存或放弃修改，再切换设备。", "Save or discard changes before switching devices.")}</p>}
    {usage && <TokenUsage active={active} device={target} issue={issue}/>}
    {section && (target ? <Preferences key={target.scope + section} host={target} {...{ section, revision, retry }}/> :
      <p className="caption" role="status">{devices.length ? uiText("请选择目标设备。", "Select a device.") : uiText("没有可操作的设备。", "No available devices.")}</p>)}
    {((!section && !usage) || locked) && <div hidden={usage || !!section}>
      {target && (target.online || target.demo) ? <Engines key={target.scope} host={target} {...{ revision, retry, lock }}/> :
        <p className="caption">{uiText("所选设备未连接或授权已失效。", "Selected device offline or authorization expired.")}</p>}
    </div>}
  </>
}
function Engines({ revision, retry, host, lock }: { revision: number; retry: () => void; host: Host; lock: (value: boolean) => void }) {
  const [selected,select] = useState<string>()
  const { value, error } = useLoad(() => window.desktop.engines(host.scope), host.scope + revision)
  const { save, notice, busy } = useWrite({ host, revision, retry })
  return <>
    {host.local && <CodexAccounts changed={retry}/>}
    <p className="caption">{uiText("当前设备 ·", "Current device ·")} {host.name}</p>
    {!value ? <Status error={error} retry={retry}/> : <div className="group">
      {value.length === 0 && <section>{uiText("主机没有可用引擎", "No engines on host")}</section>}
      {value.map(p => <section key={p.id}><Cpu size={18}/><div><strong>{p.name}{p.current && uiText(' · 默认', " · Default")}</strong>
        <span>{p.controlled ? uiText('托管程序', "Managed program") : uiText('主机配置', "Host settings")} · {p.effective ? uiText('程序就绪', "Program ready") : uiText('未检测到生效的程序', "No active program detected")}</span>
      </div>{!host.demo && <button disabled={busy} onClick={()=>select(p.id)}>{uiText("程序与账号", "Programs and accounts")}</button>}<label>{p.enabled ? uiText('已启用', "Enabled") : uiText('未启用', "Disabled")} <input type="checkbox" role="switch" aria-label={p.name}
        checked={p.enabled} disabled={busy || host.demo || host.readOnly || !host.online}
        onChange={e => void save({ op: 'engine', id: p.id, enabled: e.target.checked })}/></label></section>)}
    </div>}
    {notice}
    {selected && value?.map(p=>p.id === selected && <EngineOptions key={host.scope+'/'+p.id} id={p.id} host={host} enabled={p.enabled}
      close={changed=>{select(undefined); if(changed) retry()}}/>)}
    {!host.demo && <EngineDefaults host={host} revision={revision} lock={lock}/>}
    <p className="caption">{host.demo ? uiText('本地演示仅展示示例引擎。', "Local demo shows sample engines only.") : uiText('程序和账号由主机管理。新建会话时可选择已启用的引擎。', "The host manages programs and accounts. Choose an enabled engine when creating a session.")}</p>
  </>
}
function Diagnostics({ revision, retry, host }: { revision: number; retry: () => void; host: Host }) {
  const { value, error } = useLoad(async () => {
    const capabilities = await window.desktop.health(host.scope)
    const { runtime } = await window.desktop.boot()
    return { runtime, capabilities, at: new Date().toLocaleTimeString(uiLanguage) }
  }, String(revision))
  const [copied,report] = useState('')
  const rows = [['chat',uiText('新建会话', "New Session")],['tasks',uiText('任务管理', "Task management")],['controls',uiText('管理列表', "Management lists")],['automationDetails',uiText('自动化详情', "Automation details")],
    ['worktrees',uiText('工作树同步', "Worktree sync")],['resources',uiText('交付物管理', "Manage artifacts")],['projectCreation',uiText('创建项目', "Create Project")],['projectDiscussion',uiText('项目讨论', "Project discussion")],
    ['projectManagement',uiText('项目管理', "Manage projects")],['projectDeletion',uiText('删除项目', "Delete Project")],['sessionCleanup',uiText('会话清理', "Session cleanup")],
    ['controlWrite',uiText('管理写入', "Management writes")],['localCollaboration',uiText('本机会话协作', "Local collaboration")],['automationOptions',uiText('高级调度', "Advanced scheduling")],['operationNotifications',uiText('操作通知', "Operation notifications")]] as const
  async function copyDiagnosis() {
    if (!value) return
    const capabilities = Object.fromEntries(rows.map(([key]) => [key,!!value.capabilities[key]]))
    try {
      const performance = host.local && value.runtime?.baseline && baseline
        ? baseline.summary(await window.desktop.baseline()) : undefined
      await window.desktop.copy(JSON.stringify({version:value.runtime?.version, mode:value.runtime?.mode,
        buildId:host.local ? value.runtime?.buildId : undefined,capabilities,performance},null,2))
      report(performance?.missing.length ? uiText('已复制，性能样本尚未收齐', "Copied. More performance samples needed") : uiText('诊断摘要已复制', "Diagnostic summary copied"))
    } catch { report(uiText('无法写入剪贴板', "Cannot write to clipboard")) }
  }
  return <>
    <div className="group"><section><Activity size={18}/><div><strong>{host.name}</strong>
      <span>{error ? uiText('检查未通过', "Check failed") : !value ? uiText('正在检查', "Checking") : (host.demo ? uiText('本地演示 · 未连接主机', "Local demo · No host") : uiText('主机已响应', "Host responded")) + ' · ' + value.at}</span>
    </div><button disabled={!value && !error} onClick={retry}>{uiText("重新检查", "Check again")}</button></section></div>
    {value ? <><p className="caption">{uiText("桌面版", "Desktop")} {value.runtime?.version} · {host.local ? uiText('Windows 本机后端', "Local Windows backend") : host.demo ? uiText('预览环境', "Preview") : uiText('已授权设备', "Authorized device")}</p>
      {host.local && value.runtime?.baseline && <p className="caption">{uiText("本次启动正在采样。切换页面和打开本机会话各 20 次，在已加载至少 1 万条消息的列表中滚动，观察 200 次流式更新。复制诊断可查看样本数及缺项。", "Sampling is enabled. Switch pages and open local sessions 20 times each. Scroll through at least 10,000 loaded messages and observe 200 streaming updates. Copy diagnostics to see counts and missing samples.")}</p>}
      {host.local && value.runtime?.buildId && <p className="caption">{uiText("桌面与本机后端构建一致 ·", "Desktop and backend builds match ·")} {value.runtime.buildId}</p>}
      <div className="session-tools"><button onClick={copyDiagnosis}>{uiText("复制脱敏诊断", "Copy redacted diagnostics")}</button><span role="status">{copied}</span></div>
      <h3 className="subheading">{uiText("主机功能", "Host capabilities")}</h3><div className="group">
      {rows.map(([k, title]) => <section key={k}>{title}<span>{value.capabilities[k] ? uiText('已提供', "Available") : uiText('未提供', "Unavailable")}</span></section>)}
    </div><p className="caption">{uiText("具体操作还需满足主机权限和资源状态。", "Actions also depend on host permissions and resource state.")}</p></> : <Status error={error}/>}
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
  return <><h3 className="subheading">{uiText("后台与通知", "Background and notifications")}</h3>
    <div className="group">
      {toggle('keepRunning',uiText('关闭主窗口后留在系统托盘', "Keep in tray when closing the main window"),!value.tray)}
      <section>{uiText("本机助手", "Local assistant")}<button type="button" onClick={()=>void window.desktop.openAssistant()
        .catch(e=>failure(explain(e)))}>{uiText("打开助手", "Open assistant")}</button></section>
      {toggle('assistantShortcut',uiText('按 Ctrl + Alt + 空格打开本机助手', "Open local assistant with Ctrl + Alt + Space"))}
      {options.assistantShortcut && !value.shortcutRegistered && <p role="status">{uiText("快捷键不可用或已被占用。可从托盘打开本机助手，释放快捷键后重新启用。", "Shortcut unavailable or in use. Open the assistant from the tray and re-enable when available.")}</p>}
      {toggle('notifications',uiText('应用在后台时发送系统通知', "Show system notifications in background"),!value.supported)}
      {options.notifications && <>
        {toggle('completed',uiText('会话完成', "Session complete"))}{toggle('failed',uiText('执行失败', "Execution Failed"))}{toggle('waiting',uiText('等待回复或受阻', "Waiting or blocked"))}
        {toggle('sound',uiText('播放提示音', "Play sound"))}{toggle('preview',uiText('在通知中显示会话标题', "Show session title in notifications"))}
      </>}
    </div>
    <p className="caption">{uiText("仅通知当前选中设备上已连接的会话。完全退出会停止本机后端。", "Only connected sessions on selected devices send notifications. Quitting stops the local backend.")}</p>
    {!value.tray && <p role="status">{uiText("系统托盘不可用，关闭窗口会退出应用。", "Tray unavailable. Closing the window quits the app.")}</p>}
    {error && <p role="alert">{error}</p>}
  </>
}
const pages = {
  devices: [uiText('设备接入', "Device Access"), Laptop], appearance: [uiText('外观', "Appearance"), Palette], engines: [uiText('执行引擎', "Provider"), Cpu],
  usage: [uiText('用量统计', "Token usage"), ChartColumn], diagnostics: [uiText('连接检查', "Connection check"), Activity],
  roles: [uiText('角色', "Roles"), Users, 'roles'], mcps: [uiText('MCP 服务', "MCP services"), Plug, 'mcps'], proxy: [uiText('代理', "Proxy"), Network, 'proxy'],
  gateway: [uiText('网关', "Gateway"), Waypoints, 'gateway'], memory: [uiText('记忆', "Memory"), Brain, 'memory']
} as const
type SettingsPage = 'account' | keyof typeof pages
const sections = [
  { title:uiText('偏好设置', "Preferences"), keys:['engines', 'usage', 'appearance'] },
  { title:uiText('连接', "Connect"), keys:['devices', 'proxy', 'gateway', 'diagnostics'] },
  { title:uiText('管理', "Manage"), keys:['roles', 'mcps', 'memory'] }
] as const
function LanguageSetting() {
  const [value,set]=useState<UiLanguage>()
  const [error,fail]=useState(false)
  const [busy,wait]=useState(false)
  useEffect(()=>{void window.desktop.language().then(set,()=>fail(true))},[])
  async function change(value:UiLanguage) {
    wait(true); fail(false)
    try {set(await window.desktop.language(value))} catch {fail(true)} finally {wait(false)}
  }
  return <section>
    <div><strong>{uiText("界面语言", "Language")}</strong>
      {value && value!==uiLanguage && <span role="status">{uiText("下次完全退出并重新打开后生效。请先保存草稿。", "Save your drafts. Fully quit and reopen the app to apply the language.")}</span>}
      {error && <span role="alert">{uiText("无法保存语言设置。", "Cannot save the language preference.")}</span>}
    </div>
    <div role="group" aria-label={uiText("界面语言", "Language")} className="segmented">
      <button disabled={busy} aria-pressed={value==='zh-CN'} onClick={()=>void change('zh-CN')}>简体中文</button>
      <button disabled={busy} aria-pressed={value==='en'} onClick={()=>void change('en')}>English</button>
    </div>
  </section>
}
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
  const heading = page === 'account' ? uiText('我的账号', "My account") : pages[page][0]
  return <Panel tab="settings" refresh={page === 'engines' || page === 'diagnostics' ? retry : undefined}
    search={{ label:uiText('搜索设置', "Search settings"), value:q, onChange:search }} navigation={
      <div className="scroller categories settings-categories">
        <button className="nav-row settings-account" aria-label={uiText("我的账号", "My account")}
          aria-pressed={page === 'account'} onClick={() => choose('account')}><AccountIdentity/></button>
        {sections.map(group => {
          const keys = group.keys.filter(i => matches(pages[i][0]))
          const archived = group.title === uiText('管理', "Manage") && matches(uiText('归档会话', "Archive Session"))
          if (!keys.length && !archived) return null
          return <section key={group.title}>
            <h3>{group.title}</h3>
            {keys.map(i => {
              const [name, Icon] = pages[i]
              return <button key={name} aria-pressed={page === i} onClick={() => choose(i)} className="nav-row">
                <Icon size={16}/>{name}</button>
            })}
            {archived && <button className="nav-row" onClick={archive}><Archive size={16}/>{uiText("归档会话", "Archive Session")}</button>}
          </section>
        })}
        {term && ![uiText('我的账号', "My account"),uiText('归档会话', "Archive Session"),...Object.values(pages).map(([name]) => name)].some(matches) &&
          <p className="no-rows">{uiText("没有匹配的设置", "No matching settings")}</p>}
      </div>
    }>
    <PageHeading title={heading}/>
    <div className={cn("settings-body", (page === 'engines' || page === 'usage') && "engine-settings")}>
      {page === 'account' && <AccountPage manage={() => choose('devices')}>
        {host.local && <div className="group"><Access scope="cloud"/></div>}
      </AccountPage>}
      <div hidden={page !== 'devices'}>
        {host.local && page === 'devices' && <LocalHost/>}<Pair host={host}/>
        {!host.demo && <><div className="device-actions"><strong>{uiText("工作台设备", "Workspace devices")}</strong></div>
          <DeviceNotice/>
          <div className="group">{directory?.devices.map(d => <section key={d.id}><Monitor size={18}/>
            <div><strong>{d.name}</strong><span>{deviceDetail(d)}</span></div>
            {host.local && d.kind === 'direct' && !d.local && (disconnect === d.scope ? <>
              <button onClick={() => target(undefined)}>{uiText("取消", "Cancel")}</button><button onClick={async () => {
                try { await window.desktop.disconnectDevice(d.scope); target(undefined); fail('') } catch (e) { fail(explain(e)) }
              }}>{uiText("确认断开并清除此设备草稿", "Disconnect and clear drafts for this device")}</button>
            </> : <button onClick={() => target(d.scope)}>{uiText("断开连接…", "Disconnect…")}</button>)}
          </section>)}</div>{failure && <p role="alert">{failure}</p>}</>}
        {host.local && host.desktopSsh && page==='devices' && <SshSettings key={host.scope} scope={host.scope}/>}
        <CloudDevices account={() => choose('account')}/>
        {host.local && page==='devices' && <DataRoot key={host.scope} active={active}/>}
      </div>
      {page === 'appearance' && <div className="group"><section>{uiText("主题", "Theme")}<div className="segmented">
        {([['system',uiText('跟随系统', "System"),Monitor],['light',uiText('浅色', "Light"),Sun],['dark',uiText('深色', "Dark"),Moon]] as const).map(([value, name, Icon]) =>
          <button key={value} aria-pressed={theme === value} onClick={() => change(value)}><Icon size={14}/>{name}</button>)}
      </div></section>
      <LanguageSetting/>
      <ReadingSettings/>
      {host.local && !host.demo && <ComparisonSettings/>}
      <section><label className="navigation-labels">{uiText("显示导航文字", "Show navigation labels")}<input type="checkbox" role="switch" checked={labels}
        onChange={e => changeLabels(e.target.checked)}/></label></section></div>}
      {(page === 'engines' || page === 'usage' || section) && <DeviceSettings key={host.scope} {...{ active, host, revision, retry, section }} usage={page === 'usage'}/>}
      {host.local && page === 'appearance' && <WindowsBehavior/>}
      {page === 'diagnostics' && <>
        {host.local && !host.demo && <WindowsUpdates/>}
        <DeviceNotice/>
        {selected.filter(d => d.kind !== 'projects' && d.online).map(d =>
          <Diagnostics key={d.scope} host={d} {...{ revision, retry }}/>)}
      </>}
    </div>
  </Panel>
}
