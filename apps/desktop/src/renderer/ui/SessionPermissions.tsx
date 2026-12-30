import type { Sandbox } from '../../bridge/api'

export const sandboxes = { 'read-only':'只读', 'workspace-write':'工作区写入', 'danger-full-access':'完全访问' }
export const policies = { 'on-request':'按需询问', 'ask-risky':'高风险时询问', 'on-failure':'失败时询问', never:'不询问' }
export function permission(sandbox: Sandbox) {
  return {sandbox,approvalPolicy:sandbox === 'danger-full-access' ? 'never' as const : 'on-request' as const}
}

export function SandboxOptions({ value, change, initial = false }: {
  value?:Sandbox; change:(value:Sandbox | undefined)=>void; initial?:boolean
}) {
  return <div className="segmented" role="group" aria-label={initial ? '初始权限' : '文件访问权限'}>
    {initial && <button type="button" aria-pressed={!value} onClick={()=>change(undefined)}>设备默认</button>}
    {(Object.keys(sandboxes) as Sandbox[]).map(key=>
      <button type="button" key={key} aria-pressed={key===value} onClick={()=>change(key)}>{sandboxes[key]}</button>)}
  </div>
}
