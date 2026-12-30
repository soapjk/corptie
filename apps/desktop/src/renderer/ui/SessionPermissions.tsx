import { uiText } from '../../bridge/locale'
import type { Sandbox } from '../../bridge/api'

export const sandboxes = { 'read-only':uiText('只读', "Read Only"), 'workspace-write':uiText('工作区写入', "Workspace write"), 'danger-full-access':uiText('完全访问', "Full Access") }
export const policies = { 'on-request':uiText('按需询问', "On request"), 'ask-risky':uiText('高风险时询问', "Ask for high risk"), 'on-failure':uiText('失败时询问', "Ask on failure"), never:uiText('不询问', "Never ask") }
export function permission(sandbox: Sandbox) {
  return {sandbox,approvalPolicy:sandbox === 'danger-full-access' ? 'never' as const : 'on-request' as const}
}

export function SandboxOptions({ value, change, initial = false }: {
  value?:Sandbox; change:(value:Sandbox | undefined)=>void; initial?:boolean
}) {
  return <div className="segmented" role="group" aria-label={initial ? uiText('初始权限', "Initial permissions") : uiText('文件访问权限', "File access")}>
    {initial && <button type="button" aria-pressed={!value} onClick={()=>change(undefined)}>{uiText("设备默认", "Device default")}</button>}
    {(Object.keys(sandboxes) as Sandbox[]).map(key=>
      <button type="button" key={key} aria-pressed={key===value} onClick={()=>change(key)}>{sandboxes[key]}</button>)}
  </div>
}
