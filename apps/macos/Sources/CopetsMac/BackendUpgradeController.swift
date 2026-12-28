import CorptieClientCore
import CorptieConversation
import Observation
import SwiftUI

private extension BackendUpgradePacket.State {
    var title: String {
        switch self {
        case .available: "有可用更新"
        case .current: "已是当前版本"
        case .newer: "远端版本较新，已阻止降级"
        case .busy: "远端服务暂时繁忙，请稍后重试"
        case .waitingForIdle: "正在等待远端空闲，随后自动升级"
        case .transferring: "正在传输安装包"
        case .reconnecting: "连接暂时中断，恢复后将自动续传"
        case .transferInterrupted: "连接中断"
        case .transferStalled: "传输无进展，正在重新连接"
        case .transferLocked: "正在等待远端释放传输锁"
        case .checkingResult: "正在核对本次升级结果"
        case .sshAuthenticationFailed: "SSH 认证失败，请检查已保存的凭据"
        case .verifying: "正在校验安装包"
        case .activating: "正在准备切换"
        case .draining: "正在等待远端服务停止接收新任务"
        case .switching: "正在切换版本"
        case .starting: "正在启动并核对版本"
        case .migrating: "正在启动并迁移数据库"
        case .completed: "后端已升级，Provider 接口可用"
        case .cancelling: "正在取消"
        case .cancelled: "升级已取消"
        case .failed: "升级未完成，请重新检查"
        case .reconciling: "连接中断或等待超时，请重新检查远端结果"
        case .backingUp: "正在备份数据库"
        case .inProgress: "远端正在升级，请稍后核对结果"
        case .releaseUnavailable: "当前客户端没有可用的签名发行包"
        case .channelMismatch: "发布渠道不同，无法升级"
        case .releaseConflict: "发行版本不匹配，无法安全确定升级顺序"
        case .requiresAdoption: "旧版缺少安全停机接口。首次升级请在远端正常停服后重新检查"
        case .unsupportedPlatform: "仅支持 Linux x64 或 arm64 的 glibc 环境"
        case .unsafeInstallation: "远端安装目录或权限不符合要求"
        case .launcherUnsupported: "当前启动脚本不支持自动升级"
        case .notInstalled: "未找到受支持的后端安装"
        case .serviceMismatch: "远端身份或运行版本与检查结果不符"
        case .serviceOffline: "后端已停止"
        case .serviceUnresponsive: "后端数据目录仍被占用，服务尚未响应"
        case .offlineWorkPending: "后端已停止，数据库中仍有未完成的任务记录。可启动当前版本恢复任务，或选择强制升级跳过检查。"
        case .running: "Backend ready"
        case .startupFailed: "后端启动失败，请检查远端服务日志"
        case .supervisorUnsupported: "远端服务管理方式不支持自动升级"
        case .gatewayUnavailable: "远端设备服务尚未就绪"
        case .invalidSignature: "发行清单签名无效，已中止"
        case .invalidArchive: "安装包校验失败，已中止"
        case .insufficientSpace: "远端磁盘空间不足"
        case .inspectionChanged: "设备或检查结果已变化，请重新检查"
        case .releaseExists: "目标版本目录已存在，请检查远端安装"
        case .schemaConflict: "数据库版本不适合此次升级"
        case .backupFailed: "数据库备份校验失败"
        case .stopTimeout: "远端服务未按时停止"
        case .startupTimeout: "远端启动尚未确认"
        case .installationFailed: "安装未完成，请检查远端服务"
        case .recoveryRequired: "远端升级需人工恢复，请检查服务和备份，勿重复升级"
        case .sshUnavailable: "无法通过已保存的 SSH 连接检查后端，请核对连接及 Node 环境"
        case .cancelUnavailable: "已进入版本切换，无法取消"
        case .forceAccepted: "已确认强制升级，正在准备切换"
        case .forceUnavailable: "等待状态已变化，未强制升级"
        case .rolledBack: "升级失败，原版本已恢复运行"
        }
    }
}

private extension BackendUpgradePacket.Blocker {
    var title: String {
        switch kind {
        case "active_session_turns": "执行中或阻塞的会话"
        case "agent_work_queue": "未完成的投递操作"
        case "scheduled_tasks": "定时任务"
        case "worktree_integrations": "工作树合并"
        case "artifact_writes": "文件写入"
        case "background_memory_tasks": "记忆处理"
        case "background_choice_tasks": "选项处理"
        case "store_busy": "数据库写入"
        case "provider_executions", "live_provider_turns": "模型执行"
        default: "后台任务"
        }
    }

    @MainActor var detailLines: [String] {
        (details ?? []).map { detail in
            let reason: String = switch detail.reason {
            case "running": "正在执行"
            case "blocked": "轮次受阻"
            case "queued": "排队中"
            case "receipt_pending": "正在等待投递回执"
            case "dispatching": "正在准备或投递消息"
            case "collaboration": "协作消息待投递"
            case "claimed": "已领取"
            case "retry_wait": "等待调度"
            case "cancellation_requested": "正在取消"
            case "replanning": "重新规划中"
            case "prepared": "正在准备写入"
            case "file_committed": "正在完成写入"
            default: title
            }
            var parts = [detail.project, detail.session, L10n(title), L10n(reason)].filter { !$0.isEmpty }
            if let seconds = detail.elapsedSeconds {
                let duration = Duration.seconds(seconds).formatted(.units(
                    allowed: [.days, .hours, .minutes, .seconds], width: .narrow, maximumUnitCount: 2)
                    .locale(AppLanguageController.shared.locale))
                parts.append(L10nFormat("已持续 %@", duration))
            }
            return parts.joined(separator: " · ")
        }
    }
}

@MainActor @Observable
final class BackendUpgradeController {
    struct ForceTarget: Equatable {
        let inspection: UUID
        let operation: UUID?
    }

    // This receipt can only reattach the desktop. The backend owns the upgrade
    // policy and transfer offsets. No credentials or install request are saved.
    private struct Receipt: Codable {
        let operation: UUID
        let inspection: UUID
        let target: BackendUpgradePacket.Version
        let previous: String
    }

    private static var running: [String: BackendUpgradeController] = [:]
    private var operation: UUID?
    private var activeInspection: UUID?
    private var pendingResult: UUID?
    private var requestRoot: String?
    private var packet: BackendUpgradePacket?
    private var offer: BackendUpgradePacket?
    private var confirmAfterCheck: BackendUpgradePacket.WorkloadPolicy?
    private(set) var checking = false
    private(set) var starting = false
    private(set) var cancelling = false
    private(set) var forcing = false
    private(set) var message = ""
    private(set) var version = "" {
        didSet { if !version.isEmpty { checkedAt = Date() } }
    }
    private(set) var checkedAt: Date?
    private(set) var confirming = false
    var forceConfirmation: ForceTarget?

    static func active(for host: SSHConnectionResource) -> BackendUpgradeController? {
        running[host.id + host.hostIdentity]
    }

    var installing: Bool { operation != nil || starting }
    var stopped: Bool { packet?.offline == true }
    var canStart: Bool { !checking && !installing && !confirming && packet?.canStart == true }
    var canUpgrade: Bool { !checking && !installing && offer?.canUpgrade == true }
    var canCancel: Bool { installing && packet?.state.canCancel == true && !cancelling && !forcing }
    var waiting: Bool { packet?.state == .waitingForIdle }
    var forceTarget: ForceTarget? {
        if confirming, canUpgrade, let inspection = offer?.inspectionId {
            return ForceTarget(inspection: inspection, operation: nil)
        }
        guard waiting, canCancel, packet?.canForce == true, let operation, let activeInspection else { return nil }
        return ForceTarget(inspection: activeInspection, operation: operation)
    }
    var needsResult: Bool { pendingResult != nil || packet?.state == .inProgress }
    var forceWarning: String {
        stopped
            ? L10n("后端已停止。强制升级将跳过数据库中的任务状态检查，直接启动新版本。未完成的任务可能无法恢复。版本切换开始后无法取消。")
            : L10n("安装包校验通过后将立即重启远端服务。这会中断该主机所有项目中正在执行的工作，未保存的进度可能丢失，待审批请求会失效。版本切换开始后无法取消。")
    }

    var warning: String {
        var text = ""
        if offer?.adoption == true {
            text = L10n("将接管已停机的旧版服务并启动新版本。")
        } else if offer?.offline == true {
            text = L10n("后端已停止。升级后将自动启动新版本。")
        } else {
            text = offer?.canInterruptApprovals == true
                ? L10n("确认后，等待权限审批的轮次可能被中断，原审批将失效，取消升级也无法恢复。")
                : L10n("远端不支持自动中断审批。若有待审批的轮次，请先在会话中处理或停止。")
            text += L10n("正在执行的轮次会继续运行，远端空闲后自动升级。") + L10n("升级时远端服务会短暂中断。")
        }
        if offer?.needsBackup == true { text += L10n("迁移前将备份数据库。") }
        return text + L10n("连接中断后会自动续传，版本切换开始后无法取消。")
    }

    private func arguments(_ host: SSHConnectionResource) -> [String: String] {
        ["connectionId": host.id, "expectedHostIdentity": host.hostIdentity]
    }

    func requestUpgrade(_ host: SSHConnectionResource, policy: BackendUpgradePacket.WorkloadPolicy = .interruptPendingApprovals) {
        guard !installing, !confirming else { return }
        if canUpgrade, let checkedAt, Date().timeIntervalSince(checkedAt) < 300 {
            presentConfirmation(policy)
            return
        }
        confirmAfterCheck = policy
        if !checking { check(host) }
    }

    private func presentConfirmation(_ policy: BackendUpgradePacket.WorkloadPolicy) {
        confirming = true
        forceConfirmation = policy == .interruptAll ? forceTarget : nil
    }

    func dismissConfirmation() {
        confirmAfterCheck = nil
        confirming = false
        forceConfirmation = nil
    }

    func check(_ host: SSHConnectionResource, statusOnly: Bool = false) {
        guard !checking, !installing, !confirming else { return }
        checking = true
        message = statusOnly ? L10n("正在检查后端状态") : L10n("正在检查远端版本")
        offer = nil
        packet = nil
        version = ""
        Task {
            defer {
                checking = false
                if let policy = confirmAfterCheck, canUpgrade { presentConfirmation(policy) }
                confirmAfterCheck = nil
            }
            do {
                guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
                var body = arguments(host)
                body["purpose"] = statusOnly ? "status" : "upgrade"
                let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "backend-check", body: body)
                let result = try JSONDecoder().decode(BackendUpgradePacket.self, from: data)
                applyInspection(result)
                if let last = pendingResult, result.lastOperation == last, let state = result.lastState {
                    pendingResult = nil
                    if state == .completed && result.state == .current && result.offline == false {
                        _ = await checkProvider(host, result.serverId)
                        return
                    }
                    if state == .rolledBack { message = L10n(state.title) }
                }
            } catch { message = L10n("无法检查本机管理服务，请稍后重试") }
        }
    }

    func applyInspection(_ result: BackendUpgradePacket) {
        packet = result
        message = L10n(result.state.title)
        version = result.current?.label ?? ""
        offer = result.canUpgrade ? result : nil
        if let target = offer?.target { version += " → " + target.label }
    }

    func invalidateStoppedInspection() {
        guard packet?.offline == true else { return }
        packet = nil
        offer = nil
        dismissConfirmation()
        version = ""
        message = ""
    }

    func startBackend(_ host: SSHConnectionResource) {
        guard canStart, let inspection = packet?.inspectionId, let current = packet?.current,
              Self.active(for: host) == nil else { return }
        let key = host.id + host.hostIdentity
        Self.running[key] = self
        starting = true
        packet = nil
        offer = nil
        version = current.label
        message = L10n("正在启动并核对版本")
        Task {
            defer { starting = false; Self.running[key] = nil }
            do {
                guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
                var body = arguments(host)
                body["inspectionId"] = inspection.uuidString.lowercased()
                let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "backend-start", body: body)
                let result = try JSONDecoder().decode(BackendUpgradePacket.self, from: data)
                guard result.state == .running else {
                    message = L10n(result.state.title)
                    return
                }
                guard result.current == current, result.serverId != nil else {
                    message = L10n(BackendUpgradePacket.State.serviceMismatch.title)
                    return
                }
                message = L10n(result.state.title)
                AppStateStore.shared.deviceProjects.backendReady(host)
            } catch { message = L10n("未能确认后端启动结果，请测试连接") }
        }
    }

    func start(_ host: SSHConnectionResource) {
        start(host, policy: .interruptPendingApprovals)
    }

    func force(_ host: SSHConnectionResource, target: ForceTarget) {
        // A confirmation belongs to one offer or one live wait. Do not let a
        // delayed alert interrupt work on a subsequent operation.
        guard target == forceTarget else { return }
        guard let id = target.operation else {
            start(host, policy: .interruptAll)
            return
        }
        guard let root = requestRoot, Self.active(for: host) === self else { return }
        forcing = true
        Task {
            do {
                let token = try await LocalDeviceAdminClient.adminToken(dataRoot: root)
                let transport = try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint, bearerToken: token)
                let state = try await BackendUpgradePacket.forceWaiting(transport: transport, connectionID: host.id,
                    expectedHostIdentity: host.hostIdentity, inspection: target.inspection, operation: id)
                guard operation == id, waiting else { return }
                if state == .forceUnavailable { forcing = false }
                message = L10n(state.title)
            } catch {
                guard operation == id, waiting else { return }
                forcing = false
                message = L10n("未收到强制升级确认，正在等待远端结果")
            }
        }
    }

    private func start(_ host: SSHConnectionResource, policy: BackendUpgradePacket.WorkloadPolicy) {
        guard canUpgrade, confirming, let inspection = offer?.inspectionId, let target = offer?.target,
              let root = BackendClient.shared.settings?.dataRoot, Self.active(for: host) == nil else { return }
        let receipt = Receipt(operation: UUID(), inspection: inspection, target: target, previous: offer?.current?.label ?? "")
        observe(host, root: root, receipt: receipt, policy: policy)
    }

    func resume(_ host: SSHConnectionResource) {
        guard Self.active(for: host) == nil, let root = BackendClient.shared.settings?.dataRoot,
              let data = CorptieAppEnvironment.userDefaults.data(forKey: "backendUpgrade." + host.id + host.hostIdentity),
              let receipt = try? JSONDecoder().decode(Receipt.self, from: data) else { return }
        observe(host, root: root, receipt: receipt, policy: nil)
    }

    private func observe(_ host: SSHConnectionResource, root: String, receipt: Receipt,
                         policy: BackendUpgradePacket.WorkloadPolicy?) {
        let id = receipt.operation, target = receipt.target
        let offline = offer?.offline == true
        let key = host.id + host.hostIdentity
        let savedKey = "backendUpgrade." + key
        dismissConfirmation()
        offer = nil
        packet = nil
        pendingResult = nil
        operation = id
        activeInspection = receipt.inspection
        requestRoot = root
        Self.running[key] = self
        version = receipt.previous + " → " + target.label
        if policy == nil {
            message = L10n("正在重新连接本机升级服务")
        } else {
            message = policy == .interruptAll ? L10n("正在核对强制升级目标") :
                (offline ? L10n("正在准备升级") : L10n("正在检查远端是否空闲"))
            CorptieAppEnvironment.userDefaults.set(try? JSONEncoder().encode(receipt), forKey: savedKey)
        }
        Task {
            defer {
                operation = nil
                activeInspection = nil
                forcing = false
                requestRoot = nil
                cancelling = false
                Self.running[key] = nil
            }
            let outcome: OperationNotificationOutcome
            do {
                let result = try await follow(host, root: root, receipt: receipt, policy: policy)
                CorptieAppEnvironment.userDefaults.removeObject(forKey: savedKey)
                packet = result
                version = receipt.previous
                message = L10n(result.state.title)
                if let reason = result.reason, reason != result.state { message += " · " + L10n(reason.title) }
                switch result.state {
                case .completed:
                    version = target.label
                    outcome = await checkProvider(host, result.serverId)
                case .cancelled: outcome = .cancelled
                case .reconciling:
                    version = ""
                    pendingResult = id
                    outcome = .unconfirmed
                case .recoveryRequired, .inProgress:
                    version = ""
                    outcome = .attention
                case .busy: outcome = .attention
                default: outcome = .failed
                }
            } catch {
                version = ""
                pendingResult = id
                message = L10n(BackendUpgradePacket.State.reconciling.title)
                outcome = .unconfirmed
            }
            OperationNotificationManager.shared.complete(.init(id: "backend-upgrade:" + id.uuidString,
                category: .backendUpgrade, outcome: outcome, name: "后端升级", summary: host.label + " · " + message))
        }
    }

    private func follow(_ host: SSHConnectionResource, root: String, receipt: Receipt,
                        policy: BackendUpgradePacket.WorkloadPolicy?) async throws -> BackendUpgradePacket {
        var start = policy
        var delay = 1
        while true {
            do {
                let token = try await LocalDeviceAdminClient.adminToken(dataRoot: root)
                let transport = try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint, bearerToken: token)
                if let policy = start {
                    start = nil
                    return try await BackendUpgradePacket.install(transport: transport, connectionID: host.id,
                        expectedHostIdentity: host.hostIdentity, inspection: receipt.inspection, operation: receipt.operation,
                        target: receipt.target, workloadPolicy: policy) { update in await self.showProgress(update) }
                }
                return try await BackendUpgradePacket.watch(transport: transport, connectionID: host.id,
                    expectedHostIdentity: host.hostIdentity, operation: receipt.operation,
                    target: receipt.target) { update in await self.showProgress(update) }
            } catch let error as URLError where [.networkConnectionLost, .timedOut, .cannotConnectToHost,
                                                 .notConnectedToInternet].contains(error.code) {
                message = L10n("正在重新连接本机升级服务")
                try await Task.sleep(for: .seconds(delay))
                delay = min(10, delay * 2)
            }
        }
    }

    func showProgress(_ update: BackendUpgradePacket) {
        packet = update
        forcing = false
        if cancelling && update.state.canCancel { return }
        var summary = L10n(update.state.title)
        if update.state == .reconnecting, let reason = update.reason, reason != .transferInterrupted {
            summary = L10n(reason.title)
        }
        if waiting, let blockers = update.blockers, !blockers.isEmpty {
            summary += " · " + blockers.map { L10n($0.title) + " ×\($0.count)" }.joined(separator: "、")
            let details = blockers.flatMap { $0.detailLines }
            if !details.isEmpty {
                summary += "\n" + details.joined(separator: "\n")
                if details.count < blockers.reduce(0, { $0 + $1.count }) {
                    summary += "\n" + L10n("仅显示部分阻塞详情")
                }
            } else if blockers.contains(where: { ["active_session_turns", "agent_work_queue"].contains($0.kind) }) {
                summary += "\n" + L10n("远端仅报告了数量，未提供所属会话。")
            }
            if update.canForce == false {
                summary += "\n" + L10n("当前阻塞项无法安全中断，请等待或取消升级。")
            }
        }
        if let progress = update.progress { summary += " \(progress)%" }
        if let sent = update.receivedBytes, let total = update.totalBytes {
            func size(_ bytes: Int64) -> String {
                ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
            }
            summary += " · \(size(sent)) / \(size(total))"
            if let reused = update.reusedBytes, reused > 0 { summary += " · " + L10nFormat("已复用 %@", size(reused)) }
            if let rate = update.bytesPerSecond, rate > 0, sent < total {
                let remaining = Duration.seconds(Int64(ceil(Double(total - sent) / Double(rate)))).formatted(
                    .units(allowed: [.hours, .minutes, .seconds], width: .narrow, maximumUnitCount: 2)
                        .locale(AppLanguageController.shared.locale))
                summary += " · \(size(rate))/s · " + L10nFormat("约剩 %@", remaining)
            }
        }
        message = summary
    }

    func cancel(_ host: SSHConnectionResource) {
        guard canCancel, let id = operation, let root = requestRoot else { return }
        cancelling = true
        message = L10n(BackendUpgradePacket.State.cancelling.title)
        Task {
            do {
                var body = arguments(host)
                body["operationId"] = id.uuidString.lowercased()
                let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "backend-upgrade-cancel", body: body)
                let receipt = try JSONDecoder().decode(BackendUpgradePacket.self, from: data)
                guard operation == id, packet?.state.canCancel == true else { return }
                message = L10n(receipt.state.title)
            } catch {
                guard operation == id, packet?.state.canCancel == true else { return }
                cancelling = false
                message = L10n("取消请求未确认，正在等待远端结果")
            }
        }
    }

    // Use only a matching, already enrolled workspace grant. A successful
    // installation must not imply that a new grant was created on the host.
    private func checkProvider(_ host: SSHConnectionResource, _ serverId: UUID?) async -> OperationNotificationOutcome {
        AppStateStore.shared.deviceProjects.backendReady(host)
        message = L10n("正在核对 Provider 配置和额度接口")
        do {
            let devices = try await ProjectDevice.available(enrolledOnly: true)
            guard let device = devices.first(where: {
                if case .shared(let shared) = $0 { return shared.id == serverId && shared.connectionId == host.id }
                return false
            }) else {
                message = L10n("已升级，尚未连接此设备的工作区")
                return .partial
            }
            let api = ClientProviderSettingsAPI(transport: try await device.connect(), expectedHost: device.id)
            _ = try await api.readEngines()
            _ = try await api.readQuotaOverview()
            message = L10n(BackendUpgradePacket.State.completed.title)
            return .succeeded
        } catch {
            message = L10n("已升级，Provider 接口尚未确认")
            return .partial
        }
    }
}

struct ForceBackendUpgradeButton: View {
    let action: () -> Void

    var body: some View {
        Button(L10n("强制升级…"), role: .destructive, action: action)
            .buttonStyle(.corptieDestructive)
            .accessibilityIdentifier("backend-upgrade-force")
    }
}

struct BackendUpgradeControls: View {
    let host: SSHConnectionResource
    let upgrade: BackendUpgradeController

    @ViewBuilder private var forceButton: some View {
        if let target = upgrade.forceTarget {
            ForceBackendUpgradeButton { upgrade.forceConfirmation = target }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Label(L10n("上次检测版本"), systemImage: "server.rack")
                    .font(.caption).foregroundStyle(.secondary)
                if !upgrade.version.isEmpty {
                    Text(upgrade.version).font(.caption.monospacedDigit()).textSelection(.enabled)
                    if let checked = upgrade.checkedAt {
                        Text(checked, format: .dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
                if upgrade.canCancel && !upgrade.waiting {
                    Button(L10n("取消传输")) { upgrade.cancel(host) }.buttonStyle(.corptieAction)
                } else if !upgrade.installing && !upgrade.confirming {
                    Button(L10n(upgrade.needsResult ? "核对结果" : "检查更新")) { upgrade.check(host) }
                        .buttonStyle(.corptieAction)
                        .disabled(upgrade.checking)
                }
            }
            if upgrade.confirming {
                Text(host.label + " · " + upgrade.warning)
                    .font(.caption).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Button(L10n("暂不升级")) { upgrade.dismissConfirmation() }.buttonStyle(.corptieAction)
                    Button(L10n("确认升级")) { upgrade.start(host) }.buttonStyle(.corptiePrimary)
                        .accessibilityIdentifier("backend-upgrade-confirm")
                    forceButton
                }
            } else if !upgrade.message.isEmpty {
                Text(upgrade.message).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if upgrade.waiting && upgrade.canCancel {
                    HStack(spacing: 6) {
                        Button(L10n("取消等待")) { upgrade.cancel(host) }.buttonStyle(.corptieAction)
                        forceButton
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(host.label + " · " + L10n("后端升级"))
    }
}
