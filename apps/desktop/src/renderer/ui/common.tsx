import { type Ref, memo, useMemo, useEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes } from 'react'
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { Dialog } from '@base-ui/react/dialog'
import { MessageCircle, Minus, Plus, Search, X } from 'lucide-react'
import type { Project } from '../../bridge/api'
import { rawID } from '../../bridge/devices'
import { initials, avatarBackground } from './avatar'

export const cn = (...values: ClassValue[]) => twMerge(clsx(values))
export function IconButton({ label, children, className, ...attrs }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; ref?: Ref<HTMLButtonElement> }) {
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
export function Field({ value, onChange, label = '搜索', autoFocus = false, ref }:
  { value: string; onChange: (next: string) => void; label?: string; autoFocus?: boolean; ref?: Ref<HTMLInputElement> }) {
  return <label className="filter"><Search size={14}/><input ref={ref} type="search" maxLength={200}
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
    REFERENCE_NOT_FOUND: '指定版本或引用已失效，请向来源会话核实。', RESOURCE_VERSION_NOT_FOUND: '该交付版本不存在。',
    INVALID_WEB_URL:'请填写不含账号和密码的有效网页地址。', REFERENCE_NOT_AVAILABLE:'来源不可用，请检查主机上的引用。',
    DETAIL_SCOPE_CHANGED:'会话绑定已改变，请重新打开详情。', CONTEXT_REFERENCE_CYCLE:'不能引用当前会话自身。',
    MEMORY_VERSION_CONFLICT:'记忆已更改，请刷新后重新核对。', MEMORY_NOT_ACTIVE:'记忆已被替代或停用，请刷新后重新选择。',
    MEMORY_AUDIT_NOT_ROLLBACKABLE:'这条记忆历史已不能回滚。', MEMORY_SCOPE_MISMATCH:'请选择相同范围和类型的记忆。',
    SESSION_REVISION_CONFLICT_OR_ROLE_BUSY:'会话已更改或角色正在使用中，请刷新会话。', LOCAL_USER_REQUIRED:'只能在本机管理这项设置。',
    SETTINGS_CHANGED: '设备上的设置已更改，请放弃修改并重新读取。', SETTINGS_TARGET_CHANGED: '所选设备已变化，请重新选择。',
    INVALID_FOUNDATION_SETTINGS: '请检查模型和 API 地址。', PERMISSIONS_UNAVAILABLE: '当前引擎不支持权限设置。',
    FEISHU_CLI_MISSING: '本机未找到 lark-cli，请配置后再添加机器人。',
    FEISHU_PROFILE_UNAVAILABLE: '无法读取本机 lark-cli 配置，请检查程序和权限。',
    FEISHU_PROFILE_EXISTS: '此应用已有配置，请从现有 CLI 配置中选择。',
    FEISHU_UPDATE_UNCONFIRMED: '未能确认凭据更换结果。请核对机器人及本机 CLI 配置，再决定是否重试。',
    FEISHU_SETUP_UNCONFIRMED: '添加结果未确认，请先刷新机器人和本机配置列表，再决定是否重试。',
    WORKSPACE_RECOVERY_BUSY: '主机正在恢复此会话的工作区，请稍后刷新。',
    WORKSPACE_RECOVERY_UNCERTAIN: '工作区恢复结果尚未确认，请先刷新查看当前绑定。',
    WORKSPACE_FILES_DENIED: '当前连接无法读取工作区文件，请检查连接和主机状态。',
    WORKSPACE_FILE_UNAVAILABLE: '工作区或文件不可用。', WORKSPACE_FILE_CHANGED: '工作区或文件已变化，请重新打开。',
    WORKSPACE_FILE_TOO_LARGE: '文件超过 4 MiB 查看上限。', RESOURCE_NOT_AVAILABLE: '附件不存在或当前会话无权读取。',
    MODEL_CATALOG_UNAVAILABLE: '设备上的模型目录暂不可用。',
    ACCOUNT_FILE_INVALID:'请选择本机上的普通 JSON 文件。',
    ACCOUNT_OUTCOME_UNCERTAIN:'主机未确认账号变更，请刷新核对。',
    CODEX_ACCOUNT_IN_USE:'此账号仍在使用中，请检查默认账号和已有会话绑定。',
    CODEX_ACCOUNT_MISMATCH:'凭据对应的账号与原账号不一致，未覆盖原凭据。',
    CODEX_ACCOUNT_SOURCE_INVALID:'请选择受支持的官方登录文件。',
    CODEX_ACCOUNT_SOURCE_UNAVAILABLE:'无法读取所选文件，请检查格式和访问权限。',
    ENGINE_PROGRAM_MISSING:'请先选择并保存可用的本机执行程序。',
    RUNTIME_UNAVAILABLE:'独立运行目录尚未就绪或无法打开。',
    CODEX_LOGIN_FAILED: 'Codex 登录未完成，请确认浏览器授权结果。', CODEX_LOGIN_PENDING: '已有登录在进行中。',
    CODEX_ACCOUNT_BUSY: '请先结束此账号正在执行的任务。', INVALID_LOGIN_URL: '登录地址未通过验证。',
    CLOUD_SIGN_IN: '请先登录 Corptie Cloud 账号。', CLOUD_STORAGE: '无法使用 Windows 凭据保护，请检查系统账号。',
    CLOUD_NO_PEERS: '请先在 Mac、iPhone 或 iPad 登录同一 Corptie 账号，再授权访问。',
    SSH_SETUP_FAILED: '请确认 Windows OpenSSH Server 已运行，选择本地 NTFS 目录，并允许首次注册。',
    PROJECT_ROOT_REQUIRED:'请选择主工作树根目录。', DIRECTORY_UNAVAILABLE:'所选目录已不可用，请刷新列表。',
    DIRECTORY_OUTSIDE_ROOT:'目录超出设备的共享范围，请重新选择。',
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
    PROJECT_IMPACT_CHANGED: '项目或关联会话已变化，请重新查看删除影响。', PROJECT_BINDING_CHANGED: '项目分支已变化，请重新预览。',
    PROJECT_CHAT_BUSY: '项目讨论正在执行或目录已变化，请先检查讨论会话。', BRANCH_CHANGED: '分支提交已变化，请重新读取。',
    COLLISION_TEXT_UNAVAILABLE: '此文件无法直接编辑。请核对后选择文件版本或在工作区合并。',
    COLLISION_DRAFT_CHANGED: '其他设备已修改选择，请重新读取作业。', COLLISION_DECISION_STALE: '冲突文件已变化，请重新读取作业。',
    NO_TURN_CHANGES: '这一轮没有可查看的文件变更。',
    COMPARISON_NOT_INSTALLED:'未在标准安装目录找到所选程序。请在外观设置中选择已安装的比较工具。',
    COMPARISON_START_FAILED:'未能启动比较工具。仍可在当前窗口审阅变更。',
    TURN_CHANGES_CHANGED: '本轮变更已更新，请关闭后重新审阅。', STALE_SESSION_ROUTE: '会话工作区已变化，请重新打开会话。',
    MESSAGE_MAY_HAVE_BEEN_RECEIVED: '消息已开始处理，不能再撤回或删除。', MESSAGE_DELIVERY_UNPROVEN: '尚不能确认消息是否送达，请刷新后再检查。',
    RESOURCE_VERSION_CONFLICT: '会话能力已变化，请重新读取后再选择。', INSPECTOR_OUTCOME_UNCERTAIN: '操作结果尚未确认，请先核对会话详情。',
    PROGRAM_NOT_EXECUTABLE:'所选程序无法执行，请检查文件及权限。', ENGINE_SELECTION_INVALID:'主机无法使用此选项，请重新选择。',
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
    MCP_SAVE_UNCONFIRMED:'无法确认 MCP 登记结果，请先刷新服务列表核对。',
    MCP_AUTHENTICATION_REQUIRED:'服务拒绝了凭据，请核对后重新填写。',
    MCP_CREDENTIALS_INVALID:'请核对凭据名称、内容和长度。',
    MCP_COMMAND_INVALID:'无法运行选定的 MCP 程序，请检查文件和访问权限。',
    MCP_URL_INVALID:'请输入 HTTPS 地址或本机回环地址，移除账号、查询参数和片段。',
    MCP_REMOTE_ADDRESS_DENIED:'主机不允许连接此服务地址。',
    MCP_TOOLS_EMPTY:'此服务没有返回可用工具。',
    MCP_CONFIG_STALE: '服务配置已变化，请重新打开安装详情。', SKILL_HAS_ACTIVE_SESSIONS: '活跃会话正在使用此技能，请结束相关操作后重试。',
    PACKAGE_SELECTION_REQUIRED: '请在系统选择器中选择更具体的包目录。', SKILL_PACKAGE_CHANGED: '安装内容已更改，请重新扫描。',
    MCP_PACKAGE_CHANGED: '包内容已更改或同名服务的来源不同，请重新核对。', INVALID_GENERATED_DRAFT: '助手返回的字段不符合表单要求，原内容已保留。',
    CHILD_REVIEW_CHANGED: '子任务结果或执行授权已变化，请核对最新交付。',
    SESSION_PERMISSIONS_CHANGED: '其他窗口或设备已修改权限，请核对最新设置。',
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
