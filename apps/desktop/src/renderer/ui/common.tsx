import { memo, useMemo, useEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes } from 'react'
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { Dialog } from '@base-ui/react/dialog'
import { MessageCircle, Minus, Plus, Search, X } from 'lucide-react'
import type { Project } from '../../bridge/api'
import { rawID } from '../../bridge/devices'
import { initials, avatarBackground } from './avatar'

export const cn = (...values: ClassValue[]) => twMerge(clsx(values))
export function IconButton({ label, children, className, ...attrs }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className={cn('icon', className)} aria-label={label} title={label} {...attrs}>{children}</button>
}
export function Lights() {
  return <div className="lights">
    {([['close','关闭', X], ['minimize','最小化', Minus], ['maximize','最大化或还原', Plus]] as const).map(([op,title,Icon]) =>
      <IconButton key={op} label={title} className={op} onClick={() => void window.desktop.windowAction(op)}><Icon/></IconButton>)}
  </div>
}
export const Avatar = memo(function Avatar({ seed, name, url }: { seed: string; name: string; url?: string }) {
  const [failed, setFailed] = useState<string>()
  const background = useMemo(() => avatarBackground(seed), [seed])
  return url && url !== failed ? <img alt="" loading="lazy" decoding="async" draggable={false} src={url}
    onError={() => setFailed(url)}/> : <span aria-hidden="true" className="initials" style={{ background }}>{initials(name)}</span>
})
export const Badge = memo(function Badge({ project, small = false }: { project: Project; small?: boolean }) {
  return <span className={cn('badge', small && 'small')} aria-hidden="true">
    {project.id ? <Avatar seed={rawID(project.id)} name={project.name} url={project.icon}/> : <MessageCircle size={small ? 12 : 16}/>}
  </span>
})
export function Field({ value, onChange, label = '搜索', autoFocus = false }:
  { value: string; onChange: (next: string) => void; label?: string; autoFocus?: boolean }) {
  return <label className="filter"><Search size={14}/><input type="search" maxLength={200}
    autoFocus={autoFocus} placeholder={label} aria-label={label} value={value} onChange={e => onChange(e.target.value)}/></label>
}
export function Modal({ label, close, children }: { label: string; close: () => void; children: ReactNode }) {
  return <Dialog.Root open onOpenChange={open => { if (!open) close() }}><Dialog.Portal>
    <Dialog.Backdrop className="shade"/><Dialog.Popup className="modal" aria-describedby={undefined}>
      <header><Dialog.Title>{label}</Dialog.Title><IconButton label="关闭面板" onClick={close}><X/></IconButton></header>
      {children}
    </Dialog.Popup></Dialog.Portal></Dialog.Root>
}
export function useLoad<T>(load: (isCurrent: () => boolean) => Promise<T>, key: string) {
  const [state, set] = useState<{ key: string; value?: T; error?: string }>()
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    let valid = true
    latest.current(() => valid).then(value => { if (valid) set({ key, value }) },
      e => { if (valid) set({ key, error: explain(e) }) })
    return () => { valid = false }
  }, [key])
  return state?.key === key ? state : { value: undefined, error: undefined }
}
export function explain(error: unknown) {
  const messages: Record<string, string> = {
    SETTINGS_CHANGED: '设备上的设置已更改，请放弃修改并重新读取。', SETTINGS_TARGET_CHANGED: '所选设备已变化，请重新选择。',
    INVALID_FOUNDATION_SETTINGS: '请检查模型和 API 地址。', PERMISSIONS_UNAVAILABLE: '当前引擎不支持权限设置。',
    WORKSPACE_FILES_DENIED: '当前连接无法读取工作区文件，请检查连接和主机状态。',
    WORKSPACE_FILE_UNAVAILABLE: '工作区或文件不可用。', WORKSPACE_FILE_CHANGED: '工作区或文件已变化，请重新打开。',
    WORKSPACE_FILE_TOO_LARGE: '文件超过 4 MiB 查看上限。', RESOURCE_NOT_AVAILABLE: '附件不存在或当前会话无权读取。',
    MODEL_CATALOG_UNAVAILABLE: '设备上的模型目录暂不可用。',
    CODEX_LOGIN_FAILED: 'Codex 登录未完成，请确认浏览器授权结果。', CODEX_LOGIN_PENDING: '已有登录在进行中。',
    CODEX_ACCOUNT_BUSY: '请先结束此账号正在执行的任务。', INVALID_LOGIN_URL: '登录地址未通过验证。',
    CLOUD_SIGN_IN: '请先登录 Corptie Cloud 账号。', CLOUD_STORAGE: '无法使用 Windows 凭据保护，请检查系统账号。',
    CLOUD_NO_PEERS: '请先在 Mac、iPhone 或 iPad 登录同一 Corptie 账号，再授权访问。',
    SSH_SETUP_FAILED: '请确认 Windows OpenSSH Server 已运行，选择本地 NTFS 目录，并允许首次注册。',
    INVALID_DIRECTORY: '请选择有效的本机目录。', DIRECTORY_ACCESS_DENIED: '无法访问该目录，请检查权限和链接。',
    SETUP_FAILED: '本机配置未能完成，请检查程序或目录权限。', PROJECT_INCOMPLETE: '项目创建结果尚未确认，请查看项目列表。',
    UPDATE_CLIENT: '请更新本机 Corptie 后重试。', UPDATE_CLOUD: '请联系管理员更新 Corptie Cloud 后重试。',
    UPDATE_HOST: '请更新目标主机上的 Corptie 后重试。', UPDATE_BACKEND: '请更新目标后端后重试。',
    UPDATE_GATEWAY: '请更新转发网关后重试。', UPDATE_REQUIRED: '协议版本不一致，请检查两端更新。',
    ACCOUNT_VERIFY: '无法打开 Cloud 验证页，请检查网络后重试。', ACCOUNT_BUSY: '正在处理账号操作，请稍后重试。',
    ACCOUNT_CANCELLED: '已取消账号验证。', ACCOUNT_CHANGED: '账号已变化，请刷新后核对。',
    ACCOUNT_REJECTED: 'Cloud 未接受修改，请检查输入后重试。', DEVICE_CHANGED: '设备已变化，请刷新后重试。',
    ACCOUNT_WRITE_DENIED: '当前账号无权执行此操作，请刷新后核对。',
    HOST_ACCESS_DENIED: '设备授权已变化，请刷新设备。', HOST_UNREACHABLE: '共享设备离线，请检查连接并重试。',
    HOST_OPERATION_UNAVAILABLE: '该共享设备不支持此操作。',
    DEVICE_REVOKED: '授权已撤销，请重新配对。', AUTH_REQUIRED: '授权已失效，请重新配对。', PAIRING_NOT_APPROVED: '请在 Mac 上批准设备后再连接。',
    PAIRING_EXPIRED: '二维码已过期，请重新生成。', PAIRING_DENIED: '设备申请已被拒绝。',
    PAIRING_INVALID: '配对信息无效或已使用，请重新生成。', INVALID_INVITATION: '请使用 Corptie 提供的有效配对二维码。',
    INVALID_SCHEDULE: '请选择未来的有效时间。', SCHEDULE_UNAVAILABLE: '该会话目前无法定时发送，请检查会话状态和执行引擎。',
    AUTOMATION_CHANGED: '自动化已变更，请刷新后核对。', RUN_FAILED: '运行失败，请查看运行记录。', AUTOMATION_NOT_FOUND: '自动化或关联会话已不可用。',
    RESOURCE_VERSION_CONFLICT: '会话能力已变化，请重新读取后再选择。', INSPECTOR_OUTCOME_UNCERTAIN: '操作结果尚未确认，请先核对会话详情。',
    ENGINE_NOT_APPLIED: '引擎配置未生效，请检查当前运行状态。', ENGINE_CHANGED: '引擎配置已变化，请重新读取。',
    INVALID_SETTINGS_INPUT: '请检查设置内容。', PROXY_CHANGED: '代理设置已变化，请重新读取。', PROXY_INVALID: '请检查代理地址，不要填写凭据。',
    MCP_CREDENTIALS_MANAGED_ON_HOST: '此绑定包含单独的凭据，需要在主机上管理。',
    RESOURCE_REVISION_CONFLICT: '交付物已有新版本，请核对后再编辑。', RESOURCE_NOT_FOUND: '交付物不存在或已被撤回。',
    RESOURCE_BINARY: '此版本不支持文本预览。', RESOURCE_READ_ONLY: '当前设备只能读取交付物。', RESOURCE_INPUT_INVALID: '请检查标题、正文和大小。',
    HTML_PREVIEW_INCOMPLETE: '无法确认 HTML 内容完整，请重新读取此版本。',
    WORKTREE_HEAD_CHANGED: '工作树状态已变化，请重新核对。', REPOSITORY_UNAVAILABLE: '此仓库暂不可用。',
    GIT_MERGE_CONFLICT: '同步产生冲突，请在主机上处理。', GIT_SYNCHRONIZATION_FAILED: '同步失败，请检查主机上的工作树状态。',
    OUTCOME_UNKNOWN: '尚未确认结果，请先刷新核对，避免重复提交。', ROUTE_NOT_AVAILABLE: '当前主机未提供这项功能。',
    CREATION_UNCERTAIN: '创建结果待确认，请刷新会话列表后再决定是否重试。',
    INVALID_INPUT: '请检查输入内容和附件大小。', TARGET_CHANGED: '会话状态已改变，请重新选择。', OFFLINE: '暂时离线，草稿已保留。',
    INVALID_MESSAGE: '当前消息内容不受支持，请检查文字或附件。', CAPABILITY_UNSUPPORTED: '当前设备不支持此操作。',
    PROVIDER_TURN_STATE_UNKNOWN: '暂时无法确认当前轮次是否仍在执行。', COMMAND_OUTCOME_UNCERTAIN: '暂未确认操作结果，请先核对会话状态。',
    SESSION_BUSY: '等待当前轮次结束后再更改设置。', SESSION_NOT_READY: '会话尚未就绪，请稍后再试。',
    CONFIGURATION_BUSY: '另一处正在更改模型设置，请稍候。', CONFIGURATION_CHANGED: '模型设置已变化，请重新读取后选择。',
    INVALID_CONFIGURATION: '当前配置不再可用，请重新读取。', PROVIDER_CAPABILITY_UNAVAILABLE: '此 Provider 暂不支持这项设置。', CAPABILITY_UNAVAILABLE: '当前主机未开放此操作。',
    MODEL_AUDIO_UNAVAILABLE: '当前模型不支持语音，请选择支持语音的模型。', VOICE_UPLOAD_FAILED: '语音上传未完成，尚未提交消息。',
    INVALID_AUDIO: '请录制 0.25 到 30 秒的语音。', INVALID_MEDIA: '附件格式无法显示。',
    INVALID_USER_INPUT_ANSWER: '请检查回答内容和选项。', CAPABILITY_NOT_AVAILABLE: '提及的能力当前不可用，请移除后再试。',
    SESSION_RESOURCE_BINDING_CHANGED: '会话绑定已改变，请刷新会话列表。', ACCESS_DENIED: '没有权限访问这项内容。', REQUEST_DENIED: '目标设备未开放这项操作。'
  }
  const message = String(error)
  return Object.entries(messages).find(([k]) => message.includes(k))?.[1] ?? '请求失败，请检查设备连接和权限后重试。'
}
export function Status({ error, retry }: { error?: string; retry?: () => void }) {
  return <div role="status" className={cn('status', error ? 'warning' : 'skeleton')}>{error}{error && retry && <button type="button" onClick={retry}>重试</button>}</div>
}
export function relative(value?: string) {
  const ms = value ? Date.now() - Date.parse(value) : NaN
  if (!Number.isFinite(ms)) return ''
  const mins = Math.max(0, Math.floor(ms / 60000))
  return mins < 1 ? '刚刚' : mins < 60 ? mins + ' 分钟' : mins < 1440 ? Math.floor(mins / 60) + ' 小时' : Math.floor(mins / 1440) + ' 天'
}
