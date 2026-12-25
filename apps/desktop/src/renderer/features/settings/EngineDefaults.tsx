import { useEffect, useState } from 'react'
import type { Host } from '../../../bridge/api'
import type { CreationDefaults, BudgetDefaults, FoundationDefaults, PreferenceAction, PreferenceReply } from '../../../main/preferences'
import { explain, Status } from '../../ui/common'

type Group = 'creation' | 'budget' | 'foundation'
type Choice = CreationDefaults['permissions']
type Model = Omit<CreationDefaults['value'], 'scenes'>
const names = { chat: '聊天会话', task: '普通任务会话', childTask: '子任务会话', shadow: '影子任务会话',
  projectChat: '项目讨论会话', temporaryProcessing: '临时处理会话' }
type Scene = keyof typeof names
const scenes = Object.keys(names) as Scene[]
function permission(sandbox: string): Choice {
  if (sandbox === 'danger-full-access') return { sandbox, approvalPolicy: 'never' }
  return { sandbox: sandbox === 'read-only' ? sandbox : 'workspace-write', approvalPolicy: 'on-request' }
}
function Permissions({ value, scene, change }: { value?: Choice; scene?: string; change: (value: string) => void }) {
  return <select aria-label={(scene ?? '设备默认') + '权限'} value={value?.sandbox ?? ''} onChange={e => change(e.target.value)}>
    {scene && <option value="">设备默认权限</option>}
    <option value="read-only">只读</option><option value="workspace-write">工作区可写</option>
    <option value="danger-full-access">完全访问</option>
  </select>
}

function Models({ host, settings, selection, change, background = false }: {
  host: Host; settings: CreationDefaults; selection: Model; change: (next: Model) => void; background?: boolean
}) {
  const [catalog, show] = useState<CreationDefaults>()
  const [error, fail] = useState('')
  const id = selection.providerId
  const provider = settings.providers.find(p => p.id === id)
  const loaded = catalog?.selectedProviderId === id ? catalog : undefined
  const model = loaded?.models.find(m => m.id === selection.model)
  useEffect(() => { fail('') }, [id])
  async function load() {
    if (!id || loaded) return
    try {
      const { creation } = await window.desktop.preferences(host.scope, { op: 'creation', providerId: id })
      if (!creation || creation.modelError) throw Error('MODEL_CATALOG_UNAVAILABLE')
      show(creation)
    } catch (e) { fail(explain(e)) }
  }
  return <>
    <select aria-label="Provider" value={id ?? ''} onChange={e => change({ providerId: e.target.value || null })}>
      <option value="">{background ? '请选择引擎' : '默认引擎'}</option>
      {settings.providers.filter(p => !background || p.supportsBackground).map(p =>
        <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}
    </select>
    {provider?.supportsModels && (!loaded ?
      <button type="button" onClick={load}>{selection.model || '选择模型'} · {selection.reasoningLevel || '默认推理'}</button> :
      <><select aria-label="模型" value={selection.model ?? ''} onChange={e => change({ providerId: id, model: e.target.value || null })}>
        <option value="">引擎默认模型</option>
        {selection.model && !model && <option disabled value={selection.model}>{selection.model} · 已不可用</option>}
        {loaded.models.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}
      </select>
      {model && provider.supportsReasoning && <select aria-label="推理强度" value={selection.reasoningLevel ?? ''}
        onChange={e => change({ ...selection, reasoningLevel: e.target.value || null })}>
        <option value="">默认推理</option>{model.reasoningLevels.map(r => <option key={r}>{r}</option>)}
      </select>}
      {!background && model && provider.supportsServiceTier && <select aria-label="服务等级" value={selection.serviceTier ?? 'default'}
        onChange={e => change({ ...selection, serviceTier: e.target.value as Model['serviceTier'] })}>
        <option value="default">标准</option>{model.serviceTiers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>}</>)}
    {error && <span role="alert">{error}</span>}
  </>
}

function Creation({ host, data, change }: { host: Host; data: CreationDefaults; change: (value: CreationDefaults) => void }) {
  const { scenes: saved = {}, ...task } = data.value
  function update(scene: Scene, next: Model) {
    if (scene !== 'task') return change({ ...data, value: { ...task, scenes: { ...saved, [scene]: next } } })
    change({ ...data, value: { ...next, scenes: { chat: task, childTask: task, projectChat: task, temporaryProcessing: task, ...saved } } })
  }
  return <>
    <section>设备默认权限<Permissions value={data.permissions} change={v => change({ ...data, permissions: permission(v) })}/></section>
    {scenes.map(scene => {
      const selection: Model = scene === 'task' ? task : saved[scene] ?? (scene === 'shadow' ? {} : task)
      const provider = data.providers.find(p => p.id === (selection.providerId || data.defaultProviderId))
      return <section key={scene} aria-label={names[scene]}>
        <strong>{names[scene]}</strong>
        <Models host={host} settings={data} selection={selection} change={next => update(scene, next)}/>
        {scene === 'shadow' ? <span>未单独选择引擎时跟随主会话，权限始终跟随主会话</span> :
          provider?.supportsPermissions || data.permissionOverrides[scene] ?
            <Permissions scene={names[scene]} value={data.permissionOverrides[scene]} change={v => {
              const overrides = { ...data.permissionOverrides }
              if (v) overrides[scene] = permission(v)
              else delete overrides[scene]
              change({ ...data, permissionOverrides: overrides })
            }}/> : <span>引擎不支持权限设置</span>}
      </section>
    })}
  </>
}

export function EngineDefaults({ host, revision, lock }: { host: Host; revision: number; lock: (value: boolean) => void }) {
  const [creation, setCreation] = useState<CreationDefaults>()
  const [budget, setBudget] = useState<BudgetDefaults>()
  const [baseline, initial] = useState<{ enabled: boolean; limit: number }>()
  const [foundation, setFoundation] = useState<FoundationDefaults>()
  const [secret, key] = useState<string>()
  const [dirty, edit] = useState<Group>()
  const [busy, wait] = useState(false)
  const [notice, report] = useState('')
  const [errors, errorsFor] = useState<Partial<Record<Group, string>>>({})
  const [refresh, reload] = useState(0)
  useEffect(() => { lock(!!dirty || busy); return () => lock(false) }, [dirty, busy, lock])
  function accept(data: PreferenceReply) {
    if (data.creation) setCreation(data.creation)
    if (data.budget) { setBudget(data.budget); initial({ enabled: data.budget.enabled, limit: data.budget.limit }) }
    if (data.foundation) { setFoundation(data.foundation); key(undefined) }
  }
  useEffect(() => {
    if (dirty || busy) return
    let live = true
    setCreation(undefined); setBudget(undefined); setFoundation(undefined)
    for (const op of ['creation','budget','foundation'] as const) {
      window.desktop.preferences(host.scope, { op }).then(result => {
        if (live) { accept(result); errorsFor(e => ({ ...e, [op]: undefined })) }
      }, error => { if (live) errorsFor(e => ({ ...e, [op]: explain(error) })) })
    }
    return () => { live = false }
  }, [host.scope, refresh, revision])
  function start(section: Group) { edit(section); report('') }
  function disabled(section: Group) {
    return busy || host.readOnly || (!!dirty && dirty !== section)
  }
  async function save() {
    let action: PreferenceAction
    if (dirty === 'creation' && creation) {
      const { revision, permissions, permissionOverrides, value } = creation
      action = { op: 'saveCreation', revision, permissions, permissionOverrides, value }
    } else if (dirty === 'budget' && budget && baseline) {
      action = { op: 'saveBudget', enabled: budget.enabled, limit: budget.limit, before: baseline }
    } else if (dirty === 'foundation' && foundation) {
      const { hasApiKey, ...value } = foundation.value
      action = { op: 'saveFoundation', revision: foundation.revision, value, apiKey: secret }
    } else return
    wait(true)
    try {
      const next = await window.desktop.preferences(host.scope, action)
      accept(next)
      edit(undefined)
      report('已保存到 ' + host.name + (next.foundation?.refreshFailed ? '，部分后台任务未能刷新' : ''))
    } catch (e) { report(explain(e) + ' 已保留修改。') } finally { wait(false) }
  }
  const bg = foundation?.value
  function background(fields: Partial<FoundationDefaults['value']>) {
    if (!foundation) return
    start('foundation')
    setFoundation({ ...foundation, value: { ...foundation.value, ...fields } })
  }
  return <div className="engine-defaults">
    <h3 className="subheading">新会话默认模型与权限</h3>
    {creation ? <fieldset className="group" disabled={disabled('creation') || creation.readOnly}>
      <Creation host={host} data={creation} change={data => { start('creation'); setCreation(data) }}/>
    </fieldset> : <Status error={errors.creation}/>}
    <h3 className="subheading">指令验证预算</h3>
    {budget ? <fieldset className="group" disabled={disabled('budget') || budget.readOnly}><section>
      <label>启用验证预算 <input type="checkbox" role="switch" checked={budget.enabled} onChange={e => {
        start('budget'); setBudget({ ...budget, enabled: e.target.checked })
      }}/></label>
      <label>默认次数 <input type="number" min={1} max={100} value={budget.limit} disabled={!budget.enabled}
        onChange={e => { start('budget'); setBudget({ ...budget, limit: Number(e.target.value) }) }}/></label>
      <span>只影响新建预算</span>
    </section></fieldset> : <Status error={errors.budget}/>}
    <h3 className="subheading">底层能力模型</h3>
    {foundation && bg ? <fieldset className="group" disabled={disabled('foundation') || foundation.readOnly}>
      <section><select aria-label="模型来源" value={bg.mode} onChange={e => {
        key(undefined); background({ mode: e.target.value as typeof bg.mode, model: '', reasoning: '' })
      }}>
        <option value="default">默认引擎</option><option value="provider">指定引擎</option>
        <option value="api" disabled={!foundation.canEditAPI}>第三方 API</option>
      </select>
      {bg.mode === 'provider' && creation && <Models background host={host} settings={creation}
        selection={{ providerId: bg.providerId, model: bg.model, reasoningLevel: bg.reasoning }}
        change={v => background({ providerId: v.providerId ?? '', model: v.model ?? '', reasoning: v.reasoningLevel ?? '' })}/>}
      {bg.mode === 'api' && foundation.canEditAPI && <>
        <label>API 地址 <input value={bg.baseURL} onChange={e => background({ baseURL: e.target.value })}/></label>
        <label>模型 ID <input value={bg.model} onChange={e => background({ model: e.target.value })}/></label>
        <label>推理强度 <input value={bg.reasoning} onChange={e => background({ reasoning: e.target.value })}/></label>
        <label>密钥 <input type="password" autoComplete="new-password" value={secret ?? ''} placeholder={bg.hasApiKey ? '已保存' : '可选'}
          onChange={e => { start('foundation'); key(e.target.value || undefined) }}/></label>
        {bg.hasApiKey && <button onClick={() => { start('foundation'); key('') }}>{secret === '' ? '保存时清除密钥' : '清除密钥'}</button>}
        <span>后台任务文本将发送到此地址。更换地址会清除原密钥，除非输入新密钥。</span>
      </>}
      {bg.mode === 'api' && !foundation.canEditAPI && <span>当前授权不能编辑第三方 API。</span>}
      </section>
    </fieldset> : <Status error={errors.foundation}/>}
    {dirty && <section className="device-actions"><button className="primary" disabled={busy} onClick={save}>保存到 {host.name}</button>
      <button disabled={busy} onClick={() => { key(undefined); edit(undefined); reload(n => n + 1); report('') }}>放弃并重新读取</button></section>}
    {notice && <p className="caption" role="status">{notice}</p>}
  </div>
}
