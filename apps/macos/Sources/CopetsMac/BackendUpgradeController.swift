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
        case .busy: "远端有任务执行中，空闲后再检查"
        case .transferring: "正在传输安装包"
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
        case .serviceOffline: "后端未运行，请先恢复服务"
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
        case .rolledBack: "升级失败，原版本已恢复运行"
        }
    }
}

@MainActor @Observable
private final class BackendUpgradeController {
    // Retain only active operations, never a device's token or its check result
    // in UserDefaults. Returning to the device page rejoins the same operation.
    private static var running: [String: BackendUpgradeController] = [:]
    private var operation: UUID?
    private var pendingResult: UUID?
    private var requestRoot: String?
    private var packet: BackendUpgradePacket?
    private var offer: BackendUpgradePacket?
    private(set) var checking = false
    private(set) var cancelling = false
    private(set) var message = ""
    private(set) var version = "" {
        didSet { if !version.isEmpty { checkedAt = Date() } }
    }
    private(set) var checkedAt: Date?
    var confirming = false

    static func active(for host: SSHConnectionResource) -> BackendUpgradeController? {
        running[host.id + host.hostIdentity]
    }

    var installing: Bool { operation != nil }
    var canUpgrade: Bool { !checking && !installing && offer?.canUpgrade == true }
    var canCancel: Bool { installing && packet?.state.canCancel == true && !cancelling }
    var needsResult: Bool { pendingResult != nil || packet?.state == .inProgress }
    var warning: String {
        let first = offer?.adoption == true ? "将接管已停机的旧版服务并启动新版本。" : "升级时远端服务会短暂中断。"
        return L10n(first) + (offer?.needsBackup == true ? L10n("迁移前将备份数据库。") : "") +
            L10n("请保持连接，版本切换开始后无法取消。")
    }

    private func arguments(_ host: SSHConnectionResource) -> [String: String] {
        ["connectionId": host.id, "expectedHostIdentity": host.hostIdentity]
    }

    func check(_ host: SSHConnectionResource) {
        guard !checking, !installing else { return }
        checking = true
        confirming = false
        message = L10n("正在检查远端版本")
        offer = nil
        packet = nil
        version = ""
        Task {
            defer { checking = false }
            do {
                guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
                let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "backend-check", body: arguments(host))
                let result = try JSONDecoder().decode(BackendUpgradePacket.self, from: data)
                packet = result
                message = L10n(result.state.title)
                version = result.current?.label ?? ""
                if let last = pendingResult, result.lastOperation == last, let state = result.lastState {
                    pendingResult = nil
                    if state == .completed && result.state == .current {
                        _ = await checkProvider(host, result.serverId)
                        return
                    }
                    if state == .rolledBack { message = L10n(state.title) }
                }
                if result.canUpgrade, let target = result.target {
                    version += " → " + target.label
                    offer = result
                }
            } catch { message = L10n("无法检查本机管理服务，请稍后重试") }
        }
    }

    func start(_ host: SSHConnectionResource) {
        guard canUpgrade, confirming, let inspection = offer?.inspectionId, let target = offer?.target,
              let root = BackendClient.shared.settings?.dataRoot, Self.active(for: host) == nil else { return }
        let priorVersion = offer?.current?.label ?? ""
        confirming = false
        offer = nil
        packet = nil
        pendingResult = nil
        let key = host.id + host.hostIdentity
        let id = UUID()
        operation = id
        requestRoot = root
        Self.running[key] = self
        message = L10n("正在请求安装包")
        Task {
            defer {
                operation = nil
                requestRoot = nil
                cancelling = false
                Self.running[key] = nil
            }
            let outcome: OperationNotificationOutcome
            do {
                var body = arguments(host)
                body["inspectionId"] = inspection.uuidString.lowercased()
                body["operationId"] = id.uuidString.lowercased()
                let (transport, request) = try await LocalDeviceAdminClient.preparedRequest(
                    dataRoot: root, action: "backend-upgrade", body: body)
                let (stream, _) = try await transport.bytes(for: request)
                let result = try await BackendUpgradePacket.receive(stream, operation: id, target: target) { update in
                    await self.showProgress(update)
                }
                packet = result
                version = priorVersion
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

    private func showProgress(_ update: BackendUpgradePacket) {
        packet = update
        if cancelling && update.state.canCancel { return }
        message = L10n(update.state.title)
        if let progress = update.progress { message += " \(progress)%" }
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

struct BackendUpgradeControls: View {
    let host: SSHConnectionResource
    @State private var upgrade = BackendUpgradeController()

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
                if upgrade.canCancel {
                    Button(L10n("取消传输")) { upgrade.cancel(host) }.buttonStyle(.corptieAction)
                } else if !upgrade.installing && !upgrade.confirming {
                    Button(L10n(upgrade.needsResult ? "核对结果" : "检查更新")) { upgrade.check(host) }
                        .buttonStyle(.corptieAction)
                        .disabled(upgrade.checking)
                    if upgrade.canUpgrade {
                        Button(L10n("升级后端")) { upgrade.confirming = true }
                            .buttonStyle(.corptieAction)
                    }
                }
            }
            if upgrade.confirming {
                Text(host.label + " · " + upgrade.warning)
                    .font(.caption).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Button(L10n("暂不升级")) { upgrade.confirming = false }.buttonStyle(.corptieAction)
                    Button(L10n("确认升级")) { upgrade.start(host) }.buttonStyle(.corptiePrimary)
                }
            } else if !upgrade.message.isEmpty {
                Text(upgrade.message).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(host.label + " · " + L10n("后端升级"))
        .onAppear {
            if let active = BackendUpgradeController.active(for: host) { upgrade = active }
        }
        .onDisappear { upgrade.confirming = false }
    }
}
