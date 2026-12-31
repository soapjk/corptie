import { uiText } from '../../bridge/locale'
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
    {([['close',uiText('关闭', "Close"), X], ['minimize',uiText('最小化', "Minimize"), Minus], ['maximize',uiText('最大化或还原', "Maximize or restore"), Plus]] as const).map(([op,title,Icon]) =>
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
export function Field({ value, onChange, label = uiText('搜索', "Search"), autoFocus = false, ref }:
  { value: string; onChange: (next: string) => void; label?: string; autoFocus?: boolean; ref?: Ref<HTMLInputElement> }) {
  return <label className="filter"><Search size={14}/><input ref={ref} type="search" maxLength={200}
    autoFocus={autoFocus} placeholder={label} aria-label={label} value={value} onChange={e => onChange(e.target.value)}/></label>
}
export function Modal({ label, close, children }: { label: string; close: () => void; children: ReactNode }) {
  return <Dialog.Root open onOpenChange={open => { if (!open) close() }}><Dialog.Portal>
    <Dialog.Backdrop className="shade"/><Dialog.Popup className="modal" aria-describedby={undefined}>
      <header><Dialog.Title>{label}</Dialog.Title><IconButton label={uiText("关闭面板", "Close panel")} onClick={close}><X/></IconButton></header>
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
const messages: Record<string, string> = {
    UPDATE_BUSY: uiText('请返回本机窗口并等待安装或数据迁移完成。','Return to the local window and wait for setup or data migration to finish.'),
    UPDATE_UNTRUSTED: uiText('无法验证更新来源、签名或文件内容，已停止。','Could not verify the update source, signature or content. Update stopped.'),
    UPDATE_NETWORK: uiText('更新下载失败，请检查网络后重试。','Update download failed. Check your connection and try again.'),
    UPDATE_STALE: uiText('更新信息已变化或过期，请重新检查。','Update changed or expired. Check again.'),
    UPDATE_LAUNCH_FAILED: uiText('安装签名校验失败、启动被取消或安装程序未能启动。','The installer signature check failed, launch was cancelled or setup could not start.'),
    REFERENCE_NOT_FOUND: uiText('指定版本或引用已失效，请向来源会话核实。', "Version or reference expired. Check the source session."), RESOURCE_VERSION_NOT_FOUND: uiText('该交付版本不存在。', "Delivery version not found."),
    INVALID_WEB_URL:uiText('请填写不含账号和密码的有效网页地址。', "Enter a valid URL without credentials."), REFERENCE_NOT_AVAILABLE:uiText('来源不可用，请检查主机上的引用。', "Source unavailable. Check the reference on the host."),
    DETAIL_SCOPE_CHANGED:uiText('会话绑定已改变，请重新打开详情。', "Session binding changed. Reopen details."), CONTEXT_REFERENCE_CYCLE:uiText('不能引用当前会话自身。', "A session cannot reference itself."),
    MEMORY_VERSION_CONFLICT:uiText('记忆已更改，请刷新后重新核对。', "Memory changed. Refresh and review."), MEMORY_NOT_ACTIVE:uiText('记忆已被替代或停用，请刷新后重新选择。', "Memory replaced or disabled. Refresh and choose again."),
    MEMORY_AUDIT_NOT_ROLLBACKABLE:uiText('这条记忆历史已不能回滚。', "This memory edit can no longer be rolled back."), MEMORY_SCOPE_MISMATCH:uiText('请选择相同范围和类型的记忆。', "Select memories with matching scope and type."),
    SESSION_REVISION_CONFLICT_OR_ROLE_BUSY:uiText('会话已更改或角色正在使用中，请刷新会话。', "Session changed or role in use. Refresh the session."), LOCAL_USER_REQUIRED:uiText('只能在本机管理这项设置。', "Manage this setting on the local device."),
    SETTINGS_CHANGED: uiText('设备上的设置已更改，请放弃修改并重新读取。', "Device settings changed. Discard edits and reload."), SETTINGS_TARGET_CHANGED: uiText('所选设备已变化，请重新选择。', "Device changed. Select again."),
    INVALID_FOUNDATION_SETTINGS: uiText('请检查模型和 API 地址。', "Check the model and API URL."), PERMISSIONS_UNAVAILABLE: uiText('当前引擎不支持权限设置。', "Permission settings unavailable for this engine."),
    FEISHU_CLI_MISSING: uiText('本机未找到 lark-cli，请配置后再添加机器人。', "Install and configure lark-cli before adding a bot."),
    FEISHU_PROFILE_UNAVAILABLE: uiText('无法读取本机 lark-cli 配置，请检查程序和权限。', "Cannot read lark-cli settings. Check the program and permissions."),
    FEISHU_PROFILE_EXISTS: uiText('此应用已有配置，请从现有 CLI 配置中选择。', "App already configured. Choose the existing CLI profile."),
    FEISHU_UPDATE_UNCONFIRMED: uiText('未能确认凭据更换结果。请核对机器人及本机 CLI 配置，再决定是否重试。', "Credential change unconfirmed. Check the bot and local CLI settings before retrying."),
    FEISHU_SETUP_UNCONFIRMED: uiText('添加结果未确认，请先刷新机器人和本机配置列表，再决定是否重试。', "Addition unconfirmed. Refresh bots and local profiles before retrying."),
    WORKSPACE_RECOVERY_BUSY: uiText('主机正在恢复此会话的工作区，请稍后刷新。', "Workspace recovery in progress. Refresh later."),
    WORKSPACE_RECOVERY_UNCERTAIN: uiText('工作区恢复结果尚未确认，请先刷新查看当前绑定。', "Workspace recovery unconfirmed. Refresh to check the current binding."),
    WORKSPACE_FILES_DENIED: uiText('当前连接无法读取工作区文件，请检查连接和主机状态。', "Cannot read workspace files. Check the connection and host status."),
    WORKSPACE_FILE_UNAVAILABLE: uiText('工作区或文件不可用。', "Workspace or file unavailable."), WORKSPACE_FILE_CHANGED: uiText('工作区或文件已变化，请重新打开。', "The workspace or file changed. Reopen it to continue."),
    WORKSPACE_FILE_TOO_LARGE: uiText('文件超过 4 MiB 查看上限。', "File exceeds the 4 MiB viewing limit."), RESOURCE_NOT_AVAILABLE: uiText('附件不存在或当前会话无权读取。', "Attachment missing or access denied for this session."),
    MODEL_CATALOG_UNAVAILABLE: uiText('设备上的模型目录暂不可用。', "Model catalog temporarily unavailable."),
    ACCOUNT_FILE_INVALID:uiText('请选择本机上的普通 JSON 文件。', "Choose a regular local JSON file."),
    ACCOUNT_OUTCOME_UNCERTAIN:uiText('主机未确认账号变更，请刷新核对。', "Account change unconfirmed. Refresh to verify."),
    CODEX_ACCOUNT_IN_USE:uiText('此账号仍在使用中，请检查默认账号和已有会话绑定。', "Account in use. Check default account and session bindings."),
    CODEX_ACCOUNT_MISMATCH:uiText('凭据对应的账号与原账号不一致，未覆盖原凭据。', "Credentials belong to a different account. Existing credentials preserved."),
    CODEX_ACCOUNT_SOURCE_INVALID:uiText('请选择受支持的官方登录文件。', "Choose a supported official sign-in file."),
    CODEX_ACCOUNT_SOURCE_UNAVAILABLE:uiText('无法读取所选文件，请检查格式和访问权限。', "Cannot read file. Check format and permissions."),
    ENGINE_PROGRAM_MISSING:uiText('请先选择并保存可用的本机执行程序。', "Select and save a working local executable first."),
    RUNTIME_UNAVAILABLE:uiText('独立运行目录尚未就绪或无法打开。', "Runtime folder unavailable."),
    CODEX_LOGIN_FAILED: uiText('Codex 登录未完成，请确认浏览器授权结果。', "Codex sign-in incomplete. Check browser authorization."), CODEX_LOGIN_PENDING: uiText('已有登录在进行中。', "Sign-in already in progress."),
    CODEX_ACCOUNT_BUSY: uiText('请先结束此账号正在执行的任务。', "Finish tasks running on this account first."), INVALID_LOGIN_URL: uiText('登录地址未通过验证。', "Sign-in URL failed validation."),
    CLOUD_SIGN_IN: uiText('请先登录 Corptie Cloud 账号。', "Sign in to Corptie Cloud first."), CLOUD_STORAGE: uiText('无法使用 Windows 凭据保护，请检查系统账号。', "Windows credential protection unavailable. Check your system account."),
    CLOUD_NO_PEERS: uiText('请先在 Mac、iPhone 或 iPad 登录同一 Corptie 账号，再授权访问。', "Sign in to this Corptie account on Mac, iPhone or iPad first."),
    SSH_CLIENT_MISSING: uiText('请先安装 Windows OpenSSH 客户端。', "Install Windows OpenSSH Client first."),
    SSH_CONFIG_INVALID: uiText('无法解析 SSH 目标，请检查本机配置与主机别名。', "Cannot resolve SSH target. Check local configuration and host alias."),
    SSH_COMMAND_INVALID: uiText('请输入单条 SSH 连接命令，不支持远端命令、转发或代理参数。', "Enter one SSH connection command. Remote commands, forwarding and proxy options are unsupported."),
    SSH_CONNECTION_IN_USE: uiText('远程工作区或升级仍在使用该连接，请先断开或等待操作完成。', "Connection in use. Disconnect the workspace or wait for the upgrade."),
    SSH_HOST_KEY_CHANGED: uiText('主机指纹已变更，请重新核实。', "Host fingerprint changed. Verify again."),
    SSH_HOST_IDENTITY_CHANGED: uiText('主机地址、账号或已绑定的设备已改变，请重新核对。', "Host address, account or bound device changed. Verify again."),
    SSH_HOST_KEY_REVOKED: uiText('此主机密钥已被撤销。', "Host key revoked."),
    SSH_TEST_REQUIRED: uiText('请重新测试连接后再保存。', "Retest the connection before saving."),
    SSH_TRUSTED_HOST_KEY_REQUIRED: uiText('请先用本机 OpenSSH 核实并信任该主机。', "Verify and trust this host using local OpenSSH first."),
    SSH_HOST_UNREACHABLE: uiText('SSH 主机不可达，请检查地址和端口。', "SSH host unreachable. Check address and port."),
    SSH_LOGIN_FAILED: uiText('SSH 无法登录，请检查账号、密钥和远端服务。', "SSH sign-in failed. Check account, key and remote service."),
    SSH_SETUP_FAILED: uiText('请确认 Windows OpenSSH Server 已运行，选择本地 NTFS 目录，并允许首次注册。', "Start Windows OpenSSH Server, select a local NTFS folder and allow initial registration."),
    SESSION_HAS_LOCAL_DRAFT:uiText('所选会话有未发送的草稿，已停止清理。请先检查主窗口和悬浮窗中的草稿，再重新预检。', "Cleanup stopped. Review unsent drafts in the main and floating windows, then check again."),
    PROJECT_ROOT_REQUIRED:uiText('请选择主工作树根目录。', "Select the main worktree root."), DIRECTORY_UNAVAILABLE:uiText('所选目录已不可用，请刷新列表。', "Folder unavailable. Refresh the list."),
    DIRECTORY_OUTSIDE_ROOT:uiText('目录超出设备的共享范围，请重新选择。', "Folder outside shared scope. Choose another."),
    INVALID_DIRECTORY: uiText('请选择有效的本机目录。', "Select a valid local folder."), DIRECTORY_ACCESS_DENIED: uiText('无法访问该目录，请检查权限和链接。', "Cannot access folder. Check permissions and links."),
    SETUP_FAILED: uiText('本机配置未能完成，请检查程序或目录权限。', "Setup incomplete. Check program and folder permissions."), PROJECT_INCOMPLETE: uiText('项目创建结果尚未确认，请查看项目列表。', "Project creation unconfirmed. Check the project list."),
    UPDATE_CLIENT: uiText('请更新本机 Corptie 后重试。', "Update Corptie on this computer and retry."), UPDATE_CLOUD: uiText('请联系管理员更新 Corptie Cloud 后重试。', "Ask your administrator to update Corptie Cloud."),
    UPDATE_HOST: uiText('请更新目标主机上的 Corptie 后重试。', "Update Corptie on the target host."), UPDATE_BACKEND: uiText('请更新目标后端后重试。', "Update the target backend and retry."),
    UPDATE_GATEWAY: uiText('请更新转发网关后重试。', "Update the relay gateway and retry."), UPDATE_REQUIRED: uiText('协议版本不一致，请检查两端更新。', "Protocol mismatch. Check both devices for updates."),
    ACCOUNT_VERIFY: uiText('无法打开 Cloud 验证页，请检查网络后重试。', "Could not open Cloud verification. Check your connection and try again."), ACCOUNT_BUSY: uiText('正在处理账号操作，请稍后重试。', "Account operation in progress. Try later."),
    ACCOUNT_CANCELLED: uiText('已取消账号验证。', "Account verification cancelled."), ACCOUNT_CHANGED: uiText('账号已变化，请刷新后核对。', "Account changed. Refresh and check."),
    CLOUD_DRAFTS_CHANGED: uiText('有草稿的 Cloud 会话已变化，尚未退出。请重新核对后再退出。', 'The Cloud conversations with drafts have changed. You are still signed in. Review them before signing out.'),
    ACCOUNT_REJECTED: uiText('Cloud 未接受修改，请检查输入后重试。', "Cloud rejected the change. Check your input."), DEVICE_CHANGED: uiText('设备已变化，请刷新后重试。', "Device changed. Refresh and retry."),
    ACCOUNT_WRITE_DENIED: uiText('当前账号无权执行此操作，请刷新后核对。', "Not permitted for this account. Refresh and check."),
    HOST_ACCESS_DENIED: uiText('设备授权已变化，请刷新设备。', "Device authorization changed. Refresh devices."), HOST_UNREACHABLE: uiText('共享设备离线，请检查连接并重试。', "Shared device offline. Check your connection."),
    HOST_OPERATION_UNAVAILABLE: uiText('该共享设备不支持此操作。', "Action unavailable on shared device."),
    DEVICE_REVOKED: uiText('授权已撤销，请重新配对。', "Access revoked. Pair again."), AUTH_REQUIRED: uiText('授权已失效，请重新配对。', "Authorization expired. Pair again."), PAIRING_NOT_APPROVED: uiText('请在 Mac 上批准设备后再连接。', "Approve this device on Mac before connecting."),
    PAIRING_EXPIRED: uiText('二维码已过期，请重新生成。', "QR code expired. Generate another."), PAIRING_DENIED: uiText('设备申请已被拒绝。', "Device request denied."),
    PAIRING_INVALID: uiText('配对信息无效或已使用，请重新生成。', "Pairing information invalid or used. Generate a new code."), INVALID_INVITATION: uiText('请使用 Corptie 提供的有效配对二维码。', "Use a valid Corptie pairing QR code."),
    INVALID_SCHEDULE: uiText('请选择未来的有效时间。', "Choose a valid future time."), SCHEDULE_UNAVAILABLE: uiText('该会话目前无法定时发送，请检查会话状态和执行引擎。', "Cannot schedule here. Check session and engine status."),
    AUTOMATION_CHANGED: uiText('自动化已变更，请刷新后核对。', "Automation changed. Refresh to verify."), RUN_FAILED: uiText('运行失败，请查看运行记录。', "Run failed. Check history."), AUTOMATION_NOT_FOUND: uiText('自动化或关联会话已不可用。', "Automation or linked session unavailable."),
    PROJECT_IMPACT_CHANGED: uiText('项目或关联会话已变化，请重新查看删除影响。', "Project or session changed. Review deletion impact again."), PROJECT_BINDING_CHANGED: uiText('项目分支已变化，请重新预览。', "Project branch changed. Preview again."),
    PROJECT_CHAT_BUSY: uiText('项目讨论正在执行或目录已变化，请先检查讨论会话。', "Discussion active or folder changed. Check the discussion session."), BRANCH_CHANGED: uiText('分支提交已变化，请重新读取。', "Branch head changed. Reload."),
    COLLISION_TEXT_UNAVAILABLE: uiText('此文件无法直接编辑。请核对后选择文件版本或在工作区合并。', "Cannot edit directly. Select a file version or merge in the workspace."),
    COLLISION_DRAFT_CHANGED: uiText('其他设备已修改选择，请重新读取作业。', "Another device changed the selection. Reload the job."), COLLISION_DECISION_STALE: uiText('冲突文件已变化，请重新读取作业。', "Conflicts changed. Reload the job."),
    NO_TURN_CHANGES: uiText('这一轮没有可查看的文件变更。', "No file changes to review for this turn."),
    COMPARISON_NOT_INSTALLED:uiText('未在标准安装目录找到所选程序。请在外观设置中选择已安装的比较工具。', "Program missing from standard installation folder. Select an installed comparison tool in Appearance."),
    COMPARISON_START_FAILED:uiText('未能启动比较工具。仍可在当前窗口审阅变更。', "Cannot launch comparison tool. Review changes here."),
    TURN_CHANGES_CHANGED: uiText('本轮变更已更新，请关闭后重新审阅。', "Turn changes updated. Close and review again."), STALE_SESSION_ROUTE: uiText('会话工作区已变化，请重新打开会话。', "Workspace changed. Reopen session."),
    MESSAGE_MAY_HAVE_BEEN_RECEIVED: uiText('消息已开始处理，不能再撤回或删除。', "Processing started. Withdrawal and deletion are unavailable."), MESSAGE_DELIVERY_UNPROVEN: uiText('尚不能确认消息是否送达，请刷新后再检查。', "Delivery unconfirmed. Refresh to check."),
    RESOURCE_VERSION_CONFLICT: uiText('会话能力已变化，请重新读取后再选择。', "Session capabilities changed. Reload before selecting."), INSPECTOR_OUTCOME_UNCERTAIN: uiText('操作结果尚未确认，请先核对会话详情。', "Result unconfirmed. Check session details."),
    PROGRAM_NOT_EXECUTABLE:uiText('所选程序无法执行，请检查文件及权限。', "Cannot run the program. Check file and permissions."), ENGINE_SELECTION_INVALID:uiText('主机无法使用此选项，请重新选择。', "Host cannot use this option. Choose another."),
    ENGINE_NOT_APPLIED: uiText('引擎配置未生效，请检查当前运行状态。', "Engine settings did not take effect. Check runtime status."), ENGINE_CHANGED: uiText('引擎配置已变化，请重新读取。', "Engine settings changed. Reload."),
    INVALID_SETTINGS_INPUT: uiText('请检查设置内容。', "Check settings."), PROXY_CHANGED: uiText('代理设置已变化，请重新读取。', "Proxy settings changed. Reload."), PROXY_INVALID: uiText('请检查代理地址，不要填写凭据。', "Check proxy URL. Do not include credentials."),
    MCP_CREDENTIALS_MANAGED_ON_HOST: uiText('此绑定包含单独的凭据，需要在主机上管理。', "Manage separate credentials on the host."),
    RESOURCE_REVISION_CONFLICT: uiText('交付物已有新版本，请核对后再编辑。', "A newer artifact version is available. Review before editing."), RESOURCE_NOT_FOUND: uiText('交付物不存在或已被撤回。', "Artifact missing or withdrawn."),
    RESOURCE_BINARY: uiText('此版本不支持文本预览。', "No text preview for this version."), RESOURCE_READ_ONLY: uiText('当前设备只能读取交付物。', "Artifacts are read only on this device."), RESOURCE_INPUT_INVALID: uiText('请检查标题、正文和大小。', "Check title, content and size."),
    HTML_PREVIEW_INCOMPLETE: uiText('无法确认 HTML 内容完整，请重新读取此版本。', "Incomplete HTML. Reload the version."),
    COMMIT_POLICY_REVIEW_LIMIT: uiText('文档数量超出单次审阅上限，请分批处理。', "Too many documents for one review. Split into smaller batches."),
    COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS: uiText('无法确认交付物的归属项目，请核对工作树绑定。', "Cannot confirm artifact owner. Check worktree binding."),
    COMMIT_REVIEW_CHANGED: uiText('文件、授权范围或归属已发生变化，请重新审阅。', "Files, permissions or owner changed. Review again."),
    COMMIT_POLICY_BLOCKER_CHANGED: uiText('集成作业或文档版本已改变，请重新读取作业。', "Integration job or document changed. Reload the job."),
    COMMIT_REVIEW_EXPIRED: uiText('本次审阅已使用或已过期，请重新审阅。', "Review used or expired. Review again."),
    DEV_SERVICE_CHANGED: uiText('服务或工具配置已变化，请重新读取服务状态。', "Service or tool configuration changed. Reload status."),
    DEV_SERVICE_UNCONFIRMED: uiText('未确认开发服务达到预期状态，请检查主机的构建日志、运行分支和健康状态。', "Service status unconfirmed. Check build logs, running branch and health."),
    GH_CLI_MISSING: uiText('本机未找到 gh，请安装 GitHub CLI 并检查 PATH。', "gh not found. Install GitHub CLI and check PATH."),
    GH_GIT_MISSING: uiText('本机未找到 Git，请检查安装目录和 PATH。', "Git not found. Check installation and PATH."),
    GH_LOCAL_READ_FAILED: uiText('读取本地提交失败，请检查分支和对象是否完整。', "Cannot read local commits. Check branch and objects."),
    GH_AUTH_REQUIRED: uiText('无法确认 gh 登录账号，请检查网络并在本机核对 gh auth status。', "Cannot confirm gh sign-in. Check network and run gh auth status locally."),
    GH_WRITE_DENIED: uiText('当前 gh 账号没有仓库写权限，或仓库已归档。', "No write permission or repository archived."),
    GH_REPOSITORY_UNAVAILABLE: uiText('无法读取远端仓库，请核对账号与仓库名称。', "Cannot read remote repository. Check account and repository name."),
    GH_REMOTE_UNSUPPORTED: uiText('需要唯一且明确指向 github.com 的推送地址。', "Configure a single push URL pointing to github.com."),
    GH_REF_UNAVAILABLE: uiText('未能读取远端分支，请检查网络及分支权限。', "Cannot read remote branch. Check network and permissions."),
    GH_UPSTREAM_MISSING: uiText('需要先配置已存在的 GitHub 上游分支。', "Configure an existing GitHub upstream branch first."),
    GH_NOT_FAST_FORWARD: uiText('无法确认可以快进，请先核对并同步远端历史。', "Fast-forward unconfirmed. Check and sync remote history."),
    GH_OBJECT_UNSUPPORTED: uiText('此提交含签名、附加头部或无法原样保存的 Git 对象，已停止推送。', "Push stopped. A signature, extra header or object cannot be preserved."),
    GH_RANGE_TOO_LARGE: uiText('本次涉及超过 256 个对象或 16 MiB 数据，无法安全地一次推送。', "The push exceeds 256 objects or 16 MiB."),
    GH_REVIEW_CHANGED: uiText('账号、工具或目标已变化，已停止推送。请重新核对远端。', "Push stopped. Account, tools or target changed. Review again."),
    GH_OBJECT_CHANGED: uiText('GitHub 返回的对象与原提交不同，已停止更新分支。', "GitHub returned a different object. Branch update stopped."),
    GH_OBJECT_REJECTED: uiText('上传 Git 对象失败，分支尚未更新，请检查网络和写权限。', "Object upload failed. Branch unchanged. Check network and write permissions."),
    GH_REF_REJECTED: uiText('远端拒绝更新，请核对分支保护和是否有新提交。', "Update rejected. Check branch protection and new commits."),
    GH_TIMEOUT: uiText('推送操作超时，请先核对远端分支。', "Push timed out. Check the remote branch first."),
    GH_OUTCOME_UNKNOWN: uiText('未确认分支更新结果，请重新核对远端提交，避免重复推送。', "Branch update unconfirmed. Check remote commits before pushing again."),
    WORKTREE_HEAD_CHANGED: uiText('工作树状态已变化，请重新核对。', "Worktree changed. Review again."), REPOSITORY_UNAVAILABLE: uiText('此仓库暂不可用。', "Repository unavailable."),
    GIT_MERGE_CONFLICT: uiText('同步产生冲突，请在主机上处理。', "Sync conflict. Resolve on the host."), GIT_SYNCHRONIZATION_FAILED: uiText('同步失败，请检查主机上的工作树状态。', "Sync failed. Check the host worktree."),
    OUTCOME_UNKNOWN: uiText('尚未确认结果，请先刷新核对，避免重复提交。', "Result unconfirmed. Refresh before resubmitting."), ROUTE_NOT_AVAILABLE: uiText('当前主机未提供这项功能。', "Feature unavailable on this host."),
    CREATION_UNCERTAIN: uiText('创建结果待确认，请刷新会话列表后再决定是否重试。', "Creation unconfirmed. Refresh sessions before retrying."),
    INVALID_INPUT: uiText('请检查输入内容和附件大小。', "Check your input and attachment size."), TARGET_CHANGED: uiText('会话状态已改变，请重新选择。', "Session changed. Select again."), OFFLINE: uiText('暂时离线，草稿已保留。', "Offline. Draft saved."),
    INVALID_MESSAGE: uiText('当前消息内容不受支持，请检查文字或附件。', "Unsupported message. Check text and attachments."), CAPABILITY_UNSUPPORTED: uiText('当前设备不支持此操作。', "Operation unsupported on this device."),
    PROVIDER_TURN_STATE_UNKNOWN: uiText('暂时无法确认当前轮次是否仍在执行。', "Cannot confirm whether this turn is running."), COMMAND_OUTCOME_UNCERTAIN: uiText('暂未确认操作结果，请先核对会话状态。', "Result unconfirmed. Check session status."),
    SESSION_BUSY: uiText('等待当前轮次结束后再更改设置。', "Wait until the turn finishes before changing settings."), SESSION_NOT_READY: uiText('会话尚未就绪，请稍后再试。', "Session not ready. Try again later."),
    MCP_SAVE_UNCONFIRMED:uiText('无法确认 MCP 登记结果，请先刷新服务列表核对。', "MCP registration unconfirmed. Refresh the service list."),
    MCP_AUTHENTICATION_REQUIRED:uiText('服务拒绝了凭据，请核对后重新填写。', "Credentials rejected. Check and enter again."),
    MCP_CREDENTIALS_INVALID:uiText('请核对凭据名称、内容和长度。', "Check credential names, values and lengths."),
    MCP_COMMAND_INVALID:uiText('无法运行选定的 MCP 程序，请检查文件和访问权限。', "Cannot run MCP program. Check file and permissions."),
    MCP_URL_INVALID:uiText('请输入 HTTPS 地址或本机回环地址，移除账号、查询参数和片段。', "Use HTTPS or a loopback URL without credentials, query or fragment."),
    MCP_REMOTE_ADDRESS_DENIED:uiText('主机不允许连接此服务地址。', "Host blocks this service address."),
    MCP_TOOLS_EMPTY:uiText('此服务没有返回可用工具。', "Service returned no usable tools."),
    MCP_CONFIG_STALE: uiText('服务配置已变化，请重新打开安装详情。', "Service configuration changed. Reopen installation details."), SKILL_HAS_ACTIVE_SESSIONS: uiText('活跃会话正在使用此技能，请结束相关操作后重试。', "Skill in use by active sessions. Finish related actions first."),
    PACKAGE_SELECTION_REQUIRED: uiText('请在系统选择器中选择更具体的包目录。', "Choose a more specific package folder."), SKILL_PACKAGE_CHANGED: uiText('安装内容已更改，请重新扫描。', "Installation changed. Scan again."),
    MCP_PACKAGE_CHANGED: uiText('包内容已更改或同名服务的来源不同，请重新核对。', "Package changed or another source has the same service name. Review again."), INVALID_GENERATED_DRAFT: uiText('助手返回的字段不符合表单要求，原内容已保留。', "Assistant output did not match the form. Original content preserved."),
    CHILD_REVIEW_CHANGED: uiText('子任务结果或执行授权已变化，请核对最新交付。', "Subtask result or authority changed. Check latest delivery."),
    SESSION_PERMISSIONS_CHANGED: uiText('其他窗口或设备已修改权限，请核对最新设置。', "Permissions changed in another window or device. Check latest settings."),
    CONFIGURATION_BUSY: uiText('另一处正在更改模型设置，请稍候。', "Model settings are being changed elsewhere. Please wait."), CONFIGURATION_CHANGED: uiText('模型设置已变化，请重新读取后选择。', "Model settings changed. Reload before selecting."),
    INVALID_CONFIGURATION: uiText('当前配置不再可用，请重新读取。', "Configuration unavailable. Reload."), PROVIDER_CAPABILITY_UNAVAILABLE: uiText('此 Provider 暂不支持这项设置。', "Setting unsupported by this Provider."), CAPABILITY_UNAVAILABLE: uiText('当前主机未开放此操作。', "Action unavailable on host."),
    MODEL_AUDIO_UNAVAILABLE: uiText('当前模型不支持语音，请选择支持语音的模型。', "Choose a voice-capable model."), VOICE_UPLOAD_FAILED: uiText('语音上传未完成，尚未提交消息。', "Voice upload incomplete. Message not submitted."),
    INVALID_AUDIO: uiText('请录制 0.25 到 30 秒的语音。', "Record between 0.25 and 30 seconds."), INVALID_MEDIA: uiText('附件格式无法显示。', "Unsupported attachment format."),
    INVALID_USER_INPUT_ANSWER: uiText('请检查回答内容和选项。', "Check your answer and choices."), CAPABILITY_NOT_AVAILABLE: uiText('提及的能力当前不可用，请移除后再试。', "Mentioned capability unavailable. Remove it and retry."),
    SESSION_RESOURCE_BINDING_CHANGED: uiText('会话绑定已改变，请刷新会话列表。', "Session binding changed. Refresh sessions."), ACCESS_DENIED: uiText('没有权限访问这项内容。', "Access denied."), REQUEST_DENIED: uiText('目标设备未开放这项操作。', "Action unavailable on target device.")
}
const issues = Object.entries(messages)
export function explain(error: unknown) {
  const message = String(error)
  return issues.find(([k]) => message.includes(k))?.[1] ?? uiText('请求失败，请检查设备连接和权限后重试。', "Request failed. Check connection and permissions.")
}
export function Status({ error, retry }: { error?: string; retry?: () => void }) {
  return <div role="status" className={cn('status', error ? 'warning' : 'skeleton')}>{error}{error && retry && <button type="button" onClick={retry}>{uiText("重试", "Retry")}</button>}</div>
}
export function relative(value?: string) {
  const ms = value ? Date.now() - Date.parse(value) : NaN
  if (!Number.isFinite(ms)) return ''
  const mins = Math.max(0, Math.floor(ms / 60000))
  return mins < 1 ? uiText('刚刚', "Just now") : mins < 60 ? mins + uiText(' 分钟', " min") : mins < 1440 ? Math.floor(mins / 60) + uiText(' 小时', " h") : Math.floor(mins / 1440) + uiText(' 天', " d")
}
